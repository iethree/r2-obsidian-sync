// The sync engine (plan §4.1, §4.2, §6.2, §6.3): watches for local changes
// through `notifyChange`/`notifyRename`, pushes them in debounced batches as
// encrypted commits, and pulls and applies other devices' commits.
//
// Every push and pull runs one at a time behind a mutex. The engine keeps the
// whole index in memory and writes each change through to the IndexStore.

import {
  chunkId,
  encryptChunk,
  randomBytes,
  splitIntoChunks,
  type VaultSubkeys,
} from "@privatesync/crypto";
import {
  bytesToBase64Url,
  type Change,
  type Commit,
  commitChunks,
  FORMAT_VERSION,
  MAX_BATCH_IDS,
  MAX_IDS_PER_REQUEST,
} from "@privatesync/protocol";
import {
  type ApiClient,
  isCommitsPruned,
  isNotFound,
  MissingContentError,
} from "./api.ts";
import {
  CheckpointWriter,
  DEFAULT_CHECKPOINT_INTERVAL,
} from "./checkpoints.ts";
import { downloadBytes, downloadChunks } from "./assemble.ts";
import { ApiChunkSource, type ChunkSource } from "./chunk-source.ts";
import { encodeCommit, sha256Hex } from "./codec.ts";
import {
  type ConflictResolver,
  type ConflictVersion,
  conflictCopyPath,
} from "./conflict.ts";
import {
  IntegrityError,
  ProtocolError,
  RollbackError,
  SyncError,
} from "./errors.ts";
import { mergeResolver } from "./merge.ts";
import { type BaseChanges, MergeBases } from "./merge-bases.ts";
import {
  type PlannedMove,
  type PlannedPut,
  type PullPlan,
  PullPlanner,
} from "./pull-plan.ts";
import {
  type ChangeBatch,
  ChangeQueue,
  DEFAULT_DEBOUNCE,
  type DebounceOptions,
} from "./queue.ts";
import { fetchCheckpoint, readCommits } from "./snapshot.ts";
import {
  type Clock,
  type FileRecord,
  type FileStat,
  type IndexStore,
  type Origin,
  type PendingChanges,
  type Rename,
  type SyncedVersion,
  syncedOf,
  type SyncState,
  systemClock,
  type VaultAdapter,
} from "./types.ts";
import { chunked, Limiter, mapLimit, Mutex } from "./util.ts";

export interface SyncEngineOptions {
  vaultId: string;
  deviceId: string;
  keys: VaultSubkeys;
  vault: VaultAdapter;
  api: ApiClient;
  index: IndexStore;
  debounce?: Partial<DebounceOptions>;
  /** Chunk uploads in flight at once. Default 3. */
  concurrency?: number;
  /** Download requests in flight at once, across all files. Default 8. */
  downloadConcurrency?: number;
  /**
   * Most memory the files being downloaded may take together, encrypted
   * chunks included. A file that needs more is downloaded alone. Default
   * 32 MiB.
   */
  maxDownloadBytes?: number;
  /** Pad chunks to Padmé lengths (plan §3.5). Default off. */
  padme?: boolean;
  /** Paths the engine neither pushes nor applies (plan §6.4). */
  isExcluded?: (path: string) => boolean;
  /**
   * How to settle a remote edit against a local one. Default: a three-way
   * merge for text files, a conflict copy for the rest (`mergeResolver`).
   */
  conflictResolver?: ConflictResolver;
  clock?: Clock;
  /** Push attempts (each after a 409 and a pull) before giving up. Default 5. */
  maxPushAttempts?: number;
  /** How long a failed automatic push waits before retrying. Default 30 s. */
  retryDelayMs?: number;
  /** A commit stops taking files once their content adds up to this. Default 32 MiB. */
  maxBatchBytes?: number;
  /** Most files in one commit. Default 500. */
  maxChangesPerCommit?: number;
  /**
   * Write a checkpoint every this many commits (plan §4.1). Default 500;
   * 0 turns checkpoint writing off.
   */
  checkpointInterval?: number;
}

export type SyncEvent =
  | { type: "pulled"; seq: number; commits: number }
  | { type: "pushed"; seq: number; changes: number }
  /**
   * Both sides edited `path` and the edits could not be merged. The local
   * file stays at `path`; `deviceId`'s version was written to `copyPath`.
   */
  | {
      type: "conflict";
      kind: "both-modified";
      path: string;
      copyPath: string;
      deviceId: string;
    }
  /** Both sides edited `path`, and the edits were merged into one file. */
  | { type: "conflict"; kind: "merged"; path: string; deviceId: string }
  | {
      type: "conflict";
      kind: "delete-vs-modify";
      path: string;
      deviceId: string;
      /** Which side survived: the modify always wins (plan §4.3). */
      kept: "local" | "remote";
    }
  | { type: "rollback"; head: number; highestSeq: number }
  /** This device uploaded the checkpoint at `seq`. */
  | { type: "checkpoint"; seq: number }
  /**
   * Cleanup pruned commits this device had not pulled yet, so it caught up from
   * the checkpoint at `seq` instead (after being at `fromSeq`).
   */
  | { type: "reloaded"; seq: number; fromSeq: number }
  | { type: "error"; error: unknown };

/** The local file: its hash, and its bytes if the engine had to read them. */
interface LocalFile {
  sha256: string;
  size: number;
  mtime: number;
  data?: Uint8Array;
}

interface PlannedChange {
  change: Change;
  /** For a put: the file as read. For a rename: the file at `to`. */
  local: LocalFile | null;
  /** For a put: the plaintext of each chunk. */
  pieces: Uint8Array[];
}

/**
 * How much of a pull may be applied before the index is saved. The app can be
 * killed at any time, and a resumed pull has to check the unsaved files again.
 */
const SAVE_EVERY_FILES = 32;
const SAVE_EVERY_BYTES = 8 * 1024 * 1024;

/**
 * Files a pull works on at once, per download slot: enough small ones to fill
 * a batch request in every slot. `maxDownloadBytes` bounds their memory.
 */
const FILES_PER_DOWNLOAD_SLOT = MAX_BATCH_IDS;

/**
 * How many files a step of `fillBases` reads. Pushes and pulls wait for a step
 * to finish, so it is short.
 */
const FILL_FILES = 32;
const FILL_BYTES = 4 * 1024 * 1024;

/**
 * How many plans a pull makes at most. It plans again when a version it was
 * downloading has been replaced and cleaned up, so each plan needs a cleanup
 * during the one before it.
 */
const MAX_PULL_PLANS = 5;

/** Thrown when applying a put turns out to need its content. */
class ContentNeeded extends Error {}

/**
 * How many times a remote put tries to merge after the local file changed
 * under it (a save during the download or the merge) before it settles for
 * a conflict copy, which does not touch the local file.
 */
