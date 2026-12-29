// Cleanup (plan §4.4): the server keeps the latest version of every file and
// nothing older. The server cannot read commits, so a device works out what is
// no longer used. It permanently deletes data that has no other copy on the
// server, so every step is checked first, and when in doubt it deletes nothing:
//
// 1. Start only from a device that has caught up (`SyncEngine.syncedState`),
//    at the seq H it is at.
// 2. Fold the server's files at H from the log: from the checkpoint the log
//    starts at, which the cleanup before this one checked the same way, plus
//    every commit after it. Compare them with this device's index, which the
//    engine built on its own as the changes arrived.
// 3. Upload the checkpoint for H, read it back, decrypt it and compare it with
//    the fold. A stolen device token can upload garbage at a seq, but nothing
//    that decrypts.
// 4. List the chunks the server stores, and check that every chunk of that
//    checkpoint is among them.
// 5. Prune the commits before H. From here on, devices start from the
//    checkpoint.
// 6. Delete the chunks that neither the checkpoint nor a later commit uses.
// 7. Tell the server that the cleanup is finished.
//
// Stopping between any two steps is safe: up to 5 nothing is lost, and after
// it only garbage is left. Nothing needs to be remembered to resume, since
// step 6 finds its chunks in the listing, not in the commits that were pruned.
// So any device can carry on, at a later seq as well.
//
// Other devices need not be idle. The server keeps a chunk that a commit after
// H lists, and refuses (409 `missing_chunks`) commits that list a chunk once
// it is being deleted, so the device pushing uploads it again. If another
// device cleans up past H meanwhile, this one stops.

import { DecryptionError, type VaultSubkeys } from "@privatesync/crypto";
import {
  type CheckpointFile,
  type CleanupStatusResponse,
  type Commit,
  type GcRequest,
  type GcResponse,
  LEFTOVER_CHUNK_MIN_AGE_MS,
  MAX_GC_CHUNKS,
} from "@privatesync/protocol";
import { ApiError, type CleanupApiClient, isNotFound } from "./api.ts";
import { encodeCheckpoint } from "./codec.ts";
import type { SyncedState } from "./engine.ts";
import { CleanupRefusedError, ProtocolError, SyncError } from "./errors.ts";
import {
  applyToSnapshot,
  fetchCheckpoint,
  readCommits,
  type SnapshotFiles,
  snapshotCheckpoint,
  snapshotChunks,
} from "./snapshot.ts";
import { type FileRecord, syncedOf } from "./types.ts";
import { chunked } from "./util.ts";

const HOUR_MS = 60 * 60 * 1000;

/**
 * When a cleanup is due. All of it is counted on the server, so it holds for
 * the vault, however many devices there are.
 */
export const CLEANUP_TRIGGERS = Object.freeze({
  /** After this many changes since the last cleanup... */
  commits: 200,
  /** ...but not more often than this. */
  minIntervalMs: HOUR_MS,
  /** After any change at all, once the last cleanup is this long ago. */
  maxIntervalMs: 24 * HOUR_MS,
  /** Without any change: only leftovers of uploads can have come up. */
  idleIntervalMs: 7 * 24 * HOUR_MS,
  /**
   * An unfinished cleanup is carried on after this long. Until then another
   * device may be working on it. It also spreads a large backlog over the
   * day, see {@link CLEANUP_LIMITS}.
   */
  resumeMs: 6 * HOUR_MS,
});

/**
 * The most one cleanup deletes; the next one takes the rest. The Workers Free
 * plan allows an account 100,000 row writes a day in Durable Objects, and past
 * that syncing stops until midnight UTC. A full cleanup writes up to about
 * 17,000 rows (one per commit, up to four per chunk), and there are at most
 * four a day while it is unfinished.
 */
export const CLEANUP_LIMITS = Object.freeze({
  /** `prune` requests, of up to `MAX_PRUNE_COMMITS` commits each. */
  pruneRequests: 5,
  chunks: 3000,
});

/** Whether the vault should be cleaned up now. */
export function isCleanupDue(status: CleanupStatusResponse): boolean {
  const { head, cleanedSeq, unfinished, ageMs } = status;
  const t = CLEANUP_TRIGGERS;
  if (head === 0) return false;
  if (unfinished) return ageMs >= t.resumeMs;
  const commits = head - cleanedSeq;
  if (commits >= t.commits && ageMs >= t.minIntervalMs) return true;
  if (commits > 0 && ageMs >= t.maxIntervalMs) return true;
  return ageMs >= t.idleIntervalMs;
}

export interface CleanupOptions {
  api: CleanupApiClient;
  keys: Pick<VaultSubkeys, "meta">;
  vaultId: string;
  /**
   * A copy of the management key, for one request; it is wiped after use.
   * Throws once the vault is locked.
   */
  managementKey: () => Uint8Array;
  /** Paths the device does not sync. Its index says nothing about them. */
  isExcluded: (path: string) => boolean;
  /** Once aborted, no further request is made. */
  signal?: AbortSignal | undefined;
  /** Default {@link CLEANUP_LIMITS}. */
  limits?: { pruneRequests: number; chunks: number };
}

