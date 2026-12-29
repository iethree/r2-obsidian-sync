// VaultDO's logic (§4.1, §4.4, §5.1): the vault's commit log, its checkpoint
// records, pruning and the chunk registry. There is one VaultDO instance per
// vault, so it is the single writer that gives commits their seq. Chunk and
// checkpoint bytes live in R2; the routes handle those. Written against
// `SqlExecutor` and `Clock` so it runs under `bun test` with `bun:sqlite`.
//
// The chunk registry closes the race between GC and a device reusing a
// chunk. Each chunk ID has a row once a route has seen it:
//
// - `stored`: the object is in R2 and no GC is deleting it. Chunk PUTs record
//   this; so do `chunks/missing` and commits for chunks stored before the
//   registry existed, after an R2 head (`adoptChunks`).
// - `deleting`: a GC marked it and is deleting the object now. Only that GC
//   touches it: another one running at the same time leaves it alone.
// - `deleted`: a tombstone with the generation of the GC that deleted it. The
//   object may be gone.
//
// A commit is accepted only if every chunk it lists is `stored`, in the same
// transaction that appends it, so GC can never delete a chunk between the
// check and the append. GC skips chunks a commit after its `seq` lists
// (`ref_seq`), so it never deletes a chunk of a commit it did not see. A PUT
// that finds a tombstone may have written before the GC's delete, so it must
// write again and confirm with the tombstone's generation (`recordChunk`).
//
// Commits that do not list their chunks (from plugins older than the lists)
// cannot be protected this way. GC refuses to delete chunks while there is one
// after its `seq`, and once it has deleted chunks, such commits are refused.

import {
  type CheckpointInfo,
  type CleanupStatusResponse,
  LEFTOVER_CHUNK_MIN_AGE_MS,
  type ListCommitsQuery,
  type ListCommitsResponse,
  type PushCommitRequest,
  type StoredCommit,
} from "@privatesync/protocol";
import { migrate, type Clock, type SqlExecutor } from "./sql.ts";

/**
 * Most payload bytes one `listCommits` page holds (4 MiB). A page always holds
 * at least one commit, and commit requests are at most 1 MiB, so a page stays
 * well under the Durable Object RPC and Worker memory limits.
 */
export const MAX_COMMIT_PAGE_PAYLOAD_BYTES = 4 * 1024 * 1024;

export interface VaultState {
  /** Seq of the newest commit; 0 if there is none. */
  head: number;
  /** Commits and checkpoints below this seq were pruned by GC; 0 if none. */
  prunedBefore: number;
}

/**
 * `ok: false` with `head`: `baseSeq` was not the head; `head` is the current
 * head. With `missing`: some listed chunks are not `stored`. `missing` are
 * known to be gone or going; `unknown` have no registry row, so the caller
 * may check R2, adopt the ones that exist and try again. With `listRequired`:
 * the request has no chunk list, and GC has deleted chunks in this vault, so
 * nothing tells whether the commit uses one of them.
 */
export type PushCommitResult =
  | { ok: true; seq: number }
  | { ok: false; head: number }
  | { ok: false; listRequired: true }
  | { ok: false; missing: string[]; unknown: string[] };

/** The registry's view of some chunk IDs. Every ID is in exactly one list. */
export interface ChunkClasses {
  stored: string[];
  /** Being deleted, or deleted. */
  gone: string[];
  /** No row: the registry has never seen them. Ask R2. */
  unknown: string[];
}

/**
 * What a chunk PUT learns after writing to R2. `ok`: the chunk is `stored`.
 * `busy`: a GC is deleting it now; try later. `retry`: a GC deleted it, maybe
 * after this PUT's write, so write again and record with `generation`.
 */
export type RecordChunkResult =
  | { status: "ok" }
  | { status: "busy" }
  | { status: "retry"; generation: number };

/** What the registry knows about a chunk that is in R2. */
export interface ChunkUse {
  /** The newest commit that lists it; 0 if none does. */
  refSeq: number;
  /** Being deleted, or deleted: a commit that lists it is refused. */
  gone: boolean;
}

