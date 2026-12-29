import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import {
  LEFTOVER_CHUNK_MIN_AGE_MS,
  ListCommitsResponse,
  MAX_COMMITS_PER_PAGE,
} from "@privatesync/protocol";
import { FakeClock, sqliteExecutor } from "./sqlite.test-helpers.ts";
import {
  MAX_COMMIT_PAGE_PAYLOAD_BYTES,
  STALE_DELETE_MS,
  TOMBSTONE_TTL_MS,
  VaultService,
} from "./vault.ts";

const DEVICE = "device-AAAAAAAA";
const OTHER = "device-BBBBBBBB";
const CHUNK_A = "a".repeat(52);
const CHUNK_B = "b".repeat(52);
const CHUNK_C = "c".repeat(52);

let db: Database;
let clock: FakeClock;
let heads: number[];
let vault: VaultService;

beforeEach(() => {
  db = new Database(":memory:");
  clock = new FakeClock();
  heads = [];
  vault = new VaultService(sqliteExecutor(db), clock, (h) => heads.push(h));
});

function payload(n: number) {
  return `cGF5bG9hZC${n}`;
}

async function pushN(n: number) {
  for (let i = 0; i < n; i++) {
    const { head } = await vault.state();
    const result = await vault.pushCommit(DEVICE, {
      baseSeq: head,
      payload: payload(head + 1),
    });
    expect(result.ok).toBe(true);
  }
}

function all(page: ListCommitsResponse | null) {
  return page!.commits.map((c) => c.seq);
}

describe("commit sequencing", () => {
  test("an empty vault has head 0", async () => {
    expect(await vault.state()).toEqual({ head: 0, prunedBefore: 0 });
    expect(await vault.listCommits({ after: 0, limit: 10 })).toEqual({
      commits: [],
      head: 0,
    });
  });

  test("commits get seq head+1 and store who sent them, and when", async () => {
    expect(
      await vault.pushCommit(DEVICE, { baseSeq: 0, payload: "AAAA" }),
    ).toEqual({ ok: true, seq: 1 });
    clock.advance(5);
    expect(
      await vault.pushCommit(OTHER, { baseSeq: 1, payload: "BBBB" }),
    ).toEqual({ ok: true, seq: 2 });
    expect(await vault.listCommits({ after: 0, limit: 10 })).toEqual({
      commits: [
        {
          seq: 1,
          deviceId: DEVICE,
          createdAt: clock.now() - 5,
          payload: "AAAA",
        },
        { seq: 2, deviceId: OTHER, createdAt: clock.now(), payload: "BBBB" },
      ],
      head: 2,
    });
  });

  test("a stale or future baseSeq is refused with the head", async () => {
    await pushN(2);
    for (const baseSeq of [0, 1, 3, 100]) {
      expect(
        await vault.pushCommit(OTHER, { baseSeq, payload: "AAAA" }),
      ).toEqual({ ok: false, head: 2 });
    }
    expect((await vault.state()).head).toBe(2);
    expect(all(await vault.listCommits({ after: 0, limit: 10 }))).toEqual([
      1, 2,
    ]);
  });

  test("of two pushes on the same head, exactly one wins", async () => {
    const results = await Promise.all([
      vault.pushCommit(DEVICE, { baseSeq: 0, payload: "AAAA" }),
      vault.pushCommit(OTHER, { baseSeq: 0, payload: "BBBB" }),
    ]);
    expect(results).toContainEqual({ ok: true, seq: 1 });
    expect(results).toContainEqual({ ok: false, head: 1 });
  });

  test("onHead hears each accepted commit, not refused ones", async () => {
    await pushN(2);
    await vault.pushCommit(OTHER, { baseSeq: 0, payload: "AAAA" });
    expect(heads).toEqual([1, 2]);
  });

  test("the log survives a restart", async () => {
    await pushN(3);
    const again = new VaultService(sqliteExecutor(db), clock);
    expect((await again.state()).head).toBe(3);
    expect(
      await again.pushCommit(DEVICE, { baseSeq: 3, payload: "AAAA" }),
    ).toEqual({ ok: true, seq: 4 });
  });
});