const MAX_MERGE_ATTEMPTS = 3;

/**
 * How many refused changes in a row to one file before the pull gives up with
 * an error (and the next pull tries again). Each refusal means the file
 * changed again, so this only trips on a file rewritten nonstop, or a vault
 * that refuses wrongly.
 */
const MAX_GUARD_ATTEMPTS = 10;

function checkAttempts(attempt: number, path: string): void {
  if (attempt >= MAX_GUARD_ATTEMPTS) {
    throw new SyncError(`${path} kept changing while it was being synced`);
  }
}

/** What a device that has caught up knows about the server's files. */
export interface SyncedState {
  /** The seq of the last commit applied, which is the head it last saw. */
  seq: number;
  /**
   * The index. Paths the device excludes, now or in the past, may be missing
   * or have an old version.
   */
  files: readonly FileRecord[];
}

export class SyncEngine {
  private readonly o: Required<
    Omit<
      SyncEngineOptions,
      "debounce" | "conflictResolver" | "checkpointInterval"
    >
  > & { resolver: ConflictResolver };
  private readonly checkpoints: CheckpointWriter;
  private readonly files = new Map<string, FileRecord>();
  private state: SyncState = { lastSeq: 0, highestSeq: 0 };
  private readonly queue: ChangeQueue;
  private readonly mutex = new Mutex();
  private readonly listeners = new Set<(event: SyncEvent) => void>();
  /** Paths the engine just wrote, with the hash it wrote (`null`: deleted). */
  private readonly echoes = new Map<string, string | null>();
  /** Renames the engine just made, as `from\0to`. */
  private readonly renameEchoes = new Set<string>();
  /** Index records changed since the last write to the store. */
  private touched = new Map<string, FileRecord | null>();
  /** The batch being pushed, still counted as pending until it lands. */
  private inflight: ChangeBatch | null = null;
  private halted: RollbackError | null = null;
  private closed = false;
  /** The last synced content of the files the resolver could merge. */
  private readonly bases: MergeBases;
  /** `fillBases` is running. */
  private filling = false;
  /** Every chunk download goes through here, so they share one limit. */
  private readonly chunks: ChunkSource;
  /** Stops the downloads of the pull being applied. */
  private stopDownloads: AbortController | null = null;

  private constructor(options: SyncEngineOptions) {
    this.o = {
      vaultId: options.vaultId,
      deviceId: options.deviceId,
      keys: options.keys,
      vault: options.vault,
      api: options.api,
      index: options.index,
      concurrency: options.concurrency ?? 3,
      downloadConcurrency: options.downloadConcurrency ?? 8,
      maxDownloadBytes: options.maxDownloadBytes ?? 32 * 1024 * 1024,
      padme: options.padme ?? false,
      isExcluded: options.isExcluded ?? (() => false),
      resolver: options.conflictResolver ?? mergeResolver(),
      clock: options.clock ?? systemClock,
      maxPushAttempts: options.maxPushAttempts ?? 5,
      retryDelayMs: options.retryDelayMs ?? 30_000,
      maxBatchBytes: options.maxBatchBytes ?? 32 * 1024 * 1024,
      maxChangesPerCommit: options.maxChangesPerCommit ?? 500,
    };
    const { isExcluded, resolver } = this.o;
    this.bases = new MergeBases(
      options.index,
      (path, size) =>
        (resolver.usesBase?.(path, size) ?? false) && !isExcluded(path),
    );
    this.chunks = new ApiChunkSource(
      options.api,
      options.vaultId,
      this.o.downloadConcurrency,
    );
    this.checkpoints = new CheckpointWriter({
      api: options.api,
      keys: options.keys,
      vaultId: options.vaultId,
      interval: options.checkpointInterval ?? DEFAULT_CHECKPOINT_INTERVAL,
    });
    this.queue = new ChangeQueue(
      { ...DEFAULT_DEBOUNCE, ...options.debounce },
      this.o.clock,
      () => this.onQueueDue(),
    );
  }

  /** Loads the local index and returns a ready engine. */
  static async open(options: SyncEngineOptions): Promise<SyncEngine> {
    const engine = new SyncEngine(options);
    const stored = await options.index.load();
    engine.state = { ...stored.state };
    for (const f of stored.files) engine.files.set(f.path, f);
    await engine.bases.open(stored.files);
    engine.queue.load(stored.pending);
    return engine;
  }

  /** The seq of the last commit applied on this device. */
  get lastSeq(): number {
    return this.state.lastSeq;
  }

  /** Paths with a change not yet pushed. */
  get pendingPaths(): string[] {
    return this.pending().paths;
  }

  /** The index record for `path`, if any. */
  record(path: string): FileRecord | undefined {
    const r = this.files.get(path);
    return r && structuredClone(r);
  }

  /** The SHA-256 of the server's version of `path`, or `null` if it has none. */
  syncedSha256(path: string): string | null {
    return this.files.get(path)?.syncedSha256 ?? null;
  }

  /**
   * What cleanup may rely on (cleanup.ts), or `null` if this device is not
   * ready for one: it has an unfinished pull, knows of commits it has not
   * applied, stopped after a rollback, or still has merge bases to store.
   */
  syncedState(): Promise<SyncedState | null> {
    return this.mutex.run(async () => {
      const { lastSeq, highestSeq, unfinished } = this.state;
      const ready =
        !this.closed &&
        !this.halted &&
        !unfinished &&
        lastSeq > 0 &&
        lastSeq === highestSeq &&
        this.bases.toFill().length === 0;
      return ready ? { seq: lastSeq, files: [...this.files.values()] } : null;
    });
  }