/**
 * What `beginChunkDelete` decided. `not_pruned`: the log was not pruned up to
 * exactly `seq`. If less, commits that use the chunks could still be read; if
 * more, another GC has gone further, and the commits between could not be
 * checked any more. `unlisted`: a commit after `seq` does not list its chunks,
 * so they cannot be protected.
 */
export type ChunkDeletePlan =
  | {
      ok: true;
      /** Marked `deleting`: delete these from R2, then `finishChunkDelete`. */
      delete: string[];
      /** Left alone; see `beginChunkDelete`. */
      kept: string[];
      /** Names this deletion to `finishChunkDelete`. */
      generation: number;
    }
  | { ok: false; reason: "not_pruned" | "unlisted" };

/**
 * A `deleting` row older than this is treated as a tombstone: its GC
 * request failed before `finishChunkDelete`, and its R2 delete is long over.
 */
export const STALE_DELETE_MS = 15 * 60 * 1000;

/**
 * Tombstones older than this are dropped when a cleanup finishes. No PUT
 * runs this long, and without the row an ID is checked in R2 again.
 */
export const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * `exists`: that seq already has a checkpoint. `pruned`: GC has pruned
 * checkpoints at that seq. `above_head`: the seq is above the head.
 */
export type RecordCheckpointResult =
  "recorded" | "exists" | "pruned" | "above_head";

export interface PruneResult {
  commits: number;
  checkpoints: number;
  /** More commits below the seq are left to delete. */
  more: boolean;
}

/**
 * What the Worker's routes need from a vault. `VaultDO` exposes it over RPC;
 * tests call a {@link VaultService} directly. Arguments have been validated
 * against the protocol schemas already.
 */
export interface VaultApi {
  state(): Promise<VaultState>;
  /**
   * Appends a commit by `deviceId` if `baseSeq` is the head, with seq
   * `head + 1`, and tells the vault's WebSockets the new head. If the
   * request lists `chunks`, every one must be `stored`; the commit then
   * becomes their `ref_seq`.
   */
  pushCommit(
    deviceId: string,
    request: PushCommitRequest,
  ): Promise<PushCommitResult>;
  /** `null` if GC pruned commits after `after`. */
  listCommits(query: ListCommitsQuery): Promise<ListCommitsResponse | null>;
  /**
   * Records a checkpoint whose bytes are in R2. An existing record is kept.
   */
  recordCheckpoint(seq: number, size: number): Promise<RecordCheckpointResult>;
  getCheckpoint(seq: number): Promise<CheckpointInfo | null>;
  /** Every checkpoint, oldest first. */
  listCheckpoints(): Promise<CheckpointInfo[]>;
  latestCheckpoint(): Promise<CheckpointInfo | null>;
  /**
   * Makes the commits and checkpoints with seq below `before` unreadable, and
   * deletes the checkpoint records and at most `limit` of the commits. Call it
   * again while there are `more`. `null`, and nothing deleted, if `before` is
   * not the seq of a checkpoint. Only `POST gc` calls this.
   */
  prune(before: number, limit: number): Promise<PruneResult | null>;
  /** When cleanup last ran, and what has happened since. */
  cleanupStatus(): Promise<CleanupStatusResponse>;
  /**
   * Records that a cleanup up to `seq` is over, or that some is `left`. False
   * if the log was not pruned up to exactly `seq`.
   */
  finishCleanup(seq: number, left: boolean): Promise<boolean>;
  /** Sorts chunk IDs by registry state. */
  classifyChunks(ids: string[]): Promise<ChunkClasses>;
  /**
   * Records chunks that an R2 head found, if they still have no row (a GC
   * that started since leaves one). Returns the IDs now `stored`.
   */
  adoptChunks(ids: string[]): Promise<string[]>;
  /**
   * Records a chunk a PUT has just written to R2. `generation` is the one a
   * previous `retry` gave, after writing again.
   */
  recordChunk(id: string, generation?: number): Promise<RecordChunkResult>;
  /** What the registry knows about each of `ids`, in the same order. */
  chunkUses(ids: string[]): Promise<ChunkUse[]>;
  /**
   * Starts deleting `ids`, which the checkpoint at `seq` does not use: marks
   * them `deleting`. It keeps `stored` chunks that a commit after `seq` lists,
   * or that no commit lists and are younger than `LEFTOVER_CHUNK_MIN_AGE_MS`,
   * and chunks another GC is deleting now.
   */
  beginChunkDelete(ids: string[], seq: number): Promise<ChunkDeletePlan>;
  /**
   * Turns the rows of `ids` that `generation` marked into tombstones, once R2
   * has deleted them.
   */
  finishChunkDelete(ids: string[], generation: number): Promise<void>;
}