/**
 * `done`: `left` says whether the limits left something for the next one.
 * `superseded`: another device has cleaned up past this one's seq.
 */
export type CleanupResult =
  | {
      kind: "done";
      seq: number;
      prunedCommits: number;
      deletedChunks: number;
      left: boolean;
    }
  | { kind: "superseded" };

class Superseded extends Error {}

/**
 * Cleans up to `state.seq`. Throws {@link CleanupRefusedError} if a check
 * failed; then nothing was deleted. After any other error, what was not
 * deleted yet is left for the next cleanup.
 */
export async function runCleanup(
  o: CleanupOptions,
  state: SyncedState,
): Promise<CleanupResult> {
  try {
    return await new Cleanup(o, state).run();
  } catch (e) {
    if (e instanceof Superseded) return { kind: "superseded" };
    throw e;
  }
}

class Cleanup {
  private readonly seq: number;
  /** Where the log starts, as far as this cleanup knows. */
  private start = 0;

  constructor(
    private readonly o: CleanupOptions,
    private readonly state: SyncedState,
  ) {
    this.seq = state.seq;
  }

  async run(): Promise<CleanupResult> {
    const { api, vaultId } = this.o;
    const status = await this.step(() => api.cleanupStatus(vaultId));
    if (status.prunedBefore > this.seq) throw new Superseded();
    if (status.head < this.seq) {
      throw new CleanupRefusedError(
        "the server reports fewer changes than this device has seen",
      );
    }
    this.start = status.prunedBefore;

    const files = await this.foldLog();
    const stored =
      this.start === this.seq ? files : await this.storeCheckpoint(files);
    const unused = await this.unusedChunks(stored);

    // Every check has passed. From here on things are deleted.
    let left = false;
    let prunedCommits = 0;
    const limits = this.o.limits ?? CLEANUP_LIMITS;
    for (let i = 0; i < limits.pruneRequests; i++) {
      const pruned = await this.gc({ step: "prune", seq: this.seq });
      this.start = this.seq;
      prunedCommits += pruned.prunedCommits;
      left = pruned.more;
      if (!left) break;
    }
    let deletedChunks = 0;
    left ||= unused.length > limits.chunks;
    const chunks = unused.slice(0, limits.chunks);
    try {
      for (const ids of chunked(chunks, MAX_GC_CHUNKS)) {
        const { deleted } = await this.gc({
          step: "delete",
          seq: this.seq,
          chunks: ids,
        });
        deletedChunks += deleted;
      }
    } catch (e) {
      // A commit after `seq` does not say which chunks it uses. The next
      // cleanup starts after it, and can read them from the commit itself.
      if (!(e instanceof ApiError && e.code === "unlisted_chunks")) throw e;
      left = true;
    }
    await this.gc({ step: "finish", seq: this.seq, left });
    return {
      kind: "done",
      seq: this.seq,
      prunedCommits,
      deletedChunks,
      left,
    };
  }

  /**
   * The server's files at `seq`, from the log alone, after comparing them with
   * this device's index.
   */
  private async foldLog(): Promise<SnapshotFiles> {
    const src = this.o;
    let files: SnapshotFiles = new Map();
    /** The last commit that touched each path. */
    const touched = new Map<string, number>();
    let last = this.start;
    try {
      if (last > 0) files = await this.step(() => fetchCheckpoint(src, last));
      await this.step(async () => {
        for await (const { seq, commit } of readCommits(src, last, this.seq)) {
          this.checkStopped();
          applyToSnapshot(files, commit);
          for (const path of touchedPaths(commit)) touched.set(path, seq);
          last = seq;
        }
      });
    } catch (e) {
      if (!isUnusable(e)) throw e;
      return this.refuse("the server's log is damaged");
    }
    if (last !== this.seq) {
      await this.refuse("some changes are missing from the server's log");
    }
    const wrong = this.state.files.filter(
      (rec) =>
        !this.o.isExcluded(rec.path) &&
        !agrees(rec, files.get(rec.path), this.start, touched.get(rec.path)),
    );
    if (wrong.length > 0) {
      await this.refuse(
        `the server's log and this device disagree about ${nameFiles(wrong.map((rec) => rec.path))}`,
      );
    }
    return files;
  }

