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
  MAX_IDS_PER_REQUEST,
} from "@privatesync/protocol";
import { type ApiClient, isCommitsPruned } from "./api.ts";
import {
  CheckpointWriter,
  DEFAULT_CHECKPOINT_INTERVAL,
} from "./checkpoints.ts";
import { downloadChunks } from "./assemble.ts";
import {
  decodeCheckpoint,
  decodeCommit,
  encodeCommit,
  sha256Hex,
} from "./codec.ts";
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
import {
  type ChangeBatch,
  ChangeQueue,
  DEFAULT_DEBOUNCE,
  type DebounceOptions,
} from "./queue.ts";
import {
  type Clock,
  type FileRecord,
  type FileStat,
  type IndexStore,
  type PendingChanges,
  type Rename,
  type SyncedVersion,
  type SyncState,
  systemClock,
  type VaultAdapter,
} from "./types.ts";
import { chunked, mapLimit, Mutex } from "./util.ts";

export interface SyncEngineOptions {
  vaultId: string;
  deviceId: string;
  keys: VaultSubkeys;
  vault: VaultAdapter;
  api: ApiClient;
  index: IndexStore;
  debounce?: Partial<DebounceOptions>;
  /** Chunk uploads and downloads in flight at once. Default 3. */
  concurrency?: number;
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
   * GC pruned commits this device had not pulled yet, so it caught up from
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

/** Where a remote change came from. */
interface Origin {
  seq: number;
  deviceId: string;
  ts: number;
}

interface PlannedChange {
  change: Change;
  /** For a put: the file as read. For a rename: the file at `to`. */
  local: LocalFile | null;
  /** For a put: the plaintext of each chunk. */
  pieces: Uint8Array[];
}

/** Device name used in conflict copies made from a checkpoint. */
const CHECKPOINT_DEVICE = "remote";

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