const MIGRATIONS = [
  [
    `CREATE TABLE vault_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      head INTEGER NOT NULL,
      pruned_before INTEGER NOT NULL
    )`,
    "INSERT INTO vault_state (id, head, pruned_before) VALUES (1, 0, 0)",
    `CREATE TABLE commits (
      seq INTEGER PRIMARY KEY,
      device_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      payload TEXT NOT NULL
    )`,
    `CREATE TABLE checkpoints (
      seq INTEGER PRIMARY KEY,
      size INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    )`,
  ],
  [
    // The push's plaintext chunk list as JSON; NULL if it had none.
    "ALTER TABLE commits ADD COLUMN chunks TEXT",
    // Counts GC starts; tombstones carry the one that made them.
    "ALTER TABLE vault_state ADD COLUMN delete_generation INTEGER NOT NULL DEFAULT 0",
    `CREATE TABLE chunks (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL CHECK (state IN ('stored', 'deleting', 'deleted')),
      ref_seq INTEGER NOT NULL DEFAULT 0,
      generation INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    )`,
  ],
  [
    // The last cleanup that finished; when one last deleted or finished
    // something; and whether one started deleting and has not finished.
    "ALTER TABLE vault_state ADD COLUMN cleaned_seq INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE vault_state ADD COLUMN cleanup_at INTEGER NOT NULL DEFAULT 0",
    "ALTER TABLE vault_state ADD COLUMN cleanup_unfinished INTEGER NOT NULL DEFAULT 0",
  ],
];

type CommitRow = {
  seq: number;
  device_id: string;
  created_at: number;
  payload: string;
  chunks: string | null;
};
type ChunkState = "stored" | "deleting" | "deleted";
type ChunkRow = {
  id: string;
  state: ChunkState;
  ref_seq: number;
  generation: number;
  updated_at: number;
};
type CheckpointRow = { seq: number; size: number; created_at: number };

function toCheckpointInfo(row: CheckpointRow): CheckpointInfo {
  return { seq: row.seq, size: row.size, createdAt: row.created_at };
}

export class VaultService implements VaultApi {
  /**
   * @param onHead called with the new head after each accepted commit, once
   *   the commit is stored.
   */
  constructor(
    private readonly sql: SqlExecutor,
    private readonly clock: Clock,
    private readonly onHead: (head: number) => void = () => {},
  ) {
    migrate(sql, MIGRATIONS);
  }

  async state(): Promise<VaultState> {
    return this.readState();
  }

  async pushCommit(
    deviceId: string,
    { baseSeq, payload, chunks }: PushCommitRequest,
  ): Promise<PushCommitResult> {
    const listed = chunks === undefined ? null : JSON.stringify(chunks);
    const result = this.sql.transaction((): PushCommitResult => {
      const { head } = this.readState();
      if (baseSeq !== head) return { ok: false, head };
      if (chunks === undefined) {
        if (this.deleteGeneration() > 0) {
          return { ok: false, listRequired: true };
        }
      } else {
        const { gone, unknown } = this.classify(chunks);
        if (gone.length > 0 || unknown.length > 0) {
          return { ok: false, missing: gone, unknown };
        }
      }
      const seq = head + 1;
      this.sql.exec(
        "INSERT INTO commits (seq, device_id, created_at, payload, chunks) VALUES (?, ?, ?, ?, ?)",
        seq,
        deviceId,
        this.clock.now(),
        payload,
        listed,
      );
      if (listed !== null) {
        this.sql.exec(
          "UPDATE chunks SET ref_seq = ? WHERE id IN (SELECT value FROM json_each(?))",
          seq,
          listed,
        );
      }
      this.sql.exec("UPDATE vault_state SET head = ? WHERE id = 1", seq);
      return { ok: true, seq };
    });
    if (result.ok) this.onHead(result.seq);
    return result;
  }