  /**
   * Uploads the checkpoint for `seq`, unless there is one. Returns what the
   * server then has there, after comparing it with `files`.
   */
  private async storeCheckpoint(files: SnapshotFiles): Promise<SnapshotFiles> {
    const { api, keys, vaultId } = this.o;
    const envelope = encodeCheckpoint(
      keys,
      vaultId,
      snapshotCheckpoint(this.seq, files),
    );
    await this.step(async () => {
      try {
        await api.putCheckpoint(vaultId, this.seq, envelope);
      } catch (e) {
        // There is one already: from another device, or from an earlier try.
        if (!(e instanceof ApiError && e.status === 409)) throw e;
      }
    });
    let stored: SnapshotFiles | null = null;
    try {
      stored = await this.step(() => fetchCheckpoint(this.o, this.seq));
    } catch (e) {
      if (!isUnusable(e)) throw e;
    }
    if (!stored || !sameFiles(stored, files)) {
      return this.refuse(
        "the list of files stored on the server is not the one this device made. Someone else may be using one of your devices' access: check Settings > Devices",
      );
    }
    return stored;
  }

  /** The chunks nothing uses, after checking that all the others are there. */
  private async unusedChunks(files: SnapshotFiles): Promise<string[]> {
    const { api, vaultId } = this.o;
    const used = snapshotChunks(files);
    const missing = new Set(used);
    const unused: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.step(() => api.listChunks(vaultId, cursor));
      for (const { id, ageMs, refSeq, deleting } of page.chunks) {
        if (used.has(id)) {
          if (!deleting) missing.delete(id);
        } else if (
          // Listed by a commit this cleanup has read, and replaced since.
          (refSeq > 0 && refSeq <= this.seq) ||
          // Never committed, or by a plugin that did not list chunks.
          (refSeq === 0 && ageMs >= LEFTOVER_CHUNK_MIN_AGE_MS)
        ) {
          unused.push(id);
        }
      }
      cursor = page.cursor ?? undefined;
    } while (cursor !== undefined);
    if (missing.size > 0) {
      const broken = [...files]
        .filter(([, f]) => f.chunks.some((id) => missing.has(id)))
        .map(([path]) => path);
      await this.refuse(
        `the server has lost part of the content of ${nameFiles(broken)}`,
      );
    }
    return unused;
  }

  private async gc(request: GcRequest): Promise<GcResponse> {
    return this.step(async () => {
      const key = this.o.managementKey();
      try {
        return await this.o.api.gc(this.o.vaultId, request, key);
      } finally {
        key.fill(0);
      }
    });
  }

  /**
   * Runs one request, unless the cleanup was stopped. If the server no longer
   * has what the request needs, another device may have cleaned up meanwhile.
   */
  private async step<T>(task: () => Promise<T>): Promise<T> {
    this.checkStopped();
    try {
      return await task();
    } catch (e) {
      const gone =
        e instanceof ApiError &&
        (e.status === 404 ||
          e.status === 410 ||
          e.code === "no_checkpoint" ||
          e.code === "not_pruned");
      if (gone) await this.checkSuperseded();
      throw e;
    }
  }

  /**
   * Something is wrong. If another device has cleaned up since this one
   * started, that explains it; if not, the user should know.
   */
  private async refuse(reason: string): Promise<never> {
    this.checkStopped();
    await this.checkSuperseded();
    throw new CleanupRefusedError(reason);
  }

  private async checkSuperseded(): Promise<void> {
    const { api, vaultId } = this.o;
    const { prunedBefore } = await api.cleanupStatus(vaultId);
    if (prunedBefore !== this.start) throw new Superseded();
  }

  private checkStopped(): void {
    if (this.o.signal?.aborted) throw new SyncError("cleanup was stopped");
  }
}

/** The server answered, but what it has is missing, damaged or forged. */
function isUnusable(e: unknown): boolean {
  return (
    isNotFound(e) || e instanceof DecryptionError || e instanceof ProtocolError
  );
}

function touchedPaths(commit: Commit): string[] {
  return commit.changes.flatMap((c) =>
    c.op === "rename" ? [c.from, c.to] : [c.path],
  );
}

/**
 * Whether an index record fits the server's `file` at its path. `start` is
 * where the fold started and `touched` the last commit that changed the path.
 */
function agrees(
  rec: FileRecord,
  file: CheckpointFile | undefined,
  start: number,
  touched: number | undefined,
): boolean {
  const synced = syncedOf(rec);
  // A file the server does not have yet, or an old record: the path was
  // excluded on this device for a while, and changed meanwhile.
  if (!synced || synced.seq < start || synced.seq < (touched ?? 0)) return true;
  return (
    file !== undefined &&
    file.sha256 === synced.sha256 &&
    sameChunks(file.chunks, synced.chunks)
  );
}

function sameFiles(a: SnapshotFiles, b: SnapshotFiles): boolean {
  if (a.size !== b.size) return false;
  for (const [path, x] of a) {
    const y = b.get(path);
    if (
      !y ||
      x.sha256 !== y.sha256 ||
      x.size !== y.size ||
      x.mtime !== y.mtime ||
      !sameChunks(x.chunks, y.chunks)
    ) {
      return false;
    }
  }
  return true;
}

function sameChunks(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/** Up to three paths, and how many more there are. */
function nameFiles(paths: readonly string[]): string {
  const names = paths.slice(0, 3).join(", ");
  const more = paths.length - 3;
  return more > 0 ? `${names} and ${more} more` : names;
}
