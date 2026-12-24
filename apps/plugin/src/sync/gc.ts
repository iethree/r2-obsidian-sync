// Retention and client-driven garbage collection (plan §4.4). The server
// cannot read commits, so the client decides what to delete:
//
// 1. Read the log: the oldest stored checkpoint (if GC pruned before) and
//    every commit after it. Every chunk they use is a candidate.
// 2. The retention policy picks `pruneBefore`. The server only prunes a
//    prefix of the log, and only up to a stored checkpoint, so a policy
//    keeps every version from a cutoff on, plus the vault as it was at the
//    cutoff (the checkpoint there).
// 3. The chunks still in use are those of that checkpoint and of every put
//    after it. The other candidates are deleted.
//
// `planGc` only reads, so its result is the dry run. `runGc` re-reads the log
// right before deleting, keeps any chunk a newer commit uses, uploads the
// cutoff checkpoint if it is missing, then calls `POST /gc` (prune first,
// then chunks, at most MAX_IDS_PER_REQUEST at a time).
//
// Each `POST /gc` carries the head the re-read reached. The server keeps any
// listed chunk that a later commit lists, and refuses (409 `missing_chunks`)
// commits that list a chunk once GC has started on it, so a device pushing
// while GC runs re-uploads the chunk instead of committing a reference to a
// deleted one. Other devices need not be idle.
//
// Limit: a chunk uploaded by a push that never committed is not in the log,
// so GC cannot find it.

import type { VaultSubkeys } from "@privatesync/crypto";
import {
  type Checkpoint,
  type GcResponse,
  MAX_IDS_PER_REQUEST,
} from "@privatesync/protocol";
import { ApiError, type GcApiClient, isCommitsPruned } from "./api.ts";
import { encodeCheckpoint } from "./codec.ts";
import { ProtocolError } from "./errors.ts";
import {
  applyToSnapshot,
  fetchCheckpoint,
  type LogEntry,
  readCommits,
  type SnapshotFiles,
  snapshotCheckpoint,
  snapshotChunks,
} from "./snapshot.ts";
import { chunked } from "./util.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Which versions to keep. `all`: every version, forever (the default; GC
 * then deletes nothing). `days`: every version from the last `days` days,
 * plus each file as it was at the cutoff; older versions are dropped.
 */
export type RetentionPolicy = { mode: "all" } | { mode: "days"; days: number };

export interface GcOptions {
  api: GcApiClient;
  keys: Pick<VaultSubkeys, "meta">;
  vaultId: string;
}

/** What GC would do: the dry run. */
export interface GcPlan {
  policy: RetentionPolicy;
  /** The head when the log was read. */
  head: number;
  /** The seq versions are kept from (with the vault as it was there). */
  pruneBefore: number | null;
  /** When the policy's cutoff falls, for `days`. */
  cutoff: number | null;
  /** The checkpoint to upload at `pruneBefore`, if none is stored there. */
  checkpoint: Checkpoint | null;
  /** Commits below `pruneBefore` that will be deleted. */
  commitsToPrune: number;
  /** Stored checkpoints below `pruneBefore` that will be deleted. */
  checkpointsToPrune: number;
  chunksToDelete: string[];
  /** Chunks the retained versions use. */
  chunksKept: number;
}

/** Total of all `POST /gc` responses. */
export type GcResult = GcResponse;

/**
 * Reads the log and works out what `policy` allows deleting. Deletes nothing.
 */