  async listCommits({
    after,
    limit,
  }: ListCommitsQuery): Promise<ListCommitsResponse | null> {
    const { head, prunedBefore } = this.readState();
    if (after + 1 < prunedBefore) return null;
    // Size the page from payload lengths first, so a page of large commits is
    // never read into memory whole.
    const sizes = this.sql.exec<{ seq: number; size: number }>(
      "SELECT seq, length(payload) + coalesce(length(chunks), 0) AS size FROM commits WHERE seq > ? ORDER BY seq LIMIT ?",
      after,
      limit,
    );
    let last = after;
    let total = 0;
    for (const { seq, size } of sizes) {
      if (last > after && total + size > MAX_COMMIT_PAGE_PAYLOAD_BYTES) break;
      total += size;
      last = seq;
    }
    const commits = this.sql
      .exec<CommitRow>(
        "SELECT seq, device_id, created_at, payload, chunks FROM commits WHERE seq > ? AND seq <= ? ORDER BY seq",
        after,
        last,
      )
      .map((row): StoredCommit => {
        const commit: StoredCommit = {
          seq: row.seq,
          deviceId: row.device_id,
          createdAt: row.created_at,
          payload: row.payload,
        };
        if (row.chunks !== null) {
          commit.chunks = JSON.parse(row.chunks) as string[];
        }
        return commit;
      });
    return { commits, head };
  }

  async recordCheckpoint(
    seq: number,
    size: number,
  ): Promise<RecordCheckpointResult> {
    return this.sql.transaction((): RecordCheckpointResult => {
      const { head, prunedBefore } = this.readState();
      if (seq > head) return "above_head";
      if (seq < prunedBefore) return "pruned";
      const inserted = this.sql.exec(
        "INSERT INTO checkpoints (seq, size, created_at) VALUES (?, ?, ?) ON CONFLICT (seq) DO NOTHING RETURNING seq",
        seq,
        size,
        this.clock.now(),
      );
      return inserted.length > 0 ? "recorded" : "exists";
    });
  }

  async getCheckpoint(seq: number): Promise<CheckpointInfo | null> {
    const row = this.sql.exec<CheckpointRow>(
      "SELECT seq, size, created_at FROM checkpoints WHERE seq = ?",
      seq,
    )[0];
    return row ? toCheckpointInfo(row) : null;
  }

  async listCheckpoints(): Promise<CheckpointInfo[]> {
    return this.sql
      .exec<CheckpointRow>(
        "SELECT seq, size, created_at FROM checkpoints ORDER BY seq",
      )
      .map(toCheckpointInfo);
  }

  async latestCheckpoint(): Promise<CheckpointInfo | null> {
    const row = this.sql.exec<CheckpointRow>(
      "SELECT seq, size, created_at FROM checkpoints ORDER BY seq DESC LIMIT 1",
    )[0];
    return row ? toCheckpointInfo(row) : null;
  }

  async prune(before: number, limit: number): Promise<PruneResult | null> {
    return this.sql.transaction((): PruneResult | null => {
      const kept = this.sql.exec(
        "SELECT seq FROM checkpoints WHERE seq = ?",
        before,
      );
      if (kept.length === 0) return null;
      // First the mark, then the rows, a batch at a time: readers are sent to
      // the checkpoint from here on, whatever is left of the log below it.
      this.sql.exec(
        "UPDATE vault_state SET pruned_before = max(pruned_before, ?) WHERE id = 1",
        before,
      );
      const commits = this.sql.exec(
        "DELETE FROM commits WHERE seq IN (SELECT seq FROM commits WHERE seq < ? ORDER BY seq LIMIT ?) RETURNING seq",
        before,
        limit,
      ).length;
      const checkpoints = this.sql.exec(
        "DELETE FROM checkpoints WHERE seq < ? RETURNING seq",
        before,
      ).length;
      const left = this.sql.exec(
        "SELECT seq FROM commits WHERE seq < ? LIMIT 1",
        before,
      );
      this.noteCleanup();
      return { commits, checkpoints, more: left.length > 0 };
    });
  }

