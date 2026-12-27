// Version history (plan §6.5): every version of every file, read back from
// the commit log. The server keeps every commit and chunk until GC prunes them
// (plan §4.4), so a file's history is the puts, renames and deletes that
// touched it. Restoring writes the old content back to the vault and pushes it
// as a normal new version; history is never rewritten.
//
// `VersionHistory` is separate from the engine and only reads from the
// server. It replays the log once, then fetches only the commits after the
// last one it saw.

import type { VaultSubkeys } from "@privatesync/crypto";
import type { CheckpointInfo, Commit } from "@privatesync/protocol";
import { type ApiClient, ApiError, type GcApiClient } from "./api.ts";
import { downloadChunks } from "./assemble.ts";
import { decodeCheckpoint, decodeCommit, sha256Hex } from "./codec.ts";
import { IntegrityError, ProtocolError, SyncError } from "./errors.ts";
import type { VaultAdapter } from "./types.ts";
import { Mutex } from "./util.ts";

/** One version of a file: its content as of commit (or checkpoint) `seq`. */
export interface FileVersionInfo {
  /** The commit that made this version, or the checkpoint it came from. */
  seq: number;
  /** The file's path at this version. A rename changes it. */
  path: string;
  /** How the version came about. A rename keeps the content it had. */
  kind: "put" | "rename" | "checkpoint";
  /** For a rename: the path before it. */
  renamedFrom?: string;
  /** The device that made the commit; `null` for a checkpoint. */
  deviceId: string | null;
  /** When: the commit's time on its device, or the checkpoint's upload time. */
  ts: number;
  size: number;
  sha256: string;
  chunks: string[];
  /** The file's modification time when it was pushed. */
  mtime: number;
}

/** A file whose last version was deleted, and nothing has replaced it. */
export interface DeletedFileInfo {
  path: string;
  /** The commit that deleted it. */
  deletedSeq: number;
  deletedTs: number;
  deletedBy: string;
  /** The version just before the delete: what a restore brings back. */
  last: FileVersionInfo;
}

/** The content of a version is gone: GC deleted its chunks. */
export class VersionUnavailableError extends SyncError {
  constructor(readonly version: FileVersionInfo) {
    super(
      `the content of ${version.path} as of commit ${version.seq} is no longer stored`,
    );
    this.name = "VersionUnavailableError";
  }
}

/** Times one refresh starts again from a checkpoint before giving up. */
const MAX_CHECKPOINT_LOADS = 3;

export interface VersionHistoryOptions {
  vaultId: string;
  keys: VaultSubkeys;
  /** Needs `listCheckpoints` to find the oldest checkpoint after a GC. */
  api: ApiClient & Pick<GcApiClient, "listCheckpoints">;
  /** Chunk downloads in flight at once. Default 3. */
  concurrency?: number;
}

/** One file from creation to deletion, following it through renames. */
interface Lineage {
  path: string;
  /** Oldest first. */
  versions: FileVersionInfo[];
  /** Set when the file was deleted, or replaced by a rename onto its path. */
  ended: { seq: number; ts: number; deviceId: string } | null;
}

export class VersionHistory {
  private readonly o: Required<VersionHistoryOptions>;
  private readonly mutex = new Mutex();
  /** The file at each path now. */
  private live = new Map<string, Lineage>();
  /** Files deleted or replaced, oldest first. */
  private ended: Lineage[] = [];
  /** The last seq replayed. */
  private seq = 0;
  /**
   * The seq history starts after: 0, or the oldest stored checkpoint's if GC
   * pruned commits.
   */
  private start = 0;

  constructor(options: VersionHistoryOptions) {
    this.o = { concurrency: 3, ...options };
  }

  /**
   * The seq history starts after. Above 0 when GC pruned the commits before
   * it: versions older than the oldest stored checkpoint are gone.
   */
  get startSeq(): number {
    return this.start;
  }

  /** Fetches the commits not seen yet. The other methods call it first. */
  refresh(): Promise<void> {
    return this.mutex.run(() => this.refreshLocked());
  }

  /**
   * Every known version of the file at `path`, newest first. It includes
   * the file's versions under earlier names, and versions of files deleted
   * at `path` before it.
   */
  async versions(path: string): Promise<FileVersionInfo[]> {
    await this.refresh();
    const lineages = this.ended.filter((l) => l.path === path);
    const current = this.live.get(path);
    if (current) lineages.push(current);
    return lineages
      .flatMap((l) => l.versions)
      .sort((a, b) => b.seq - a.seq || a.path.localeCompare(b.path));
  }

  /** The version the server holds for `path` now, if any. */
  async current(path: string): Promise<FileVersionInfo | null> {
    await this.refresh();
    return this.live.get(path)?.versions.at(-1) ?? null;
  }