export async function planGc(
  o: GcOptions,
  policy: RetentionPolicy,
  now: number,
): Promise<GcPlan> {
  const { api, vaultId } = o;
  const checkpoints = await api.listCheckpoints(vaultId);

  // The log as stored: everything from seq 0 if nothing was pruned yet,
  // else from the oldest checkpoint (GC always prunes up to one).
  let baseSeq = 0;
  let base: SnapshotFiles = new Map();
  let entries: LogEntry[];
  let head: number;
  try {
    ({ entries, head } = await readAll(o, 0));
  } catch (e) {
    const oldest = checkpoints[0];
    if (!isCommitsPruned(e) || !oldest) throw e;
    baseSeq = oldest.seq;
    base = await fetchCheckpoint(o, baseSeq);
    ({ entries, head } = await readAll(o, baseSeq));
  }

  const candidates = snapshotChunks(base);
  for (const e of entries) addPutChunks(candidates, e);

  let pruneBefore: number | null = null;
  let cutoff: number | null = null;
  if (policy.mode === "days") {
    cutoff = now - policy.days * DAY_MS;
    // Keep from the first commit inside the window; the one before it is
    // the vault as it was at the cutoff.
    const first = entries.find((e) => e.createdAt >= cutoff!);
    const p = (first?.seq ?? head + 1) - 1;
    if (p > baseSeq) pruneBefore = p;
  }

  if (pruneBefore === null) {
    return {
      policy,
      head,
      pruneBefore,
      cutoff,
      checkpoint: null,
      commitsToPrune: 0,
      checkpointsToPrune: 0,
      chunksToDelete: [],
      chunksKept: candidates.size,
    };
  }

  const files = new Map(base);
  const kept = new Set<string>();
  for (const e of entries) {
    if (e.seq <= pruneBefore) {
      applyToSnapshot(files, e.commit);
    } else {
      addPutChunks(kept, e);
    }
  }
  for (const id of snapshotChunks(files)) kept.add(id);

  const stored = checkpoints.some((c) => c.seq === pruneBefore);
  return {
    policy,
    head,
    pruneBefore,
    cutoff,
    checkpoint: stored ? null : snapshotCheckpoint(pruneBefore, files),
    commitsToPrune: pruneBefore - Math.max(baseSeq, 1),
    checkpointsToPrune: checkpoints.filter((c) => c.seq < pruneBefore).length,
    chunksToDelete: [...candidates].filter((id) => !kept.has(id)),
    chunksKept: kept.size,
  };
}

/** Carries out a plan from {@link planGc}. Needs the admin secret. */
export async function runGc(
  o: GcOptions,
  plan: GcPlan,
  adminSecret: string,
): Promise<GcResult> {
  const { api, keys, vaultId } = o;
  const total: GcResult = {
    deleted: 0,
    kept: 0,
    prunedCommits: 0,
    prunedCheckpoints: 0,
  };
  if (plan.pruneBefore === null && plan.chunksToDelete.length === 0) {
    return total;
  }

  // Commits that landed since the plan may use chunks it would delete. The
  // server protects chunks of commits after `head` as well, so this matters
  // only against servers from before it did.
  const newer = new Set<string>();
  const log = readCommits(o, plan.head);
  let head = plan.head;
  for (;;) {
    const next = await log.next();
    if (next.done) {
      head = next.value;
      break;
    }
    addPutChunks(newer, next.value);
  }
  const chunks = plan.chunksToDelete.filter((id) => !newer.has(id));

  if (plan.checkpoint) {
    try {
      await api.putCheckpoint(
        vaultId,
        plan.checkpoint.seq,
        encodeCheckpoint(keys, vaultId, plan.checkpoint),
      );
    } catch (e) {
      // Another device wrote that checkpoint meanwhile: same content.
      if (!(e instanceof ApiError && e.status === 409)) throw e;
    }
  }

  // Prune first: if a later request fails, the leftover chunks only cost
  // storage, whereas deleting chunks of commits still in the log would
  // break devices replaying them.
  const batches = chunked(chunks, MAX_IDS_PER_REQUEST);
  if (plan.pruneBefore !== null) {
    add(
      total,
      await api.gc(
        vaultId,
        { chunks: batches.shift() ?? [], pruneBefore: plan.pruneBefore, head },
        adminSecret,
      ),
    );
  }
  for (const batch of batches) {
    add(total, await api.gc(vaultId, { chunks: batch, head }, adminSecret));
  }
  return total;
}

/** The policy as the user would say it. */
export function describePolicy(policy: RetentionPolicy): string {
  return policy.mode === "all"
    ? "keep every version"
    : `keep every version from the last ${policy.days} day${policy.days === 1 ? "" : "s"}`;
}

async function readAll(
  o: GcOptions,
  after: number,
): Promise<{ entries: LogEntry[]; head: number }> {
  const entries: LogEntry[] = [];
  const log = readCommits(o, after);
  for (;;) {
    const next = await log.next();
    if (next.done) {
      const last = entries.at(-1)?.seq ?? after;
      if (last !== next.value) {
        throw new ProtocolError(
          `the log ends at ${last}, head is ${next.value}`,
        );
      }
      return { entries, head: next.value };
    }
    entries.push(next.value);
  }
}

function addPutChunks(into: Set<string>, entry: LogEntry): void {
  for (const c of entry.commit.changes) {
    if (c.op === "put") for (const id of c.chunks) into.add(id);
  }
}

function add(total: GcResult, r: GcResponse): void {
  total.deleted += r.deleted;
  total.kept += r.kept;
  total.prunedCommits += r.prunedCommits;
  total.prunedCheckpoints += r.prunedCheckpoints;
}
