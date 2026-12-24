// VaultDO's logic (§4.1, §4.4, §5.1): the vault's commit log, its checkpoint
// records and pruning. There is one VaultDO instance per vault, so it is the
// single writer that gives commits their seq. Chunk and checkpoint bytes live
// in R2; the routes handle those. Written against `SqlExecutor` and `Clock` so
// it runs under `bun test` with `bun:sqlite`.

import type {
  CheckpointInfo,
  ListCommitsQuery,
  ListCommitsResponse,
  PushCommitRequest,
  StoredCommit,
} from "@r2os/protocol";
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

/** `ok: false` means `baseSeq` was not the head; `head` is the current head. */
export type PushCommitResult =
  { ok: true; seq: number } | { ok: false; head: number };

/**
 * `exists`: that seq already has a checkpoint. `pruned`: GC has pruned
 * checkpoints at that seq. `above_head`: the seq is above the head.
 */
export type RecordCheckpointResult =
  "recorded" | "exists" | "pruned" | "above_head";

export interface PruneResult {
  commits: number;
  checkpoints: number;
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
   * `head + 1`, and tells the vault's WebSockets the new head.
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
   * Deletes the commits and checkpoint records with seq below `before`.
   * `null`, and nothing deleted, if `before` is not the seq of a checkpoint.
   * Only `POST gc` calls this.
   */
  prune(before: number): Promise<PruneResult | null>;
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
];

type CommitRow = {
  seq: number;
  device_id: string;
  created_at: number;
  payload: string;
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
    { baseSeq, payload }: PushCommitRequest,
  ): Promise<PushCommitResult> {
    const result = this.sql.transaction((): PushCommitResult => {
      const { head } = this.readState();
      if (baseSeq !== head) return { ok: false, head };
      const seq = head + 1;
      this.sql.exec(
        "INSERT INTO commits (seq, device_id, created_at, payload) VALUES (?, ?, ?, ?)",
        seq,
        deviceId,
        this.clock.now(),
        payload,
      );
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
      "SELECT seq, length(payload) AS size FROM commits WHERE seq > ? ORDER BY seq LIMIT ?",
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
        "SELECT seq, device_id, created_at, payload FROM commits WHERE seq > ? AND seq <= ? ORDER BY seq",
        after,
        last,
      )
      .map((row): StoredCommit => ({
        seq: row.seq,
        deviceId: row.device_id,
        createdAt: row.created_at,
        payload: row.payload,
      }));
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

  async prune(before: number): Promise<PruneResult | null> {
    return this.sql.transaction((): PruneResult | null => {
      const kept = this.sql.exec(
        "SELECT seq FROM checkpoints WHERE seq = ?",
        before,
      );
      if (kept.length === 0) return null;
      const commits = this.sql.exec(
        "DELETE FROM commits WHERE seq < ? RETURNING seq",
        before,
      ).length;
      const checkpoints = this.sql.exec(
        "DELETE FROM checkpoints WHERE seq < ? RETURNING seq",
        before,
      ).length;
      this.sql.exec(
        "UPDATE vault_state SET pruned_before = max(pruned_before, ?) WHERE id = 1",
        before,
      );
      return { commits, checkpoints };
    });
  }

  private readState(): VaultState {
    const row = this.sql.exec<{ head: number; pruned_before: number }>(
      "SELECT head, pruned_before FROM vault_state WHERE id = 1",
    )[0]!;
    return { head: row.head, prunedBefore: row.pruned_before };
  }
}