  /**
   * Files deleted and not since recreated at the same path, the most recent
   * deletion first. One entry per path.
   */
  async deletedFiles(): Promise<DeletedFileInfo[]> {
    await this.refresh();
    const byPath = new Map<string, DeletedFileInfo>();
    for (const l of this.ended) {
      const last = l.versions.at(-1);
      if (!last || !l.ended || this.live.has(l.path)) continue;
      // `ended` is in seq order, so a later deletion replaces an earlier one.
      byPath.set(l.path, {
        path: l.path,
        deletedSeq: l.ended.seq,
        deletedTs: l.ended.ts,
        deletedBy: l.ended.deviceId,
        last,
      });
    }
    return [...byPath.values()].sort((a, b) => b.deletedSeq - a.deletedSeq);
  }

  /**
   * Downloads and decrypts a version, checking its size and SHA-256. Throws
   * `VersionUnavailableError` if GC deleted its chunks.
   */
  async content(version: FileVersionInfo): Promise<Uint8Array> {
    let data: Uint8Array;
    try {
      data = await downloadChunks(this.o, version);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        throw new VersionUnavailableError(version);
      }
      throw e;
    }
    if (data.length !== version.size || sha256Hex(data) !== version.sha256) {
      throw new IntegrityError(
        `version ${version.seq} of ${version.path} does not match ${version.sha256}`,
      );
    }
    return data;
  }

  // ---------------------------------------------------------------- replay

  private reset(): void {
    this.live = new Map();
    this.ended = [];
    this.seq = 0;
    this.start = 0;
  }

  private async refreshLocked(): Promise<void> {
    const { api, keys, vaultId } = this.o;
    let checkpointLoads = 0;
    let rebuilt = false;
    for (;;) {
      let page;
      try {
        page = await api.listCommits(vaultId, this.seq);
      } catch (e) {
        // GC pruned commits we have not seen (plan §4.4): start again from
        // the oldest checkpoint still stored. A GC running meanwhile can
        // prune past it, so try again a few times.
        if (
          !(e instanceof ApiError && e.status === 410) ||
          ++checkpointLoads > MAX_CHECKPOINT_LOADS
        ) {
          throw e;
        }
        if (!(await this.loadCheckpoint())) throw e;
        continue;
      }
      if (page.head < this.seq) {
        // The server's log is shorter than what we replayed: start over.
        // The engine is the one that reports a rollback.
        if (rebuilt) throw new ProtocolError("commit log changed while read");
        rebuilt = true;
        this.reset();
        continue;
      }
      for (const stored of page.commits) {
        if (stored.seq !== this.seq + 1) {
          throw new ProtocolError(
            `expected commit ${this.seq + 1}, got ${stored.seq}`,
          );
        }
        this.apply(stored.seq, decodeCommit(keys, vaultId, stored));
        this.seq = stored.seq;
      }
      if (page.commits.length === 0 || this.seq >= page.head) return;
    }
  }

  /**
   * Starts history at the oldest stored checkpoint. GC keeps every commit
   * after it, so replaying from there shows every version GC kept; a later
   * checkpoint would hide the ones before it. Returns false if there is no
   * checkpoint.
   */
  private async loadCheckpoint(): Promise<boolean> {
    const { api, vaultId } = this.o;
    for (let attempt = 1; ; attempt++) {
      const info = (await api.listCheckpoints(vaultId))[0];
      if (!info) return false;
      let envelope: Uint8Array;
      try {
        envelope = await api.getCheckpoint(vaultId, info.seq);
      } catch (e) {
        // GC deleted it after the listing: list again.
        const gone = e instanceof ApiError && e.status === 404;
        if (!gone || attempt >= MAX_CHECKPOINT_LOADS) throw e;
        continue;
      }
      this.startAt(info, envelope);
      return true;
    }
  }

  private startAt(info: CheckpointInfo, envelope: Uint8Array): void {
    const { keys, vaultId } = this.o;
    const checkpoint = decodeCheckpoint(keys, vaultId, info.seq, envelope);
    this.reset();
    for (const [path, f] of Object.entries(checkpoint.files)) {
      this.live.set(path, {
        path,
        versions: [
          {
            seq: checkpoint.seq,
            path,
            kind: "checkpoint",
            deviceId: null,
            ts: info.createdAt,
            size: f.size,
            sha256: f.sha256,
            chunks: [...f.chunks],
            mtime: f.mtime,
          },
        ],
        ended: null,
      });
    }
    this.seq = checkpoint.seq;
    this.start = checkpoint.seq;
  }

  private apply(seq: number, commit: Commit): void {
    const by = { seq, ts: commit.ts, deviceId: commit.deviceId };
    for (const change of commit.changes) {
      switch (change.op) {
        case "put": {
          let l = this.live.get(change.path);
          if (!l) {
            l = { path: change.path, versions: [], ended: null };
            this.live.set(change.path, l);
          }
          l.versions.push({
            seq,
            path: change.path,
            kind: "put",
            deviceId: commit.deviceId,
            ts: commit.ts,
            size: change.size,
            sha256: change.sha256,
            chunks: [...change.chunks],
            mtime: change.mtime,
          });
          break;
        }
        case "delete":
          this.end(change.path, by);
          break;
        case "rename": {
          // A rename onto an existing file replaces it, as the engine
          // applies it (a delete of `from` and a put at `to`).
          const l = this.live.get(change.from);
          this.end(change.to, by);
          // Without the file at `from` (history before a checkpoint, say)
          // the content is unknown; its next put starts a new history.
          if (!l) break;
          this.live.delete(change.from);
          const last = l.versions.at(-1)!;
          l.path = change.to;
          l.versions.push({
            ...last,
            seq,
            path: change.to,
            kind: "rename",
            renamedFrom: change.from,
            deviceId: commit.deviceId,
            ts: commit.ts,
          });
          this.live.set(change.to, l);
          break;
        }
      }
    }
  }

  private end(path: string, by: NonNullable<Lineage["ended"]>): void {
    const l = this.live.get(path);
    if (!l) return;
    this.live.delete(path);
    l.ended = by;
    this.ended.push(l);
  }
}