  async cleanupStatus(): Promise<CleanupStatusResponse> {
    const { head, prunedBefore } = this.readState();
    const row = this.sql.exec<{
      cleaned_seq: number;
      cleanup_at: number;
      cleanup_unfinished: number;
    }>(
      "SELECT cleaned_seq, cleanup_at, cleanup_unfinished FROM vault_state WHERE id = 1",
    )[0]!;
    const now = this.clock.now();
    const since =
      row.cleanup_at ||
      (this.sql.exec<{ created_at: number }>(
        "SELECT created_at FROM commits ORDER BY seq LIMIT 1",
      )[0]?.created_at ??
        now);
    return {
      head,
      prunedBefore,
      cleanedSeq: row.cleaned_seq,
      unfinished: row.cleanup_unfinished !== 0,
      ageMs: Math.max(0, now - since),
    };
  }

  async finishCleanup(seq: number, left: boolean): Promise<boolean> {
    return this.sql.transaction(() => {
      if (this.readState().prunedBefore !== seq) return false;
      const now = this.clock.now();
      if (!left) {
        this.sql.exec(
          "UPDATE vault_state SET cleaned_seq = max(cleaned_seq, ?) WHERE id = 1",
          seq,
        );
      }
      this.sql.exec(
        "UPDATE vault_state SET cleanup_at = ?, cleanup_unfinished = ? WHERE id = 1",
        now,
        left ? 1 : 0,
      );
      this.sql.exec(
        "DELETE FROM chunks WHERE state <> 'stored' AND updated_at < ?",
        now - TOMBSTONE_TTL_MS,
      );
      return true;
    });
  }

  async classifyChunks(ids: string[]): Promise<ChunkClasses> {
    return this.classify(ids);
  }

  async adoptChunks(ids: string[]): Promise<string[]> {
    if (ids.length === 0) return [];
    const list = JSON.stringify([...new Set(ids)]);
    return this.sql.transaction(() => {
      // `WHERE true` lets SQLite parse the upsert clause after a SELECT.
      this.sql.exec(
        "INSERT INTO chunks (id, state, updated_at) SELECT value, 'stored', ? FROM json_each(?) WHERE true ON CONFLICT (id) DO NOTHING",
        this.clock.now(),
        list,
      );
      return this.sql
        .exec<{ id: string }>(
          "SELECT id FROM chunks WHERE state = 'stored' AND id IN (SELECT value FROM json_each(?))",
          list,
        )
        .map((r) => r.id);
    });
  }

  async recordChunk(
    id: string,
    generation?: number,
  ): Promise<RecordChunkResult> {
    return this.sql.transaction((): RecordChunkResult => {
      const now = this.clock.now();
      const row = this.sql.exec<ChunkRow>(
        "SELECT id, state, ref_seq, generation, updated_at FROM chunks WHERE id = ?",
        id,
      )[0];
      if (row && this.isGone(row, now)) {
        if (row.state === "deleting") return { status: "busy" };
        // A tombstone. Only a write made after seeing it is sure to be
        // after the GC's delete.
        if (generation !== row.generation) {
          return { status: "retry", generation: row.generation };
        }
      }
      // A chunk that comes back after a GC is a new upload: no commit lists it
      // yet, so the next GC must take it for one that is still in progress.
      this.sql.exec(
        "INSERT INTO chunks (id, state, updated_at) VALUES (?, 'stored', ?) ON CONFLICT (id) DO UPDATE SET ref_seq = CASE state WHEN 'stored' THEN ref_seq ELSE 0 END, state = 'stored', updated_at = excluded.updated_at",
        id,
        now,
      );
      return { status: "ok" };
    });
  }

  async chunkUses(ids: string[]): Promise<ChunkUse[]> {
    const now = this.clock.now();
    const rows = this.rows(ids);
    return ids.map((id) => {
      const row = rows.get(id);
      return row
        ? { refSeq: row.ref_seq, gone: this.isGone(row, now) }
        : { refSeq: 0, gone: false };
    });
  }