describe("listing commits", () => {
  test("after and limit page through the log", async () => {
    await pushN(5);
    expect(all(await vault.listCommits({ after: 1, limit: 2 }))).toEqual([
      2, 3,
    ]);
    expect(all(await vault.listCommits({ after: 3, limit: 10 }))).toEqual([
      4, 5,
    ]);
    expect(await vault.listCommits({ after: 5, limit: 10 })).toEqual({
      commits: [],
      head: 5,
    });
    expect(await vault.listCommits({ after: 9, limit: 10 })).toEqual({
      commits: [],
      head: 5,
    });
  });

  test("pages are cut short by payload size, never to zero commits", async () => {
    const big = "A".repeat(MAX_COMMIT_PAGE_PAYLOAD_BYTES / 2 + 1);
    for (let seq = 0; seq < 3; seq++) {
      await vault.pushCommit(DEVICE, { baseSeq: seq, payload: big });
    }
    const page = await vault.listCommits({
      after: 0,
      limit: MAX_COMMITS_PER_PAGE,
    });
    expect(all(page)).toEqual([1]);
    expect(page!.head).toBe(3);
    expect(all(await vault.listCommits({ after: 1, limit: 10 }))).toEqual([2]);
  });
});

describe("checkpoints", () => {
  test("are recorded once, at or below the head", async () => {
    await pushN(3);
    expect(await vault.latestCheckpoint()).toBeNull();
    expect(await vault.recordCheckpoint(4, 10)).toBe("above_head");
    expect(await vault.recordCheckpoint(2, 10)).toBe("recorded");
    clock.advance(1);
    expect(await vault.recordCheckpoint(2, 99)).toBe("exists");
    expect(await vault.recordCheckpoint(0, 5)).toBe("recorded");
    expect(await vault.recordCheckpoint(3, 7)).toBe("recorded");

    expect(await vault.getCheckpoint(2)).toEqual({
      seq: 2,
      size: 10,
      createdAt: clock.now() - 1,
    });
    expect(await vault.getCheckpoint(1)).toBeNull();
    expect((await vault.listCheckpoints()).map((c) => c.seq)).toEqual([
      0, 2, 3,
    ]);
    expect(await vault.latestCheckpoint()).toEqual({
      seq: 3,
      size: 7,
      createdAt: clock.now(),
    });
  });
});

describe("pruning", () => {
  test("needs a checkpoint at the given seq", async () => {
    await pushN(5);
    expect(await vault.prune(3, 10)).toBeNull();
    expect(all(await vault.listCommits({ after: 0, limit: 10 }))).toHaveLength(
      5,
    );
    expect((await vault.cleanupStatus()).unfinished).toBe(false);
  });

  test("drops commits and checkpoint records below the seq", async () => {
    await pushN(6);
    await vault.recordCheckpoint(2, 1);
    await vault.recordCheckpoint(4, 1);
    await vault.recordCheckpoint(6, 1);
    expect(await vault.prune(4, 10)).toEqual({
      commits: 3,
      checkpoints: 1,
      more: false,
    });
    expect(await vault.state()).toEqual({ head: 6, prunedBefore: 4 });
    expect((await vault.listCheckpoints()).map((c) => c.seq)).toEqual([4, 6]);

    // Replaying from the kept checkpoint still works...
    expect(all(await vault.listCommits({ after: 4, limit: 10 }))).toEqual([
      5, 6,
    ]);
    expect(all(await vault.listCommits({ after: 3, limit: 10 }))).toEqual([
      4, 5, 6,
    ]);
    // ...but a page that would skip pruned commits is refused.
    expect(await vault.listCommits({ after: 2, limit: 10 })).toBeNull();
    expect(await vault.listCommits({ after: 0, limit: 10 })).toBeNull();

    // Pruned seqs cannot get a checkpoint again.
    expect(await vault.recordCheckpoint(3, 1)).toBe("pruned");
  });

  test("goes in batches, and nothing below the seq is readable after the first", async () => {
    await pushN(6);
    await vault.recordCheckpoint(6, 1);
    expect(await vault.prune(6, 2)).toMatchObject({ commits: 2, more: true });
    // Commits 3 to 5 still have rows, but the log starts at 6 for readers.
    for (const after of [0, 2, 4]) {
      expect(await vault.listCommits({ after, limit: 10 })).toBeNull();
    }
    expect(all(await vault.listCommits({ after: 5, limit: 10 }))).toEqual([6]);
    expect(await vault.prune(6, 2)).toMatchObject({ commits: 2, more: true });
    expect(await vault.prune(6, 2)).toMatchObject({ commits: 1, more: false });
    expect(await vault.prune(6, 2)).toMatchObject({ commits: 0, more: false });
  });

  test("never moves the prune point back or the head down", async () => {
    await pushN(4);
    await vault.recordCheckpoint(2, 1);
    await vault.recordCheckpoint(4, 1);
    await vault.prune(4, 10);
    expect(await vault.prune(2, 10)).toBeNull(); // its record is gone
    expect(await vault.prune(4, 10)).toEqual({
      commits: 0,
      checkpoints: 0,
      more: false,
    });
    expect(await vault.state()).toEqual({ head: 4, prunedBefore: 4 });
    expect(
      await vault.pushCommit(DEVICE, { baseSeq: 4, payload: "AAAA" }),
    ).toEqual({ ok: true, seq: 5 });
  });
});