/**
 * What a restore needs from the sync side: telling the engine about a write,
 * pushing, what is still unpushed, and what the server holds for a path. A
 * `SyncEngine` fits; the plugin passes its session.
 */
export interface RestoreSink {
  notifyChange(path: string): Promise<void>;
  flush(): Promise<void>;
  readonly pendingPaths: readonly string[];
  /** The SHA-256 of the server's version of `path`, or `null` if it has none. */
  syncedSha256(path: string): string | null;
}

/** The file has local changes that could not be pushed before a restore. */
export class UnsyncedChangesError extends SyncError {
  constructor(readonly path: string) {
    super(
      `${path} has changes that are not synced yet, and restoring would lose them`,
    );
    this.name = "UnsyncedChangesError";
  }
}

/** Pushes of a file that keeps changing under a restore before it gives up. */
const MAX_RESTORE_ATTEMPTS = 3;

/**
 * Restores `version` by writing its content to `path` (by default, where the
 * version was) and pushing it through the normal push path, as a new version
 * on top of whatever the server holds. Returns the path written.
 *
 * A file already at `path` is pushed first, so its content stays in history.
 * The write then goes ahead only if the file still holds what was pushed; an
 * edit saved after the push is pushed in turn before the restore tries
 * again. If a push fails (offline, say), or the file is not synced at all,
 * nothing is written and this throws `UnsyncedChangesError`.
 */
export async function restoreVersion(
  deps: { history: VersionHistory; vault: VaultAdapter; sync: RestoreSink },
  version: FileVersionInfo,
  path: string = version.path,
): Promise<string> {
  const { history, vault, sync } = deps;
  const data = await history.content(version);
  for (let attempt = 1; attempt <= MAX_RESTORE_ATTEMPTS; attempt++) {
    let expected: string | null = null;
    if (await vault.stat(path)) {
      await sync.notifyChange(path);
      await sync.flush();
      if (sync.pendingPaths.includes(path)) {
        throw new UnsyncedChangesError(path);
      }
      expected = sync.syncedSha256(path);
      // A file the engine does not sync (an excluded path): not in history.
      if (expected === null) throw new UnsyncedChangesError(path);
    }
    if (await vault.writeIfUnchanged(path, expected, data)) {
      await sync.notifyChange(path);
      await sync.flush();
      return path;
    }
  }
  throw new UnsyncedChangesError(path);
}

/**
 * Restores a deleted file to its old path, or next to it as
 * `name (restored).ext` if another file took that path since. Returns the
 * path written.
 */
export async function restoreDeleted(
  deps: { history: VersionHistory; vault: VaultAdapter; sync: RestoreSink },
  deleted: DeletedFileInfo,
): Promise<string> {
  let path = deleted.path;
  for (let attempt = 1; await deps.vault.stat(path); attempt++) {
    path = restoredCopyPath(deleted.path, attempt);
  }
  return restoreVersion(deps, deleted.last, path);
}

/** `dir/name (restored).ext`; `attempt` > 1 adds a counter. */
export function restoredCopyPath(path: string, attempt = 1): string {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const base = path.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  const [stem, ext] =
    dot > 0 ? [base.slice(0, dot), base.slice(dot)] : [base, ""];
  const counter = attempt > 1 ? ` ${attempt}` : "";
  return `${dir}${stem} (restored${counter})${ext}`;
}