  async beginChunkDelete(ids: string[], seq: number): Promise<ChunkDeletePlan> {
    return this.sql.transaction((): ChunkDeletePlan => {
      if (this.readState().prunedBefore !== seq) {
        return { ok: false, reason: "not_pruned" };
      }
      const unlisted = this.sql.exec(
        "SELECT seq FROM commits WHERE seq > ? AND chunks IS NULL LIMIT 1",
        seq,
      );
      if (unlisted.length > 0) return { ok: false, reason: "unlisted" };

      const now = this.clock.now();
      const rows = this.rows(ids);
      const kept: string[] = [];
      const doomed: string[] = [];
      for (const id of new Set(ids)) {
        const row = rows.get(id);
        (row && this.mustKeep(row, seq, now) ? kept : doomed).push(id);
      }
      const generation = this.deleteGeneration() + 1;
      if (doomed.length > 0) {
        this.sql.exec(
          "UPDATE vault_state SET delete_generation = ? WHERE id = 1",
          generation,
        );
        this.sql.exec(
          "INSERT INTO chunks (id, state, generation, updated_at) SELECT value, 'deleting', ?, ? FROM json_each(?) WHERE true ON CONFLICT (id) DO UPDATE SET state = 'deleting', generation = excluded.generation, updated_at = excluded.updated_at",
          generation,
          now,
          JSON.stringify(doomed),
        );
      }
      this.noteCleanup();
      return { ok: true, delete: doomed, kept, generation };
    });
  }

  /** Whether a GC up to `seq` must leave this chunk alone. */
  private mustKeep(row: ChunkRow, seq: number, now: number): boolean {
    // Another GC is deleting it, and its R2 delete may land at any moment. If
    // two did so at once, a PUT could take the first one's end for the last
    // delete, and lose the chunk to the second.
    if (this.isGone(row, now)) return row.state === "deleting";
    if (row.ref_seq > seq) return true;
    return (
      row.ref_seq === 0 && now - row.updated_at < LEFTOVER_CHUNK_MIN_AGE_MS
    );
  }

  async finishChunkDelete(ids: string[], generation: number): Promise<void> {
    if (ids.length === 0) return;
    this.sql.exec(
      "UPDATE chunks SET state = 'deleted', updated_at = ? WHERE state = 'deleting' AND generation = ? AND id IN (SELECT value FROM json_each(?))",
      this.clock.now(),
      generation,
      JSON.stringify(ids),
    );
  }

  /** A cleanup deleted something and is not finished. */
  private noteCleanup(): void {
    this.sql.exec(
      "UPDATE vault_state SET cleanup_at = ?, cleanup_unfinished = 1 WHERE id = 1",
      this.clock.now(),
    );
  }

  /** How many times GC has started deleting chunks. */
  private deleteGeneration(): number {
    return this.sql.exec<{ generation: number }>(
      "SELECT delete_generation AS generation FROM vault_state WHERE id = 1",
    )[0]!.generation;
  }

  private rows(ids: string[]): Map<string, ChunkRow> {
    if (ids.length === 0) return new Map();
    return new Map(
      this.sql
        .exec<ChunkRow>(
          "SELECT id, state, ref_seq, generation, updated_at FROM chunks WHERE id IN (SELECT value FROM json_each(?))",
          JSON.stringify(ids),
        )
        .map((r) => [r.id, r]),
    );
  }

  private classify(ids: string[]): ChunkClasses {
    const unique = [...new Set(ids)];
    const result: ChunkClasses = { stored: [], gone: [], unknown: [] };
    const now = this.clock.now();
    const rows = this.rows(unique);
    for (const id of unique) {
      const row = rows.get(id);
      if (!row) result.unknown.push(id);
      else if (this.isGone(row, now)) result.gone.push(id);
      else result.stored.push(id);
    }
    return result;
  }

  /**
   * True unless the row is `stored`. A `deleting` row past
   * {@link STALE_DELETE_MS} is reported as a tombstone, in place.
   */
  private isGone(row: ChunkRow, now: number): boolean {
    if (row.state === "deleting" && now - row.updated_at > STALE_DELETE_MS) {
      row.state = "deleted";
    }
    return row.state !== "stored";
  }

  private readState(): VaultState {
    const row = this.sql.exec<{ head: number; pruned_before: number }>(
      "SELECT head, pruned_before FROM vault_state WHERE id = 1",
    )[0]!;
    return { head: row.head, prunedBefore: row.pruned_before };
  }
}