describe("cleanup status", () => {
  test("starts from the oldest commit, then from the last cleanup", async () => {
    expect(await vault.cleanupStatus()).toEqual({
      head: 0,
      prunedBefore: 0,
      cleanedSeq: 0,
      unfinished: false,
      ageMs: 0,
    });
    await pushN(1);
    clock.advance(500);
    await pushN(1);
    clock.advance(500);
    expect((await vault.cleanupStatus()).ageMs).toBe(1000);

    await vault.recordCheckpoint(2, 1);
    await vault.prune(2, 10);
    clock.advance(70);
    expect(await vault.cleanupStatus()).toEqual({
      head: 2,
      prunedBefore: 2,
      cleanedSeq: 0,
      unfinished: true,
      ageMs: 70,
    });
    // Some was left: nothing is finished yet, but the clock starts again.
    expect(await vault.finishCleanup(2, true)).toBe(true);
    expect(await vault.cleanupStatus()).toMatchObject({
      cleanedSeq: 0,
      unfinished: true,
      ageMs: 0,
    });
    expect(await vault.finishCleanup(2, false)).toBe(true);
    clock.advance(5);
    expect(await vault.cleanupStatus()).toMatchObject({
      cleanedSeq: 2,
      unfinished: false,
      ageMs: 5,
    });
  });

  test("a cleanup another one has overtaken finishes nothing", async () => {
    await pushN(4);
    await vault.recordCheckpoint(2, 1);
    expect(await vault.finishCleanup(2, false)).toBe(false);
    await vault.prune(2, 10);
    await vault.recordCheckpoint(4, 1);
    await vault.prune(4, 10);
    expect(await vault.finishCleanup(2, false)).toBe(false);
    expect(await vault.cleanupStatus()).toMatchObject({
      cleanedSeq: 0,
      unfinished: true,
    });
  });
});