  private constructor(options: SyncEngineOptions) {
    this.o = {
      vaultId: options.vaultId,
      deviceId: options.deviceId,
      keys: options.keys,
      vault: options.vault,
      api: options.api,
      index: options.index,
      concurrency: options.concurrency ?? 3,
      padme: options.padme ?? false,
      isExcluded: options.isExcluded ?? (() => false),
      resolver: options.conflictResolver ?? mergeResolver(),
      clock: options.clock ?? systemClock,
      maxPushAttempts: options.maxPushAttempts ?? 5,
      retryDelayMs: options.retryDelayMs ?? 30_000,
      maxBatchBytes: options.maxBatchBytes ?? 32 * 1024 * 1024,
      maxChangesPerCommit: options.maxChangesPerCommit ?? 500,
    };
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

  /** Stops the debounce timer. Pending changes stay in the index. */
  close(): void {
    this.closed = true;
    this.queue.dispose();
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
      }
    });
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

  /** Writes the touched records, the state and the queue in one batch. */
  private async persist(): Promise<void> {
    const touched = this.touched;
    this.touched = new Map();
    const putFiles: FileRecord[] = [];
    const deleteFiles: string[] = [];
    for (const [path, rec] of touched) {
      if (rec) putFiles.push(rec);
      else deleteFiles.push(path);
    }
    try {
      await this.o.index.write({
        putFiles,
        deleteFiles,
        state: { ...this.state },
        pending: this.pending(),
      });
    } catch (e) {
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

  private syncedOf(rec: FileRecord | undefined): SyncedVersion | null {
    if (!rec || rec.syncedSha256 === null) return null;
    return {
      seq: rec.syncedSeq,
      sha256: rec.syncedSha256,
      size: rec.syncedSize,
      chunks: rec.syncedChunks,
      mtime: rec.syncedMtime,
    };
  }

  private setRecord(
    path: string,
    local: LocalFile | null,
    synced: SyncedVersion | null,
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
  }

  private removeRecord(path: string): void {
    if (!this.files.has(path)) return;
    this.files.delete(path);
    this.touched.set(path, null);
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
  // hashes.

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
    return { sha256, size: data.length, mtime: st.mtime };
  }

  /** Deletes `path` if it still has the hash `expected`. False if it changed. */
  private async removeFile(path: string, expected: string): Promise<boolean> {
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

  /** Downloads `v` on the first call and returns the same bytes after. */
  private lazyDownload(v: SyncedVersion): () => Promise<Uint8Array> {
    let data: Promise<Uint8Array> | undefined;
    return () => (data ??= this.download(v));
  }

  /** Downloads, decrypts and reassembles a version, checking size and hash. */
  private async download(v: {
    sha256: string;
    size: number;
    chunks: string[];
  }) {
    const data = await downloadChunks(this.o, v);
    if (data.length !== v.size || sha256Hex(data) !== v.sha256) {
      throw new IntegrityError(`downloaded file does not match ${v.sha256}`);
    }
    return data;
  }

  private version(v: SyncedVersion): ConflictVersion {
    return {
      sha256: v.sha256,
      size: v.size,
      chunks: [...v.chunks],
      load: () => this.download(v),
    };
  }

  // -------------------------------------------------------------------- pull

  private async pullLocked(): Promise<void> {
    if (this.state.lastSeq === 0) await this.loadCheckpoint();
    let applied = 0;
    for (;;) {
      let page;
      try {
        page = await this.o.api.listCommits(this.o.vaultId, this.state.lastSeq);
      } catch (e) {
        if (!isCommitsPruned(e)) throw e;
        // GC pruned commits this device still needs: catch up from the
        // latest checkpoint. Each reload moves lastSeq forward, so this ends.
        const fromSeq = this.state.lastSeq;
        const seq = await this.loadCheckpoint(true);
        this.emit({ type: "reloaded", seq, fromSeq });
        continue;
      }
      this.observeHead(page.head);
      for (const stored of page.commits) {
        if (stored.seq !== this.state.lastSeq + 1) {
          throw new ProtocolError(
            `expected commit ${this.state.lastSeq + 1}, got ${stored.seq}`,
          );
        }
        const commit = decodeCommit(this.o.keys, this.o.vaultId, stored);
        await this.applyCommit(stored.seq, commit);
        applied++;
      }
      if (page.commits.length === 0 || this.state.lastSeq >= page.head) break;
    }
    await this.persist();
    if (applied > 0) {
      this.emit({ type: "pulled", seq: this.state.lastSeq, commits: applied });
    }
  }

  /**
   * Applies the latest checkpoint, if there is one, and returns its seq. A
   * fresh device starts this way. So does a device that fell behind a GC
   * (`required`): its index is reconciled with the checkpoint as if the
   * commits in between had been applied. A synced path missing from the
   * checkpoint is a remote delete, and every file in it a remote put, each
   * with the usual conflict rules, so changes not yet pushed survive.
   */
  private async loadCheckpoint(required = false): Promise<number> {
    const { api, keys, vaultId } = this.o;
    const info = await api.latestCheckpoint(vaultId);
    if (!info || info.seq <= this.state.lastSeq) {
      if (!required) return this.state.lastSeq;
      throw new ProtocolError(
        `commits after ${this.state.lastSeq} were pruned, but there is no later checkpoint`,
      );
    }
    const envelope = await api.getCheckpoint(vaultId, info.seq);
    const checkpoint = decodeCheckpoint(keys, vaultId, info.seq, envelope);
    const origin: Origin = {
      seq: checkpoint.seq,
      deviceId: CHECKPOINT_DEVICE,
      ts: this.o.clock.now(),
    };
    const gone = [...this.files.values()].filter(
      (r) => r.syncedSha256 !== null && !(r.path in checkpoint.files),
    );
    for (const r of gone) await this.applyDelete(r.path, origin);
    for (const [path, f] of Object.entries(checkpoint.files)) {
      await this.applyPut(path, { ...f, seq: checkpoint.seq }, origin);
    }
    this.state.lastSeq = checkpoint.seq;
    this.state.highestSeq = Math.max(this.state.highestSeq, checkpoint.seq);
    await this.persist();
    return checkpoint.seq;
  }

  private async applyCommit(seq: number, commit: Commit): Promise<void> {
    const origin: Origin = { seq, deviceId: commit.deviceId, ts: commit.ts };
    for (const change of commit.changes) {
      switch (change.op) {
        case "put":
          await this.applyPut(
            change.path,
            {
              seq,
              sha256: change.sha256,
              size: change.size,
              chunks: change.chunks,
              mtime: change.mtime,
            },
            origin,
          );
          break;
        case "delete":
          await this.applyDelete(change.path, origin);
          break;
        case "rename":
          await this.applyRename(change.from, change.to, origin);
          break;
      }
    }
    this.state.lastSeq = seq;
    this.state.highestSeq = Math.max(this.state.highestSeq, seq);
    await this.persist();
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
   */
  private async applyPut(
    path: string,
    v: SyncedVersion,
    origin: Origin,
  ): Promise<void> {
    if (this.o.isExcluded(path)) return;
    const remote = this.lazyDownload(v);
    for (let attempt = 0; ; attempt++) {
      checkAttempts(attempt, path);
      if (await this.tryApplyPut(path, v, origin, remote, attempt)) return;
    }
  }

  /** One attempt at `applyPut`. False if the local file changed meanwhile. */
  private async tryApplyPut(
    path: string,
    v: SyncedVersion,
    origin: Origin,
    remote: () => Promise<Uint8Array>,
    attempt: number,
  ): Promise<boolean> {
    // After a refused write, hash the file again rather than trust the cache.
    const local = await this.readLocal(path, attempt === 0);
    const base = this.syncedOf(this.files.get(path));
    if (local && local.sha256 === v.sha256) {
      this.setRecord(path, local, v);
      return true;
    }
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
    const { remote } = options;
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
          load: remote,
          deviceId: origin.deviceId,
          ts: origin.ts,
        },
        base: base && this.version(base),
      });
      if (resolution.kind === "merged") {
        const written = await this.replaceFile(
          path,
          current.sha256,
          resolution.data,
        );
        if (!written) return false;
        this.setRecord(path, written, synced);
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
    const data = await remote();
    for (let attempt = 0; ; attempt++) {
      checkAttempts(attempt, path);
      const copyPath = await this.freeConflictPath(path, origin);
      // `null`: only if nothing took the name since freeConflictPath looked.
      const copy = await this.replaceFile(copyPath, null, data, v.mtime);
      if (!copy) continue;
      this.setRecord(copyPath, copy, null);
      // Keep the local file, now as an edit on top of `synced`. It is queued,
      // so a save since `local` was read is pushed with its own content.
      this.setRecord(path, local, synced);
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
    if (!to || this.o.isExcluded(to) || this.syncedOf(this.files.get(to))) {
      return false;
    }
    for (let attempt = 0; ; attempt++) {
      checkAttempts(attempt, to);
      const target = await this.readLocal(to, attempt === 0);
      if (!target) return false;
      let done = true;
      if (target.sha256 === base.sha256) {
        const written = await this.replaceFile(
          to,
          target.sha256,
          await remote(),
          v.mtime,
        );
        if (written) this.setRecord(to, written, null);
        done = written !== null;
      } else if (target.sha256 !== v.sha256) {
        done = await this.resolveConflict(to, target, v, base, origin, null, {
          remote,
          copyOnly: attempt >= MAX_MERGE_ATTEMPTS,
        });
      }
      if (done) {
        // `path` keeps the server's version, so the pending rename is pushed
        // as a rename of it, and any difference at `to` as a put after it.
        this.setRecord(path, null, v);
        return true;
      }
    }
  }

  /** A remote delete. A local edit wins and is uploaded again as a new file. */
  private async applyDelete(path: string, origin: Origin): Promise<void> {
    if (this.o.isExcluded(path)) return;
    for (let attempt = 0; ; attempt++) {
      checkAttempts(attempt, path);
      const local = await this.readLocal(path, attempt === 0);
      const base = this.syncedOf(this.files.get(path));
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
   * of `from` moves along as an edit of `to`. Otherwise it becomes a delete
   * of `from` and a put of its synced version at `to`, each with the usual
   * conflict rules.
   */
  private async applyRename(
    from: string,
    to: string,
    origin: Origin,
  ): Promise<void> {
    const synced = this.syncedOf(this.files.get(from));
    // Without a synced version of `from` (an excluded path, say) the content
    // for `to` is unknown here. It arrives with the file's next put.
    if (!synced) return;
    const moved = { ...synced, seq: origin.seq };
    if (!this.o.isExcluded(from) && !this.o.isExcluded(to)) {
      const local = await this.readLocal(from, true);
      const target = await this.o.vault.stat(to);
      if (
        local &&
        !target &&
        !this.syncedOf(this.files.get(to)) &&
        (await this.moveFile(from, to))
      ) {
        // A save just before the move moved with the file, so trust `local`
        // only if size and mtime say the content is still the one hashed.
        const st = await this.o.vault.stat(to);
        const now =
          st && st.size === local.size && st.mtime === local.mtime
            ? local
            : await this.readLocal(to, false);
        this.removeRecord(from);
        this.setRecord(to, now, moved);
        if ((now?.sha256 ?? null) !== synced.sha256) this.queue.add(to);
        return;
      }
    }
    await this.applyDelete(from, origin);
    await this.applyPut(to, moved, origin);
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
      overlay.has(p) ? overlay.get(p)! : this.syncedOf(this.files.get(p));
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
          const moved = this.syncedOf(this.files.get(change.from))!;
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
    for (const p of this.files.keys()) if (!isExcluded(p)) paths.add(p);
    for (const path of paths) {
      const local = await this.readLocal(path, true);
      const rec = this.files.get(path);
      const synced = this.syncedOf(rec);
      if ((local?.sha256 ?? null) !== (synced?.sha256 ?? null)) {
        this.queue.add(path);
      } else if (!local) {
        this.removeRecord(path);
      } else if (
        rec &&
        (rec.mtime !== local.mtime || rec.size !== local.size)
      ) {
        this.setRecord(path, local, synced);
      }
    }
    await this.persist();
  }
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
