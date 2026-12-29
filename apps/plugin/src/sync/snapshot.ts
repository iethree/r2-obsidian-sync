// Reading the server's log as data (plan §4.1, §4.4): decrypted commits in
// seq order, and the vault's files folded from a checkpoint plus the commits
// after it. Nothing here touches the vault or downloads chunks, so checkpoint
// writing and GC see every path on the server, including the ones this
// device excludes.

import type { VaultSubkeys } from "@privatesync/crypto";
import {
  type Checkpoint,
  type CheckpointFile,
  type Commit,
  FORMAT_VERSION,
} from "@privatesync/protocol";
import type { ApiClient } from "./api.ts";
import { decodeCheckpoint, decodeCommit } from "./codec.ts";
import { ProtocolError } from "./errors.ts";

/** The vault's files at one seq: path → current version. */
export type SnapshotFiles = Map<string, CheckpointFile>;

/** A commit from the log, decrypted, with what the server recorded. */
export interface LogEntry {
  seq: number;
  /** Server time the commit was accepted. */
  createdAt: number;
  deviceId: string;
  commit: Commit;
}

interface LogSource {
  api: ApiClient;
  keys: Pick<VaultSubkeys, "meta">;
  vaultId: string;
}

/**
 * Yields the commits after `after`, up to `upTo` if given, checking the seqs
 * are contiguous. Throws the API's 410 `commits_pruned` if GC pruned some of
 * them. Calls `onHead` with each page's head before its commits, and returns
 * the head of the last page.
 */
export async function* readCommits(
  src: LogSource,
  after: number,
  upTo = Number.POSITIVE_INFINITY,
  onHead?: (head: number) => void,
): AsyncGenerator<LogEntry, number> {
  let last = after;
  for (;;) {
    const page = await src.api.listCommits(src.vaultId, last);
    onHead?.(page.head);
    if (Number.isFinite(upTo) && page.head < upTo) {
      throw new ProtocolError(`head ${page.head} is below seq ${upTo}`);
    }
    for (const stored of page.commits) {
      if (stored.seq > upTo) return page.head;
      if (stored.seq !== last + 1) {
        throw new ProtocolError(
          `expected commit ${last + 1}, got ${stored.seq}`,
        );
      }
      yield {
        seq: stored.seq,
        createdAt: stored.createdAt,
        deviceId: stored.deviceId,
        commit: decodeCommit(src.keys, src.vaultId, stored),
      };
      last = stored.seq;
    }
    if (page.commits.length === 0 || last >= Math.min(page.head, upTo)) {
      return page.head;
    }
  }
}

/** Applies one commit's changes to `files`, in place. */
export function applyToSnapshot(files: SnapshotFiles, commit: Commit): void {
  for (const change of commit.changes) {
    switch (change.op) {
      case "put":
        files.set(change.path, {
          chunks: [...change.chunks],
          size: change.size,
          sha256: change.sha256,
          mtime: change.mtime,
        });
        break;
      case "delete":
        files.delete(change.path);
        break;
      case "rename": {
        // A rename of a path the log never put is a no-op, as in the engine.
        const moved = files.get(change.from);
        if (!moved) break;
        files.delete(change.from);
        files.set(change.to, moved);
        break;
      }
    }
  }
}

/** Downloads and decrypts the checkpoint stored at `seq`. */
export async function fetchCheckpoint(
  src: LogSource,
  seq: number,
): Promise<SnapshotFiles> {
  const envelope = await src.api.getCheckpoint(src.vaultId, seq);
  const checkpoint = decodeCheckpoint(src.keys, src.vaultId, seq, envelope);
  return new Map(Object.entries(checkpoint.files));
}

/**
 * The checkpoint for `seq`: the files of the checkpoint at `baseSeq` (none if
 * 0) with the commits up to `seq` applied.
 */
export async function buildCheckpoint(
  src: LogSource,
  baseSeq: number,
  seq: number,
): Promise<Checkpoint> {
  const files = baseSeq > 0 ? await fetchCheckpoint(src, baseSeq) : new Map();
  let last = baseSeq;
  for await (const entry of readCommits(src, baseSeq, seq)) {
    applyToSnapshot(files, entry.commit);
    last = entry.seq;
  }
  if (last !== seq) {
    throw new ProtocolError(`the log ends at ${last}, before seq ${seq}`);
  }
  return snapshotCheckpoint(seq, files);
}

export function snapshotCheckpoint(
  seq: number,
  files: SnapshotFiles,
): Checkpoint {
  return { v: FORMAT_VERSION, seq, files: Object.fromEntries(files) };
}

/** Every chunk ID the files use. */
export function snapshotChunks(files: SnapshotFiles): Set<string> {
  const ids = new Set<string>();
  for (const f of files.values()) for (const id of f.chunks) ids.add(id);
  return ids;
}