describe("chunk registry", () => {
  /** Pushes a commit on the head that lists `chunks`. */
  async function pushListing(chunks: string[]) {
    const { head } = await vault.state();
    return vault.pushCommit(DEVICE, {
      baseSeq: head,
      payload: payload(head + 1),
      chunks,
    });
  }

  /**
   * Makes the log start at its head, as a cleanup does before it deletes
   * chunks, and returns that seq.
   */
  async function pruneToHead() {
    let { head } = await vault.state();
    if (head === 0) {
      await pushListing([]);
      head = 1;
    }
    await vault.recordCheckpoint(head, 1);
    expect(await vault.prune(head, 100)).not.toBeNull();
    return head;
  }

  async function begin(ids: string[], seq: number) {
    const plan = await vault.beginChunkDelete(ids, seq);
    if (!plan.ok) throw new Error(plan.reason);
    return plan;
  }

  /** A whole GC of `ids`: prune, mark, (delete from R2), finish. */
  async function gcChunks(ids: string[]) {
    const plan = await begin(ids, await pruneToHead());
    await vault.finishChunkDelete(plan.delete, plan.generation);
    return plan;
  }

  /** Makes every chunk so far too old to be part of a push in progress. */
  function age() {
    clock.advance(LEFTOVER_CHUNK_MIN_AGE_MS);
  }

  test("a commit is accepted only if every listed chunk is stored", async () => {
    expect(await pushListing([CHUNK_A, CHUNK_B])).toEqual({
      ok: false,
      missing: [],
      unknown: [CHUNK_A, CHUNK_B],
    });
    expect(await vault.recordChunk(CHUNK_A)).toEqual({ status: "ok" });
    expect(await vault.adoptChunks([CHUNK_B])).toEqual([CHUNK_B]);
    expect(await pushListing([CHUNK_A, CHUNK_B, CHUNK_A])).toEqual({
      ok: true,
      seq: 1,
    });
    expect(heads).toEqual([1]);
    // The list is stored with the commit and listed with it.
    const page = await vault.listCommits({ after: 0, limit: 10 });
    expect(page!.commits[0]!.chunks).toEqual([CHUNK_A, CHUNK_B, CHUNK_A]);
  });

  test("a stale baseSeq is reported before missing chunks", async () => {
    await pushN(1);
    expect(
      await vault.pushCommit(DEVICE, {
        baseSeq: 0,
        payload: "AAAA",
        chunks: [CHUNK_A],
      }),
    ).toEqual({ ok: false, head: 1 });
  });

  test("commits without a list are not checked and list nothing", async () => {
    await pushN(1);
    expect(await pushListing([])).toEqual({ ok: true, seq: 2 });
    const page = await vault.listCommits({ after: 0, limit: 10 });
    expect(page!.commits.map((c) => c.chunks)).toEqual([undefined, []]);
  });

  test("once GC has deleted chunks, commits must list theirs", async () => {
    await pushN(1);
    await vault.recordChunk(CHUNK_A);
    age();
    await gcChunks([CHUNK_A]);
    expect(
      await vault.pushCommit(DEVICE, { baseSeq: 1, payload: "AAAA" }),
    ).toEqual({ ok: false, listRequired: true });
    // A stale baseSeq still comes first.
    expect(
      await vault.pushCommit(DEVICE, { baseSeq: 0, payload: "AAAA" }),
    ).toEqual({ ok: false, head: 1 });
    expect(await pushListing([])).toEqual({ ok: true, seq: 2 });
  });

  test("GC deletes nothing before the log is pruned to its seq", async () => {
    await vault.recordChunk(CHUNK_A);
    await pushListing([CHUNK_A]);
    await pushListing([]);
    await vault.recordCheckpoint(2, 1);
    const refused = { ok: false as const, reason: "not_pruned" as const };
    expect(await vault.beginChunkDelete([CHUNK_A], 2)).toEqual(refused);
    await vault.prune(2, 10);
    expect(await vault.beginChunkDelete([CHUNK_A], 1)).toEqual(refused);
    expect(await vault.beginChunkDelete([CHUNK_A], 3)).toEqual(refused);
    expect((await vault.classifyChunks([CHUNK_A])).stored).toEqual([CHUNK_A]);
    expect((await begin([CHUNK_A], 2)).delete).toEqual([CHUNK_A]);
  });

  test("GC deletes nothing while a later commit does not list its chunks", async () => {
    await vault.recordChunk(CHUNK_A);
    age();
    const seq = await pruneToHead();
    await pushN(1); // from an old plugin; it may use A
    expect(await vault.beginChunkDelete([CHUNK_A], seq)).toEqual({
      ok: false,
      reason: "unlisted",
    });
    expect((await gcChunks([CHUNK_A])).delete).toEqual([CHUNK_A]);
  });

  test("GC marks chunks before deleting: commits fail and PUTs wait", async () => {
    await vault.recordChunk(CHUNK_A);
    await vault.recordChunk(CHUNK_B);
    age();
    const plan = await begin([CHUNK_A, CHUNK_C, CHUNK_A], await pruneToHead());
    expect(plan).toEqual({
      ok: true,
      delete: [CHUNK_A, CHUNK_C],
      kept: [],
      generation: 1,
    });
    expect(await vault.classifyChunks([CHUNK_A, CHUNK_B, CHUNK_C])).toEqual({
      stored: [CHUNK_B],
      gone: [CHUNK_A, CHUNK_C],
      unknown: [],
    });
    expect(await pushListing([CHUNK_A, CHUNK_B])).toEqual({
      ok: false,
      missing: [CHUNK_A],
      unknown: [],
    });
    expect(await vault.recordChunk(CHUNK_A)).toEqual({ status: "busy" });
    // An R2 head that raced the mark does not bring the chunk back.
    expect(await vault.adoptChunks([CHUNK_A, CHUNK_C])).toEqual([]);
    expect((await vault.state()).head).toBe(1);
  });

  test("after a GC a PUT must write again before the chunk counts", async () => {
    await vault.recordChunk(CHUNK_A);
    age();
    await gcChunks([CHUNK_A]);
    expect(await vault.adoptChunks([CHUNK_A])).toEqual([]);
    const first = await vault.recordChunk(CHUNK_A);
    expect(first).toEqual({ status: "retry", generation: 1 });
    expect((await vault.classifyChunks([CHUNK_A])).gone).toEqual([CHUNK_A]);
    // A second GC since: the old generation no longer confirms.
    await gcChunks([CHUNK_A]);
    expect(await vault.recordChunk(CHUNK_A, 1)).toEqual({
      status: "retry",
      generation: 2,
    });
    expect(await vault.recordChunk(CHUNK_A, 2)).toEqual({ status: "ok" });
    expect(await pushListing([CHUNK_A])).toEqual({ ok: true, seq: 2 });
  });

  test("GC keeps chunks that a commit after its seq lists", async () => {
    for (const id of [CHUNK_A, CHUNK_B]) await vault.recordChunk(id);
    await pushListing([CHUNK_A]); // seq 1
    const seq = await pruneToHead();
    await pushListing([CHUNK_B]); // seq 2
    // The GC read the log up to seq 1, so it did not see that 2 uses B.
    expect(await begin([CHUNK_A, CHUNK_B], seq)).toMatchObject({
      delete: [CHUNK_A],
      kept: [CHUNK_B],
    });
    expect((await vault.classifyChunks([CHUNK_B])).stored).toEqual([CHUNK_B]);
    // A GC that saw seq 2 may delete B.
    expect((await gcChunks([CHUNK_B])).delete).toEqual([CHUNK_B]);
  });

  test("GC keeps chunks no commit lists until they are old", async () => {
    await vault.recordChunk(CHUNK_A);
    clock.advance(LEFTOVER_CHUNK_MIN_AGE_MS - 1);
    expect((await gcChunks([CHUNK_A])).kept).toEqual([CHUNK_A]);
    clock.advance(1);
    expect((await gcChunks([CHUNK_A])).delete).toEqual([CHUNK_A]);
  });

  test("a chunk uploaded again after a GC counts as a new upload", async () => {
    await vault.recordChunk(CHUNK_A);
    await pushListing([CHUNK_A]);
    await gcChunks([CHUNK_A]);
    expect(await vault.recordChunk(CHUNK_A, 1)).toEqual({ status: "ok" });
    // Its old commit is no reason to delete it while its push is going on.
    expect(await vault.chunkUses([CHUNK_A])).toEqual([
      { refSeq: 0, gone: false },
    ]);
    expect((await gcChunks([CHUNK_A])).kept).toEqual([CHUNK_A]);
    expect(await pushListing([CHUNK_A])).toMatchObject({ ok: true });
  });

  test("GC leaves chunks another GC is deleting to it", async () => {
    await vault.recordChunk(CHUNK_A);
    age();
    const seq = await pruneToHead();
    const first = await begin([CHUNK_A], seq);
    const second = await begin([CHUNK_A], seq);
    expect(second).toMatchObject({ delete: [], kept: [CHUNK_A] });
    // Nor does another one's end count for it: its R2 delete may be to come.
    await vault.finishChunkDelete([CHUNK_A], first.generation + 1);
    expect(await vault.recordChunk(CHUNK_A)).toEqual({ status: "busy" });
    await vault.finishChunkDelete([CHUNK_A], first.generation);
    expect(await vault.recordChunk(CHUNK_A)).toMatchObject({ status: "retry" });
  });

  test("a GC that never finished stops blocking after a while", async () => {
    await vault.recordChunk(CHUNK_A);
    age();
    const seq = await pruneToHead();
    await begin([CHUNK_A], seq);
    expect(await vault.recordChunk(CHUNK_A)).toEqual({ status: "busy" });
    clock.advance(STALE_DELETE_MS + 1);
    // The next GC takes it over...
    expect((await begin([CHUNK_A], seq)).delete).toEqual([CHUNK_A]);
    clock.advance(STALE_DELETE_MS + 1);
    // ...and a PUT can bring it back.
    expect(await vault.recordChunk(CHUNK_A)).toEqual({
      status: "retry",
      generation: 2,
    });
    expect(await vault.recordChunk(CHUNK_A, 2)).toEqual({ status: "ok" });
  });

  test("chunkUses says who uses a chunk and whether it is going", async () => {
    for (const id of [CHUNK_A, CHUNK_B]) await vault.recordChunk(id);
    await pushListing([CHUNK_A]);
    age();
    await gcChunks([CHUNK_B]);
    expect(await vault.chunkUses([CHUNK_C, CHUNK_B, CHUNK_A])).toEqual([
      { refSeq: 0, gone: false },
      { refSeq: 0, gone: true },
      { refSeq: 1, gone: false },
    ]);
  });

  test("tombstones are dropped when a cleanup finishes a day later", async () => {
    await gcChunks([CHUNK_A]);
    clock.advance(TOMBSTONE_TTL_MS + 1);
    await gcChunks([CHUNK_B]);
    expect((await vault.classifyChunks([CHUNK_A])).gone).toEqual([CHUNK_A]);
    await vault.finishCleanup((await vault.state()).head, false);
    expect(await vault.classifyChunks([CHUNK_A, CHUNK_B])).toEqual({
      stored: [],
      gone: [CHUNK_B],
      unknown: [CHUNK_A],
    });
  });

  test("a vault from before the registry upgrades in place", async () => {
    const old = new Database(":memory:");
    old.run(
      `CREATE TABLE schema_version (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL)`,
    );
    old.run("INSERT INTO schema_version VALUES (1, 1)");
    old.run(
      `CREATE TABLE vault_state (id INTEGER PRIMARY KEY CHECK (id = 1), head INTEGER NOT NULL, pruned_before INTEGER NOT NULL)`,
    );
    old.run("INSERT INTO vault_state VALUES (1, 1, 0)");
    old.run(
      `CREATE TABLE commits (seq INTEGER PRIMARY KEY, device_id TEXT NOT NULL, created_at INTEGER NOT NULL, payload TEXT NOT NULL)`,
    );
    old.run(`INSERT INTO commits VALUES (1, '${DEVICE}', 5, 'AAAA')`);
    old.run(
      `CREATE TABLE checkpoints (seq INTEGER PRIMARY KEY, size INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
    );

    const upgraded = new VaultService(sqliteExecutor(old), clock);
    expect(await upgraded.listCommits({ after: 0, limit: 10 })).toEqual({
      commits: [{ seq: 1, deviceId: DEVICE, createdAt: 5, payload: "AAAA" }],
      head: 1,
    });
    await upgraded.recordChunk(CHUNK_A);
    expect(
      await upgraded.pushCommit(DEVICE, {
        baseSeq: 1,
        payload: "BBBB",
        chunks: [CHUNK_A],
      }),
    ).toEqual({ ok: true, seq: 2 });
    expect(await upgraded.cleanupStatus()).toMatchObject({
      head: 2,
      cleanedSeq: 0,
      unfinished: false,
      ageMs: clock.now() - 5,
    });
  });

  test("the registry survives a restart", async () => {
    const restartDb = new Database(":memory:");
    const first = new VaultService(sqliteExecutor(restartDb), clock);
    await first.recordChunk(CHUNK_A);
    const second = new VaultService(sqliteExecutor(restartDb), clock);
    expect((await second.classifyChunks([CHUNK_A])).stored).toEqual([CHUNK_A]);
  });
});
