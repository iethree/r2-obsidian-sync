import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import {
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
    expect(await vault.prune(3)).toBeNull();
    expect(all(await vault.listCommits({ after: 0, limit: 10 }))).toHaveLength(
      5,
    );
  });

  test("drops commits and checkpoint records below the seq", async () => {
    await pushN(6);
    await vault.recordCheckpoint(2, 1);
    await vault.recordCheckpoint(4, 1);
    await vault.recordCheckpoint(6, 1);
    expect(await vault.prune(4)).toEqual({ commits: 3, checkpoints: 1 });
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

  test("never moves the prune point back or the head down", async () => {
    await pushN(4);
    await vault.recordCheckpoint(2, 1);
    await vault.recordCheckpoint(4, 1);
    await vault.prune(4);
    expect(await vault.prune(2)).toBeNull(); // its record is gone
    expect(await vault.prune(4)).toEqual({ commits: 0, checkpoints: 0 });
    expect(await vault.state()).toEqual({ head: 4, prunedBefore: 4 });
    expect(
      await vault.pushCommit(DEVICE, { baseSeq: 4, payload: "AAAA" }),
    ).toEqual({ ok: true, seq: 5 });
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

  /** A whole GC of `ids`: mark, (delete from R2), finish. */
  async function gcChunks(ids: string[], head?: number) {
    const plan = await vault.beginChunkDelete(ids, head);
    await vault.finishChunkDelete(plan.delete);
    return plan;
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

  test("GC marks chunks before deleting: commits fail and PUTs wait", async () => {
    await vault.recordChunk(CHUNK_A);
    await vault.recordChunk(CHUNK_B);
    const plan = await vault.beginChunkDelete([CHUNK_A, CHUNK_C, CHUNK_A]);
    expect(plan).toEqual({
      delete: [CHUNK_A, CHUNK_C],
      kept: [],
      stored: [CHUNK_A],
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
    expect((await vault.state()).head).toBe(0);
  });

  test("after a GC a PUT must write again before the chunk counts", async () => {
    await vault.recordChunk(CHUNK_A);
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
    expect(await pushListing([CHUNK_A])).toEqual({ ok: true, seq: 1 });
  });

  test("GC keeps chunks that a commit after its head lists", async () => {
    for (const id of [CHUNK_A, CHUNK_B, CHUNK_C]) await vault.recordChunk(id);
    await pushListing([CHUNK_A]); // seq 1
    await pushListing([CHUNK_B]); // seq 2
    // The GC read the log up to seq 1, so it did not see that 2 uses B.
    expect(await gcChunks([CHUNK_A, CHUNK_B, CHUNK_C], 1)).toEqual({
      delete: [CHUNK_A, CHUNK_C],
      kept: [CHUNK_B],
      stored: [CHUNK_A, CHUNK_C],
    });
    expect((await vault.classifyChunks([CHUNK_B])).stored).toEqual([CHUNK_B]);
    // A GC that saw seq 2 may delete B. Without a head nothing is kept.
    expect((await gcChunks([CHUNK_B], 2)).delete).toEqual([CHUNK_B]);
    await vault.recordChunk(CHUNK_C, 1);
    await pushListing([CHUNK_C]);
    expect((await gcChunks([CHUNK_C])).delete).toEqual([CHUNK_C]);
  });

  test("a GC that never finished stops blocking after a while", async () => {
    await vault.recordChunk(CHUNK_A);
    await vault.beginChunkDelete([CHUNK_A]);
    expect(await vault.recordChunk(CHUNK_A)).toEqual({ status: "busy" });
    clock.advance(STALE_DELETE_MS + 1);
    expect(await vault.recordChunk(CHUNK_A)).toEqual({
      status: "retry",
      generation: 1,
    });
    expect(await vault.recordChunk(CHUNK_A, 1)).toEqual({ status: "ok" });
  });

  test("tombstones are dropped a day after their GC", async () => {
    await gcChunks([CHUNK_A]);
    clock.advance(TOMBSTONE_TTL_MS + 1);
    await gcChunks([CHUNK_B]);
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
    expect((await upgraded.beginChunkDelete([CHUNK_A])).delete).toEqual([
      CHUNK_A,
    ]);
  });

  test("the registry survives a restart", async () => {
    const restartDb = new Database(":memory:");
    const first = new VaultService(sqliteExecutor(restartDb), clock);
    await first.recordChunk(CHUNK_A);
    const second = new VaultService(sqliteExecutor(restartDb), clock);
    expect((await second.classifyChunks([CHUNK_A])).stored).toEqual([CHUNK_A]);
  });
});