  on(listener: (event: SyncEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Call on every vault create, modify and delete event. */
  async notifyChange(path: string): Promise<void> {
    if (this.closed || this.o.isExcluded(path)) return;
    if (this.echoes.has(path)) {
      const expected = this.echoes.get(path)!;
      this.echoes.delete(path);
      const local = await this.readLocal(path, false).catch(() => undefined);
      if (local !== undefined && (local?.sha256 ?? null) === expected) return;
    }
    if (this.queue.add(path)) await this.persistPending();
  }

  /** Call on every vault rename event. */
  async notifyRename(from: string, to: string): Promise<void> {
    if (this.closed) return;
    if (this.renameEchoes.delete(renameKey(from, to))) return;
    const skipFrom = this.o.isExcluded(from);
    const skipTo = this.o.isExcluded(to);
    if (skipFrom && skipTo) return;
    if (skipFrom) this.queue.add(to);
    else if (skipTo) this.queue.add(from);
    else this.queue.addRename(from, to);
    await this.persistPending();
  }

  /** Fetches and applies new commits. */
  pull(): Promise<void> {
    return this.exclusive(() => this.pullLocked());
  }

  /** Pushes every pending change now, ready or not. */
  flush(): Promise<void> {
    return this.exclusive(() => this.pushQueued(this.queue.takeAll()));
  }

  /**
   * Pulls, optionally scans the vault for changes made while the engine was
   * not watching, then pushes everything pending. Run with `scan` on start.
   */
  sync(options: { scan?: boolean } = {}): Promise<void> {
    return this.exclusive(async () => {
      await this.pullLocked();
      if (options.scan) await this.scanLocked();
      await this.pushQueued(this.queue.takeAll());
    });
  }

  /** Queues every file whose content differs from what was last synced. */
  scan(): Promise<void> {
    return this.exclusive(() => this.scanLocked());
  }

  /** Resolves once every queued push and pull has finished. */
  idle(): Promise<void> {
    return this.mutex.idle();
  }

  /**
   * Stops the debounce timer and any pull. Pending changes stay in the index.
   * From here on the engine starts no new change to the vault and requests no
   * new chunk; `idle` resolves once what was in flight has finished.
   */
  close(): void {
    this.closed = true;
    this.queue.dispose();
    this.stopDownloads?.abort(closedError());
  }

  // ------------------------------------------------------------- plumbing

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    return this.mutex.run(async () => {
      if (this.halted) throw this.halted;
      try {
        const result = await task();
        await this.writeCheckpoint();
        return result;
      } catch (e) {
        if (e instanceof RollbackError && !this.halted) {
          this.halted = e;
          this.emit({
            type: "rollback",
            head: e.head,
            highestSeq: e.highestSeq,
          });
        }
        throw e;
      } finally {
        // Also after a failure: an offline device needs its bases most.
        void this.fillBases();
      }
    });
  }

  /**
   * Stores the merge bases that are missing, from files whose content is
   * still the synced one. It downloads nothing. An index made before bases
   * were kept is filled this way; later, a base is stored along with the
   * record that needs it, and few are missing.
   *
   * It works in short steps between pushes and pulls. What is missing is
   * worked out again on every start, so it can stop at any point.
   */
  private async fillBases(): Promise<void> {
    if (this.filling) return;
    this.filling = true;
    try {
      while (!this.closed && this.bases.toFill().length > 0) {
        await this.mutex.run(() => this.fillStep());
      }
    } catch {
      // The index could not be saved. The next sync reports that.
    } finally {
      this.filling = false;
    }
  }

  private async fillStep(): Promise<void> {
    let bytes = 0;
    for (const path of this.bases.toFill().slice(0, FILL_FILES)) {
      if (this.closed || bytes >= FILL_BYTES) break;
      const size = this.files.get(path)?.syncedSize;
      const sha256 = this.bases.missingAt(path);
      // Whatever happens, do not try this file over and over.
      this.bases.giveUp(path);
      try {
        const st = await this.o.vault.stat(path);
        if (!st || st.size !== size) continue;
        const data = await this.o.vault.read(path, { background: true });
        bytes += data.length;
        if (sha256Hex(data) !== sha256) continue;
        this.bases.track(path, this.files.get(path), data);
      } catch {
        // Unreadable, or gone: no base for this one.
      }
    }
    if (this.bases.stagedBytes > 0) await this.persist();
  }

  /** Writes a checkpoint if `lastSeq` crossed a multiple of the interval. */
  private async writeCheckpoint(): Promise<void> {
    try {
      const seq = await this.checkpoints.maybeWrite(this.state.lastSeq);
      if (seq !== null) this.emit({ type: "checkpoint", seq });
    } catch (error) {
      // Not fatal: the commits are safe, and the next sync tries again.
      this.emit({ type: "error", error });
    }
  }

  private onQueueDue(): void {
    if (this.closed) return;
    this.exclusive(() => this.pushQueued(this.queue.takeReady())).catch(
      (error) => this.emit({ type: "error", error }),
    );
  }

  private emit(event: SyncEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // A broken listener must not break syncing.
      }
    }
  }

  private pending(): PendingChanges {
    const snap = this.queue.snapshot();
    if (!this.inflight) return snap;
    const paths = new Set([...this.inflight.paths, ...snap.paths]);
    return {
      paths: [...paths],
      renames: [...this.inflight.renames, ...snap.renames],
    };
  }

  private async persistPending(): Promise<void> {
    await this.o.index.write({ pending: this.pending() });
  }

  /**
   * Writes the touched records, the merge bases, the state and the queue in
   * one batch. If the bases cannot be stored, it writes the rest.
   */
  private async persist(): Promise<void> {
    // First: compressing takes a while, and the queue may change meanwhile.
    const bases = await this.bases.changes();
    const touched = this.touched;
    this.touched = new Map();
    const putFiles: FileRecord[] = [];
    const deleteFiles: string[] = [];
    for (const [path, rec] of touched) {
      if (rec) putFiles.push(rec);
      else deleteFiles.push(path);
    }
    const write = (part: BaseChanges) =>
      this.o.index.write({
        putFiles,
        deleteFiles,
        ...part,
        state: { ...this.state },
        pending: this.pending(),
      });
    try {
      this.bases.saved(await writeWithBases(bases, write));
    } catch (e) {
      this.bases.saved(NO_BASES);
      for (const [path, rec] of touched) {
        if (!this.touched.has(path)) this.touched.set(path, rec);
      }
      throw e;
    }
  }

  private observeHead(head: number): void {
    const highest = Math.max(this.state.highestSeq, this.state.lastSeq);
    if (head < highest) throw new RollbackError(head, highest);
    this.state.highestSeq = head;
  }

  // ------------------------------------------------------------ index state

  /**
   * `content` is the content of `synced`, if at hand and not in `local`. It
   * becomes the merge base for `path`.
   */
  private setRecord(
    path: string,
    local: LocalFile | null,
    synced: SyncedVersion | null,
    content?: Uint8Array,
  ): void {
    if (!local && !synced) {
      this.removeRecord(path);
      return;
    }
    const rec: FileRecord = {
      path,
      // An absent file gets a size of -1, so the stat cache never matches it.
      sha256: local?.sha256 ?? synced!.sha256,
      size: local?.size ?? -1,
      mtime: local?.mtime ?? -1,
      syncedSeq: synced?.seq ?? 0,
      syncedSha256: synced?.sha256 ?? null,
      syncedSize: synced?.size ?? 0,
      syncedChunks: synced ? [...synced.chunks] : [],
      syncedMtime: synced?.mtime ?? 0,
    };
    this.files.set(path, rec);
    this.touched.set(path, rec);
    const same = local && local.sha256 === synced?.sha256;
    this.bases.track(path, rec, content ?? (same ? local.data : undefined));
  }

  /** Records that the server now has `v` at `path`. The local file is as it was. */
  private setSynced(rec: FileRecord, v: SyncedVersion): void {
    if (rec.syncedSeq === v.seq && rec.syncedSha256 === v.sha256) return;
    const updated: FileRecord = {
      ...rec,
      syncedSeq: v.seq,
      syncedSha256: v.sha256,
      syncedSize: v.size,
      syncedChunks: [...v.chunks],
      syncedMtime: v.mtime,
    };
    this.files.set(rec.path, updated);
    this.touched.set(rec.path, updated);
    this.bases.track(rec.path, updated);
  }

  private removeRecord(path: string): void {
    if (!this.files.has(path)) return;
    this.files.delete(path);
    this.touched.set(path, null);
    this.bases.track(path, undefined);
  }

  // ---------------------------------------------------------------- vault io

  /**
   * The local file's hash, or `null` if it does not exist. With `useCache`,
   * trusts the index's hash when size and mtime are unchanged.
   */
  private async readLocal(
    path: string,
    useCache: boolean,
  ): Promise<LocalFile | null> {
    const st = await this.o.vault.stat(path);
    if (!st) return null;
    const rec = this.files.get(path);
    if (useCache && rec && rec.size === st.size && rec.mtime === st.mtime) {
      return { sha256: rec.sha256, size: rec.size, mtime: rec.mtime };
    }
    let data: Uint8Array;
    try {
      data = await this.o.vault.read(path);
    } catch (e) {
      if (!(await this.o.vault.stat(path))) return null;
      throw e;
    }
    return {
      sha256: sha256Hex(data),
      size: data.length,
      mtime: st.mtime,
      data,
    };
  }

  // Every change the engine makes to the vault goes through replaceFile,
  // removeFile or moveFile. The engine decides from a read and then waits (for
  // a download, a merge base, a read), and the user can save meanwhile. So the
  // write or delete names the hash the decision was made on, and the vault
  // refuses it if the file changed. The caller then decides again from the
  // file as it is now. Each records an echo first, so the vault event for the
  // engine's own change is dropped; a refused change takes its echo back,
  // and a user save is never mistaken for one because notifyChange compares
  // hashes. Once the engine is closed they all throw instead.

  private assertOpen(): void {
    if (this.closed) throw closedError();
  }

  /**
   * Writes `data` to `path` if the file still has the hash `expected` (`null`:
   * there is no file). Returns the written file, or `null` if the file changed
   * since the engine read it; then nothing was written.
   */
  private async replaceFile(
    path: string,
    expected: string | null,
    data: Uint8Array,
    mtime?: number,
  ): Promise<LocalFile | null> {
    this.assertOpen();
    const sha256 = sha256Hex(data);
    this.echoes.set(path, sha256);
    let st: FileStat | null;
    try {
      st = await this.o.vault.writeIfUnchanged(
        path,
        expected,
        data,
        mtime === undefined ? {} : { mtime },
      );
    } catch (e) {
      this.dropEcho(path, sha256);
      throw e;
    }
    if (!st) {
      this.dropEcho(path, sha256);
      return null;
    }
    return { sha256, size: data.length, mtime: st.mtime, data };
  }

  /** Deletes `path` if it still has the hash `expected`. False if it changed. */
  private async removeFile(path: string, expected: string): Promise<boolean> {
    this.assertOpen();
    this.echoes.set(path, null);
    let deleted: boolean;
    try {
      deleted = await this.o.vault.deleteIfUnchanged(path, expected);
    } catch (e) {
      this.dropEcho(path, null);
      throw e;
    }
    if (!deleted) this.dropEcho(path, null);
    return deleted;
  }

  /**
   * Moves `from` to `to`. Returns false, moving nothing, if `to` was taken or
   * `from` was gone by then. The content moves as it is, so the caller hashes
   * `to` afterwards.
   */
  private async moveFile(from: string, to: string): Promise<boolean> {
    this.assertOpen();
    const key = renameKey(from, to);
    this.renameEchoes.add(key);
    try {
      await this.o.vault.rename(from, to);
      return true;
    } catch (e) {
      this.renameEchoes.delete(key);
      if (!(await this.o.vault.stat(from)) || (await this.o.vault.stat(to))) {
        return false;
      }
      throw e;
    }
  }

  /** Takes back the echo of a change the engine did not make. */
  private dropEcho(path: string, hash: string | null): void {
    // A vault event may already have taken it.
    if (this.echoes.has(path) && this.echoes.get(path) === hash) {
      this.echoes.delete(path);
    }
  }

  /** Downloads, decrypts and reassembles a version, checking size and hash. */
  private async download(
    v: { sha256: string; size: number; chunks: string[] },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const { keys, vaultId } = this.o;
    const ctx = { chunks: this.chunks, keys, vaultId, signal };
    const data = await downloadChunks(ctx, v);
    if (data.length !== v.size || sha256Hex(data) !== v.sha256) {
      throw new IntegrityError(`downloaded file does not match ${v.sha256}`);
    }
    return data;
  }

  private async downloadPut(
    { path, version }: PlannedPut,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    try {
      return await this.download(version, signal);
    } catch (e) {
      throw isNotFound(e) ? new MissingContentError(path, version.seq) : e;
    }
  }

  private version(v: SyncedVersion): ConflictVersion {
    return {
      sha256: v.sha256,
      size: v.size,
      chunks: [...v.chunks],
      load: () => this.download(v),
    };
  }

  /** The version a merge starts from: from this device, else the server. */
  private baseVersion(v: SyncedVersion): ConflictVersion {
    return {
      ...this.version(v),
      load: async () =>
        (await this.bases.load(v.sha256)) ?? (await this.download(v)),
    };
  }

  // -------------------------------------------------------------------- pull

  /**
   * Pulls in two steps: plan the net change per file up to the head, then
   * apply it. `lastSeq` moves only once all of it is applied. A pull that
   * fails or is killed before that is planned again from the same `lastSeq`,
   * and files it already wrote are recognised (see pull-plan.ts).
   *
   * The server keeps only the newest version of a file, so one the plan needs
   * can be gone by the time it is downloaded. Then the pull plans again, from
   * the newest state. If there is nothing newer, the content is really lost.
   */
  private async pullLocked(): Promise<void> {
    const fromSeq = this.state.lastSeq;
    let { planner, reloaded } = await this.planPull();
    let plan = planner.finish();
    for (let plans = 1; ; plans++) {
      try {
        await this.applyPlan(plan);
        break;
      } catch (e) {
        if (!(e instanceof MissingContentError) || plans >= MAX_PULL_PLANS) {
          throw e;
        }
        const { seq } = plan;
        const again = await this.planPull();
        plan = again.planner.finish();
        reloaded = again.reloaded ?? reloaded;
        if (plan.seq <= seq) throw e;
      }
    }
    this.state = {
      lastSeq: plan.seq,
      highestSeq: Math.max(this.state.highestSeq, plan.seq),
    };
    await this.persist();
    if (reloaded !== null) {
      this.emit({ type: "reloaded", seq: reloaded, fromSeq });
    }
    if (plan.commits > 0) {
      this.emit({ type: "pulled", seq: plan.seq, commits: plan.commits });
    }
  }

  /**
   * Reads the pending commits into a planner. A fresh device starts from the
   * latest checkpoint, if there is one. So does a device that fell behind a
   * GC (a 410): its index is compared with the checkpoint as if the commits
   * in between had been read, and `reloaded` is the checkpoint's seq.
   */
  private async planPull(): Promise<{
    planner: PullPlanner;
    reloaded: number | null;
  }> {
    const { lastSeq } = this.state;
    let planner =
      (lastSeq === 0 && (await this.planFromCheckpoint(0))) ||
      new PullPlanner({ ...this.plannerOptions(), seq: lastSeq });
    let reloaded: number | null = null;
    for (;;) {
      const { seq } = planner;
      try {
        const commits = readCommits(this.o, seq, undefined, (head) =>
          this.observeHead(head),
        );
        for await (const c of commits) planner.add(c.seq, c.commit);
        return { planner, reloaded };
      } catch (e) {
        if (!isCommitsPruned(e)) throw e;
        // GC pruned commits this device still needs. Each checkpoint is later
        // than the last commit read, so this ends.
        const after = planner.seq;
        const next = await this.planFromCheckpoint(after);
        if (!next) {
          throw new ProtocolError(
            `commits after ${after} were pruned, but there is no later checkpoint`,
          );
        }
        planner = next;
        reloaded = next.seq;
      }
    }
  }

  /** A plan starting from the latest checkpoint, if it is later than `after`. */
  private async planFromCheckpoint(after: number): Promise<PullPlanner | null> {
    let gone = -1;
    for (;;) {
      const info = await this.o.api.latestCheckpoint(this.o.vaultId);
      if (!info || info.seq <= after) return null;
      try {
        return new PullPlanner({
          ...this.plannerOptions(),
          seq: info.seq,
          checkpoint: await fetchCheckpoint(this.o, info.seq),
        });
      } catch (e) {
        // A cleanup replaced it with a newer one in between. If there is no
        // newer one, it is lost.
        if (!isNotFound(e) || info.seq <= gone) throw e;
        gone = info.seq;
      }
    }
  }

  private plannerOptions() {
    return {
      index: this.files,
      unfinished: this.state.unfinished,
      isExcluded: this.o.isExcluded,
      now: this.o.clock.now(),
    };
  }

  /**
   * Applies a plan. Deletes and moves go first, so every put finds its path
   * as the server's state has it. Only the puts download anything, and each
   * is independent of the others, so they are downloaded several at once.
   */
  private async applyPlan(plan: PullPlan): Promise<void> {
    this.state.unfinished =
      plan.moved.size > 0 ? { seq: plan.seq, moved: plan.moved } : undefined;
    // Before any file moves: see UnfinishedPull.
    if (this.state.unfinished) await this.persist();
    let files = 0;
    let bytes = 0;
    const applied = async (size = 0) => {
      files++;
      bytes += size;
      if (
        files < SAVE_EVERY_FILES &&
        Math.max(bytes, this.bases.stagedBytes) < SAVE_EVERY_BYTES
      ) {
        return;
      }
      files = 0;
      bytes = 0;
      await this.persist();
    };
    try {
      for (const { path, origin } of plan.deletes) {
        await this.applyDelete(path, origin);
        await applied();
      }
      for (const { cycle, steps } of plan.moves) {
        if (cycle) await this.applyCycle(steps);
        else for (const move of steps) await this.applyMove(move);
        await applied();
      }
      await this.applyPuts(plan.puts, applied);
    } catch (e) {
      // Keep what was done, so the next pull does not do it again.
      await this.persist().catch(() => {});
      throw e;
    }
  }

  /**
   * Downloads several files at once and applies each when its content is
   * there, in whatever order they finish.
   *
   * Applying runs one file at a time: the decision, the conflict handling,
   * the write and the index save. So two files never pick the same conflict
   * copy name or create the same folder at once, and a save always sees
   * whole files. The first try has no content. If it turns out to be needed,
   * the file is downloaded, and then decided again from the start.
   *
   * No deadlock: a file reserves all the memory it needs before its first
   * request, and never waits for memory during its turn. A request slot is
   * held only while its request runs.
   *
   * Once a file fails, the rest stop: requests already made finish, files
   * that then have all their chunks are applied, and the first error is
   * thrown. Nothing is in flight when this settles.
   */
  private async applyPuts(
    puts: readonly PlannedPut[],
    applied: (size: number) => Promise<void>,
  ): Promise<void> {
    this.assertOpen();
    const stop = new AbortController();
    this.stopDownloads = stop;
    const { signal } = stop;
    const turn = new Mutex();
    const memory = new Limiter(this.o.maxDownloadBytes);
    const apply = (put: PlannedPut, data: Uint8Array | null) =>
      turn.run(async () => {
        await this.applyPut(put, data);
        await applied(put.version.size);
      });
    const files = FILES_PER_DOWNLOAD_SLOT * this.o.downloadConcurrency;
    try {
      await mapLimit(puts, files, async (put) => {
        // Lets the file join a batch request that is still being filled.
        const settled = this.chunks.expect();
        try {
          if (signal.aborted) throw signal.reason;
          try {
            return await apply(put, null);
          } catch (e) {
            if (!(e instanceof ContentNeeded)) throw e;
          }
          const done = memory.run(downloadBytes(put.version), async () => {
            const data = this.downloadPut(put, signal);
            settled();
            return apply(put, await data);
          });
          // No batch waits for a file that itself waits for memory.
          if (memory.blocked) settled();
          await done;
        } catch (e) {
          stop.abort(e);
          throw e;
        } finally {
          settled();
        }
      });
    } finally {
      this.stopDownloads = null;
    }
  }

  /** Notes where the renamed file that belongs at `path` is now. */
  private setMoved(path: string, from: string | null): void {
    const file = this.state.unfinished?.moved.get(path);
    if (file) file.from = from;
  }

  /**
   * A remote put. The file has a local change when its hash differs from the
   * synced one. Without one, the remote version simply replaces it. With
   * one, a local delete loses to the remote modify, a local rename takes the
   * remote edit along, and a local edit goes to the conflict resolver.
   *
   * If the local file changes before the engine acts (a save during the
   * download, say), the guarded write refuses, and the put is decided again
   * from the file as it is now: usually a conflict with the new local edit.
   *
   * If the server's content did not change (a file only moved, or edited and
   * changed back), the local file is left alone, whatever it holds.
   *
   * `data` is the version's content. With `null`, this throws ContentNeeded
   * if the content is needed, before it changes anything.
   */
  private async applyPut(
    put: PlannedPut,
    data: Uint8Array | null,
  ): Promise<void> {
    const { path, version } = put;
    const rec = this.files.get(path);
    if (rec?.syncedSha256 === version.sha256) {
      this.setSynced(rec, version);
    } else {
      const remote = async () => {
        if (!data) throw new ContentNeeded();
        return data;
      };
      for (let attempt = 0; ; attempt++) {
        checkAttempts(attempt, path);
        if (await this.tryApplyPut(put, remote, attempt)) break;
      }
    }
    this.setMoved(path, path);
  }

  /** One attempt at `applyPut`. False if the local file changed meanwhile. */
  private async tryApplyPut(
    { path, version: v, origin, fresh }: PlannedPut,
    remote: () => Promise<Uint8Array>,
    attempt: number,
  ): Promise<boolean> {
    // After a refused write, hash the file again rather than trust the cache.
    const local = await this.readLocal(path, attempt === 0);
    if (local && local.sha256 === v.sha256) {
      this.setRecord(path, local, v);
      return true;
    }
    let base = syncedOf(this.files.get(path));
    // The file synced here was deleted, and this is another one. A local edit
    // or delete of the old file says nothing about the new one.
    if (fresh && base && local?.sha256 !== base.sha256) base = null;
    if (
      !local &&
      base &&
      (await this.applyPutToRenamed(path, v, base, origin, remote))
    ) {
      return true;
    }
    const changed = (local?.sha256 ?? null) !== (base?.sha256 ?? null);
    if (!changed || !local) {
      const written = await this.replaceFile(
        path,
        local?.sha256 ?? null,
        await remote(),
        v.mtime,
      );
      if (!written) return false;
      if (changed) {
        this.emit({
          type: "conflict",
          kind: "delete-vs-modify",
          path,
          deviceId: origin.deviceId,
          kept: "remote",
        });
      }
      this.setRecord(path, written, v);
      return true;
    }
    return this.resolveConflict(path, local, v, base, origin, v, {
      remote,
      copyOnly: attempt >= MAX_MERGE_ATTEMPTS,
    });
  }

  /**
   * Both sides changed the file at `path`: the local file is `local`, the
   * remote version `v`, and both started from `base`. The resolver merges
   * them, or the remote version is written as a conflict copy. `synced` is
   * what the index records as the server's version of `path` afterwards.
   *
   * Returns false, having changed nothing, if the local file changed before
   * the merged version could replace it. `copyOnly` skips the resolver; a
   * conflict copy leaves the local file alone, so it always succeeds.
   */
  private async resolveConflict(
    path: string,
    local: LocalFile,
    v: SyncedVersion,
    base: SyncedVersion | null,
    origin: Origin,
    synced: SyncedVersion | null,
    options: { remote: () => Promise<Uint8Array>; copyOnly: boolean },
  ): Promise<boolean> {
    // Either outcome needs it. First, so the resolver runs once per conflict.
    const data = await options.remote();
    if (!options.copyOnly) {
      // The resolver needs the bytes, and the merge must replace exactly the
      // bytes it was given.
      const current = local.data ? local : await this.readLocal(path, false);
      if (!current || current.sha256 !== local.sha256) return false;
      const resolution = await this.o.resolver.resolve({
        path,
        local: current.data!,
        remote: {
          ...this.version(v),
          load: async () => data,
          deviceId: origin.deviceId,
          ts: origin.ts,
        },
        base: base && this.baseVersion(base),
      });
      if (resolution.kind === "merged") {
        const written = await this.replaceFile(
          path,
          current.sha256,
          resolution.data,
        );
        if (!written) return false;
        this.setRecord(path, written, synced, data);
        if (written.sha256 !== synced?.sha256) this.queue.add(path);
        this.emit({
          type: "conflict",
          kind: "merged",
          path,
          deviceId: origin.deviceId,
        });
        return true;
      }
    }
    for (let attempt = 0; ; attempt++) {
      checkAttempts(attempt, path);
      const copyPath = await this.freeConflictPath(path, origin);
      // `null`: only if nothing took the name since freeConflictPath looked.
      const copy = await this.replaceFile(copyPath, null, data, v.mtime);
      if (!copy) continue;
      this.setRecord(copyPath, copy, null);
      // Keep the local file, now as an edit on top of `synced`. It is queued,
      // so a save since `local` was read is pushed with its own content.
      this.setRecord(path, local, synced, data);
      this.queue.add(path);
      this.queue.add(copyPath);
      this.emit({
        type: "conflict",
        kind: "both-modified",
        path,
        copyPath,
        deviceId: origin.deviceId,
      });
      return true;
    }
  }

  /**
   * A remote put for `path`, which this device renamed and has not pushed
   * yet. The remote edit follows the file to its new name: it replaces the
   * file there if the content is unchanged, or meets the local edit in the
   * conflict resolver. Returns false if `path` has no pending rename.
   */
  private async applyPutToRenamed(
    path: string,
    v: SyncedVersion,
    base: SyncedVersion,
    origin: Origin,
    remote: () => Promise<Uint8Array>,
  ): Promise<boolean> {
    const to = composeRenames(this.pending().renames).find(
      (r) => r.from === path,
    )?.to;
    if (!to || this.o.isExcluded(to) || syncedOf(this.files.get(to))) {
      return false;
    }
    for (let attempt = 0; ; attempt++) {
      checkAttempts(attempt, to);
      const target = await this.readLocal(to, attempt === 0);
      if (!target) return false;
      let done = true;
      /** The content of `v`. */
      let content: Uint8Array | undefined;
      if (target.sha256 === base.sha256) {
        content = await remote();
        const written = await this.replaceFile(
          to,
          target.sha256,
          content,
          v.mtime,
        );
        if (written) this.setRecord(to, written, null);
        done = written !== null;
      } else if (target.sha256 === v.sha256) {
        const file = target.data ? target : await this.readLocal(to, false);
        if (file?.sha256 === v.sha256) content = file.data;
      } else {
        content = await remote();
        done = await this.resolveConflict(to, target, v, base, origin, null, {
          remote,
          copyOnly: attempt >= MAX_MERGE_ATTEMPTS,
        });
      }
      if (done) {
        // `path` keeps the server's version, so the pending rename is pushed
        // as a rename of it, and any difference at `to` as a put after it.
        this.setRecord(path, null, v, content);
        return true;
      }
    }
  }

  /** A remote delete. A local edit wins and is uploaded again as a new file. */
  private async applyDelete(path: string, origin: Origin): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      checkAttempts(attempt, path);
      const local = await this.readLocal(path, attempt === 0);
      const base = syncedOf(this.files.get(path));
      if (!local) {
        this.removeRecord(path);
        return;
      }
      if (local.sha256 === base?.sha256) {
        // Refused if the file changed since it was read: decide again.
        if (!(await this.removeFile(path, local.sha256))) continue;
        this.removeRecord(path);
        return;
      }
      this.setRecord(path, local, null);
      this.queue.add(path);
      if (base) {
        this.emit({
          type: "conflict",
          kind: "delete-vs-modify",
          path,
          deviceId: origin.deviceId,
          kept: "local",
        });
      }
      return;
    }
  }

  /**
   * A remote rename. If `to` is free, it is a local rename, and a local edit
   * of `from` moves along as an edit of `to`. If the user already made the
   * same rename, the file at `to` is that file. Otherwise it becomes a delete
   * of `from`, and the put that follows at `to` brings the content, each with
   * the usual conflict rules.
   */
  private async applyMove({ from, to, origin }: PlannedMove): Promise<void> {
    const synced = syncedOf(this.files.get(from))!;
    const local = await this.readLocal(from, true);
    let moved: { file: LocalFile | null } | null = null;
    if (!syncedOf(this.files.get(to))) {
      const target = await this.o.vault.stat(to);
      if (local && !target && (await this.moveFile(from, to))) {
        // A save just before the move moved with the file, so trust `local`
        // only if size and mtime say the content is still the one hashed.
        const st = await this.o.vault.stat(to);
        const same = st && st.size === local.size && st.mtime === local.mtime;
        moved = { file: same ? local : await this.readLocal(to, false) };
      } else if (!local && target) {
        const file = await this.readLocal(to, true);
        if (file?.sha256 === synced.sha256 || this.renamedLocally(from, to)) {
          moved = { file };
        }
      }
    }
    if (!moved) {
      await this.applyDelete(from, origin);
      this.setMoved(to, null);
      return;
    }
    this.removeRecord(from);
    this.setRecord(to, moved.file, synced);
    this.setMoved(to, to);
    if (moved.file?.sha256 !== synced.sha256) this.queue.add(to);
  }

  /** Whether the user renamed `from` to `to` and it is not pushed yet. */
  private renamedLocally(from: string, to: string): boolean {
    return composeRenames(this.pending().renames).some(
      (r) => r.from === from && r.to === to,
    );
  }

  /**
   * Files that swapped names, or moved round a longer cycle. One without a
   * local edit is held in memory while the others move, then written to its
   * new path. If all have local edits, one becomes a delete and a put.
   */
  private async applyCycle(steps: PlannedMove[]): Promise<void> {
    let held = 0;
    let data: Uint8Array | undefined;
    for (const [i, { from }] of steps.entries()) {
      const local = await this.readLocal(from, false);
      if (local && local.sha256 === this.syncedSha256(from)) {
        held = i;
        data = local.data;
        break;
      }
    }
    const { from, to, origin } = steps[held]!;
    const synced = syncedOf(this.files.get(from))!;
    await this.applyDelete(from, origin);
    this.setMoved(to, null);
    // Each step's destination is the source of the one before it.
    for (let i = 1; i < steps.length; i++) {
      await this.applyMove(steps[(held + i) % steps.length]!);
    }
    if (!data) return;
    const written = await this.replaceFile(to, null, data, synced.mtime);
    if (!written) return;
    this.setRecord(to, written, synced);
    this.setMoved(to, to);
  }

  private async freeConflictPath(
    path: string,
    origin: Origin,
  ): Promise<string> {
    for (let attempt = 1; ; attempt++) {
      const candidate = conflictCopyPath(
        path,
        origin.deviceId,
        origin.ts,
        attempt,
      );
      if (
        !this.files.has(candidate) &&
        !this.queue.has(candidate) &&
        !(await this.o.vault.stat(candidate))
      ) {
        return candidate;
      }
    }
  }

  // -------------------------------------------------------------------- push

  private async pushQueued(batch: ChangeBatch): Promise<void> {
    if (batch.paths.length === 0) return;
    this.inflight = batch;
    try {
      await this.pushLocked(batch);
    } catch (e) {
      this.inflight = null;
      this.queue.restore(batch, this.o.retryDelayMs);
      await this.persistPending().catch(() => {});
      throw e;
    }
    this.inflight = null;
    await this.persistPending();
  }

  private async pushLocked(batch: ChangeBatch): Promise<void> {
    const { isExcluded } = this.o;
    const renames = composeRenames(batch.renames).filter(
      (r) => !isExcluded(r.from) && !isExcluded(r.to),
    );
    const paths = batch.paths.filter((p) => !isExcluded(p));
    for (const group of await this.splitBatch(paths, renames)) {
      await this.pushGroup(group);
    }
  }

  /** Splits a batch into commits of bounded size. Renames go in the first. */
  private async splitBatch(
    paths: string[],
    renames: Rename[],
  ): Promise<ChangeBatch[]> {
    const linked = new Set(renames.flatMap((r) => [r.from, r.to]));
    const groups: ChangeBatch[] = [];
    let current: ChangeBatch = { paths: [...linked], renames };
    let bytes = 0;
    for (const p of paths) {
      if (linked.has(p)) continue;
      const size = (await this.o.vault.stat(p))?.size ?? 0;
      if (
        current.paths.length > 0 &&
        (bytes + size > this.o.maxBatchBytes ||
          current.paths.length >= this.o.maxChangesPerCommit)
      ) {
        groups.push(current);
        current = { paths: [], renames: [] };
        bytes = 0;
      }
      current.paths.push(p);
      bytes += size;
    }
    if (current.paths.length > 0) groups.push(current);
    return groups;
  }

  /**
   * Pushes one commit. On a 409 for a stale head: pull, plan the changes
   * again, retry. On a 409 `missing_chunks` (GC deleted chunks this commit
   * reuses after the missing-chunk check): upload those too, retry.
   */
  private async pushGroup(group: ChangeBatch): Promise<void> {
    const { api, keys, vaultId, deviceId } = this.o;
    let reupload: string[] = [];
    for (let attempt = 1; ; attempt++) {
      const plan = await this.planChanges(group);
      if (plan.length === 0) {
        await this.persist();
        return;
      }
      await this.uploadChunks(plan, reupload);
      reupload = [];
      const baseSeq = this.state.lastSeq;
      const commit: Commit = {
        v: FORMAT_VERSION,
        id: bytesToBase64Url(randomBytes(16)),
        deviceId,
        baseSeq,
        ts: this.o.clock.now(),
        changes: plan.map((p) => p.change),
      };
      const payload = encodeCommit(keys, vaultId, commit);
      const result = await api.pushCommit(vaultId, {
        baseSeq,
        payload,
        chunks: commitChunks(commit),
      });
      if (result.ok) {
        if (result.seq !== baseSeq + 1) {
          throw new ProtocolError(
            `commit on ${baseSeq} was given seq ${result.seq}`,
          );
        }
        this.observeHead(result.seq);
        this.recordPushed(result.seq, plan);
        this.state.lastSeq = result.seq;
        await this.persist();
        this.emit({ type: "pushed", seq: result.seq, changes: plan.length });
        return;
      }
      if ("missing" in result) {
        if (attempt >= this.o.maxPushAttempts) {
          throw new SyncError(
            `push still missing chunks after ${attempt} attempts`,
          );
        }
        reupload = result.missing;
        continue;
      }
      this.observeHead(result.head);
      if (attempt >= this.o.maxPushAttempts) {
        throw new SyncError(`push still conflicting after ${attempt} attempts`);
      }
      // Rebase: apply what landed first, then plan the changes again.
      await this.pullLocked();
    }
  }

  /**
   * Turns queued paths into commit changes by comparing each file with its
   * synced version. A rename is used when the old path is gone, the new one
   * holds a file the server does not have yet, and `to` is otherwise free;
   * a put follows if the content changed too.
   */
  private async planChanges(group: ChangeBatch): Promise<PlannedChange[]> {
    const overlay = new Map<string, SyncedVersion | null>();
    const synced = (p: string) =>
      overlay.has(p) ? overlay.get(p)! : syncedOf(this.files.get(p));
    const locals = new Map<string, LocalFile | null>();
    const local = async (p: string) => {
      if (!locals.has(p)) locals.set(p, await this.readLocal(p, false));
      return locals.get(p)!;
    };

    const plan: PlannedChange[] = [];
    for (const { from, to } of group.renames) {
      const s = synced(from);
      if (!s || synced(to) || (await local(from))) continue;
      const target = await local(to);
      if (!target) continue;
      plan.push({
        change: { op: "rename", from, to, prevSha256: s.sha256 },
        local: target,
        pieces: [],
      });
      overlay.set(to, s);
      overlay.set(from, null);
    }

    for (const path of new Set(group.paths)) {
      const l = await local(path);
      const s = synced(path);
      if (!l) {
        if (s) {
          plan.push({
            change: { op: "delete", path, prevSha256: s.sha256 },
            local: null,
            pieces: [],
          });
        }
        continue;
      }
      if (s && l.sha256 === s.sha256) {
        // Unchanged. Refresh the hash cache, unless a rename records it.
        if (!overlay.has(path)) this.setRecord(path, l, s);
        continue;
      }
      const pieces = splitIntoChunks(l.data!);
      plan.push({
        change: {
          op: "put",
          path,
          chunks: pieces.map((c) => chunkId(this.o.keys.id, c)),
          size: l.size,
          sha256: l.sha256,
          mtime: Math.max(0, Math.floor(l.mtime)),
          prevSha256: s?.sha256 ?? null,
        },
        local: l,
        pieces,
      });
    }
    return plan;
  }

  /**
   * Asks which chunks the server lacks, then encrypts and uploads those, plus
   * the ones in `reupload` that the plan still uses.
   */
  private async uploadChunks(
    plan: PlannedChange[],
    reupload: readonly string[] = [],
  ): Promise<void> {
    const { api, keys, vaultId } = this.o;
    const pieces = new Map<string, Uint8Array>();
    for (const p of plan) {
      if (p.change.op !== "put") continue;
      p.change.chunks.forEach((id, i) => pieces.set(id, p.pieces[i]!));
    }
    const missing = new Set(reupload.filter((id) => pieces.has(id)));
    for (const ids of chunked([...pieces.keys()], MAX_IDS_PER_REQUEST)) {
      for (const id of await api.missingChunks(vaultId, ids)) missing.add(id);
    }
    await mapLimit([...missing], this.o.concurrency, async (id) => {
      const plaintext = pieces.get(id);
      if (!plaintext) {
        throw new ProtocolError(
          `server asked for chunk ${id}, which was not offered`,
        );
      }
      const { envelope } = encryptChunk(keys, vaultId, plaintext, {
        padme: this.o.padme,
      });
      await api.putChunk(vaultId, id, envelope);
    });
  }

  /** Updates the index after commit `seq` landed. */
  private recordPushed(seq: number, plan: PlannedChange[]): void {
    for (const { change, local } of plan) {
      switch (change.op) {
        case "put":
          this.setRecord(change.path, local, {
            seq,
            sha256: change.sha256,
            size: change.size,
            chunks: change.chunks,
            mtime: change.mtime,
          });
          break;
        case "delete":
          this.removeRecord(change.path);
          break;
        case "rename": {
          const moved = syncedOf(this.files.get(change.from))!;
          this.removeRecord(change.from);
          this.setRecord(change.to, local, { ...moved, seq });
          break;
        }
      }
    }
  }

  // -------------------------------------------------------------------- scan

  private async scanLocked(): Promise<void> {
    const { isExcluded } = this.o;
    const paths = new Set(
      (await this.o.vault.list()).filter((p) => !isExcluded(p)),
    );
    for (const [p, rec] of this.files) {
      if (!isExcluded(p)) paths.add(p);
      // The exclusions may have changed.
      this.bases.track(p, rec);
    }
    for (const path of paths) {
      const local = await this.readLocal(path, true);
      const rec = this.files.get(path);
      const synced = syncedOf(rec);
      if ((local?.sha256 ?? null) !== (synced?.sha256 ?? null)) {
        this.queue.add(path);
      } else if (!local) {
        this.removeRecord(path);
      } else if (
        rec &&
        (rec.mtime !== local.mtime || rec.size !== local.size)
      ) {
        this.setRecord(path, local, synced);
        if (this.bases.stagedBytes >= SAVE_EVERY_BYTES) await this.persist();
      }
    }
    await this.persist();
  }
}

