import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { ListCommitsResponse, MAX_COMMITS_PER_PAGE } from "@r2os/protocol";
import { FakeClock, sqliteExecutor } from "./sqlite.test-helpers.ts";
import { MAX_COMMIT_PAGE_PAYLOAD_BYTES, VaultService } from "./vault.ts";

const DEVICE = "device-AAAAAAAA";
const OTHER = "device-BBBBBBBB";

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