const NO_BASES: BaseChanges = { putBases: [], deleteBases: [] };

/**
 * Saves the index with `bases`. If that fails (storage full, say), tries only
 * removing bases, which makes room, and then leaving them alone. Returns the
 * changes that were made. Throws if the index itself cannot be saved.
 */
async function writeWithBases(
  bases: BaseChanges,
  write: (part: BaseChanges) => Promise<void>,
): Promise<BaseChanges> {
  const parts = [NO_BASES];
  if (bases.deleteBases.length > 0) parts.unshift({ ...bases, putBases: [] });
  if (bases.putBases.length > 0) parts.unshift(bases);
  for (const [i, part] of parts.entries()) {
    try {
      await write(part);
      return part;
    } catch (e) {
      if (i === parts.length - 1) throw e;
    }
  }
  return NO_BASES;
}

function closedError(): SyncError {
  return new SyncError("sync was stopped");
}

function renameKey(from: string, to: string): string {
  return `${from}\0${to}`;
}

/** Joins rename chains (a→b, b→c becomes a→c) and drops renames back. */
export function composeRenames(renames: readonly Rename[]): Rename[] {
  const chains: Rename[] = [];
  for (const r of renames) {
    const chain = chains.find((c) => c.to === r.from);
    if (chain) chain.to = r.to;
    else chains.push({ from: r.from, to: r.to });
  }
  return chains.filter((c) => c.from !== c.to);
}
