// Checkpoints, recovery from a pruned log, and GC (plan §4.1, §4.4), against
// the fake server.

import { beforeEach, describe, expect, test } from "bun:test";
import {
  deriveVaultSubkeys,
  generateVaultKey,
  type VaultSubkeys,
} from "@privatesync/crypto";
import type { Commit } from "@privatesync/protocol";
import { ApiError } from "./api.ts";
import { CheckpointWriter } from "./checkpoints.ts";
import { decodeCheckpoint, decodeCommit, sha256Hex } from "./codec.ts";
import { planGc, runGc, type GcOptions } from "./gc.ts";
import { applyToSnapshot, buildCheckpoint } from "./snapshot.ts";
import { TestDevice, type TestDeviceOptions } from "./testing/device.ts";
import { FakeServer } from "./testing/fake-server.ts";
import { ManualClock } from "./testing/manual-clock.ts";

const vaultId = "vault_0123456789";
const DAY = 24 * 60 * 60 * 1000;
let keys: VaultSubkeys;
let clock: ManualClock;
let server: FakeServer;

beforeEach(() => {
  keys = deriveVaultSubkeys(generateVaultKey());
  clock = new ManualClock();
  server = new FakeServer(clock);
});

function device(
  deviceId: string,
  options: Partial<TestDeviceOptions> = {},
): Promise<TestDevice> {
  return TestDevice.create({
    server,
    vaultId,
    deviceId,
    keys,
    clock,
    ...options,
  });
}

function gcOptions(deviceId = "device-A0000"): GcOptions {
  return { api: server.client(deviceId), keys, vaultId };
}

const sha = (text: string) => sha256Hex(new TextEncoder().encode(text));

/** Every chunk the stored commits and checkpoints still reference. */
function referencedChunks(): Set<string> {
  const ids = new Set<string>();
  for (const stored of server.commits(vaultId)) {
    for (const c of decodeCommit(keys, vaultId, stored).changes) {
      if (c.op === "put") for (const id of c.chunks) ids.add(id);
    }
  }
  for (const info of server.listCheckpoints(vaultId)) {
    const cp = decodeCheckpoint(
      keys,
      vaultId,
      info.seq,
      server.getCheckpoint(vaultId, info.seq),
    );
    for (const f of Object.values(cp.files)) {
      for (const id of f.chunks) ids.add(id);
    }
  }
  return ids;
}

function commit(changes: Commit["changes"]): Commit {
  return {
    v: 1,
    id: "AAAAAAAAAAAAAAAAAAAAAA",
    deviceId: "device-A0000",
    baseSeq: 0,
    ts: 0,
    changes,
  };
}

describe("snapshots", () => {
  test("puts, deletes and renames fold into the file map", () => {
    const files = new Map();
    const v = (n: number) => ({
      chunks: [],
      size: 0,
      sha256: sha(String(n)),
      mtime: n,
    });
    applyToSnapshot(
      files,
      commit([
        { op: "put", path: "a.md", ...v(1), prevSha256: null },
        { op: "put", path: "b.md", ...v(2), prevSha256: null },
      ]),
    );
    applyToSnapshot(
      files,
      commit([
        { op: "rename", from: "a.md", to: "c.md", prevSha256: sha("1") },
        { op: "delete", path: "b.md", prevSha256: sha("2") },
        { op: "rename", from: "gone.md", to: "x.md", prevSha256: sha("9") },
      ]),
    );
    expect([...files.keys()]).toEqual(["c.md"]);
    expect(files.get("c.md").sha256).toBe(sha("1"));
  });
});

describe("checkpoint writing", () => {
  test("the engine writes one at each multiple of the interval", async () => {
    const a = await device("device-A0000", { checkpointInterval: 3 });
    for (let i = 0; i < 7; i++) {
      await a.write(`n${i}.md`, `note ${i}`);
      await a.sync();
    }
    expect(server.listCheckpoints(vaultId).map((c) => c.seq)).toEqual([3, 6]);
    expect(a.events.filter((e) => e.type === "checkpoint")).toEqual([
      { type: "checkpoint", seq: 3 },
      { type: "checkpoint", seq: 6 },
    ]);
    const cp = decodeCheckpoint(
      keys,
      vaultId,
      6,
      server.getCheckpoint(vaultId, 6),
    );
    expect(Object.keys(cp.files).sort()).toEqual([
      "n0.md",
      "n1.md",
      "n2.md",
      "n3.md",
      "n4.md",
      "n5.md",
    ]);
    expect(cp.files["n5.md"]!.sha256).toBe(sha("note 5"));
  });

  test("is off with an interval of 0, and costs no request below it", async () => {
    const off = await device("device-A0000", { checkpointInterval: 0 });
    for (let i = 0; i < 3; i++) {
      await off.write(`n${i}.md`, `note ${i}`);
      await off.sync();
    }
    expect(server.listCheckpoints(vaultId)).toEqual([]);

    let asked = 0;
    const api = server.client("device-B0000");
    const counting = {
      ...api,
      latestCheckpoint: async (v: string) => {
        asked++;
        return api.latestCheckpoint(v);
      },
    };
    const writer = new CheckpointWriter({
      api: counting,
      keys,
      vaultId,
      interval: 10,
    });
    expect(await writer.maybeWrite(3)).toBeNull();
    expect(asked).toBe(0);
  });

  test("includes paths the writing device excludes", async () => {
    const a = await device("device-A0000", {
      checkpointInterval: 2,
      isExcluded: (p) => p.startsWith("private/"),
    });
    const b = await device("device-B0000", { checkpointInterval: 0 });
    await b.write("private/secret.md", "from b");
    await b.sync();
    await a.write("shared.md", "from a");
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "shared.md": "from a" });
    const cp = decodeCheckpoint(
      keys,
      vaultId,
      2,
      server.getCheckpoint(vaultId, 2),
    );
    expect(Object.keys(cp.files).sort()).toEqual([
      "private/secret.md",
      "shared.md",
    ]);
  });

  test("two devices crossing the same multiple write it once, without errors", async () => {
    const a = await device("device-A0000", { checkpointInterval: 2 });
    const b = await device("device-B0000", { checkpointInterval: 2 });
    await a.write("a.md", "a");
    await a.sync();
    await b.write("b.md", "b");
    // b pushes seq 2 and writes the checkpoint; a pulls seq 2 and finds it.
    await b.sync();
    await a.sync();
    expect(server.listCheckpoints(vaultId).map((c) => c.seq)).toEqual([2]);
    expect(
      [...a.events, ...b.events].filter((e) => e.type === "error"),
    ).toEqual([]);

    // A writer that does not know about it races and loses with 409.
    const late = new CheckpointWriter({
      api: {
        ...server.client("device-C0000"),
        latestCheckpoint: async () => null,
      },
      keys,
      vaultId,
      interval: 2,
    });
    expect(await late.maybeWrite(2)).toBeNull();
  });

  test("buildCheckpoint starts from a stored checkpoint", async () => {
    const a = await device("device-A0000", { checkpointInterval: 2 });
    await a.write("x.md", "1");
    await a.sync();
    await a.write("y.md", "2");
    await a.sync();
    await a.vault.rename("x.md", "z.md");
    await a.sync();
    const cp = await buildCheckpoint(
      { api: server.client("c"), keys, vaultId },
      2,
      3,
    );
    expect(Object.keys(cp.files).sort()).toEqual(["y.md", "z.md"]);
    expect(cp.seq).toBe(3);
  });

  test("a fresh device starts from a checkpoint the engine wrote", async () => {
    const a = await device("device-A0000", { checkpointInterval: 4 });
    for (let i = 0; i < 5; i++) {
      await a.write(`n${i % 3}.md`, `note ${i}`);
      await a.sync();
    }
    const c = await device("device-C0000");
    const listed = server.stats.listCommits;
    await c.sync({ scan: true });
    expect(c.vault.snapshot()).toEqual(a.vault.snapshot());
    expect(server.stats.listCommits - listed).toBe(1);
    expect(c.engine.lastSeq).toBe(5);
  });
});

describe("a device behind a GC", () => {
  test("reloads the latest checkpoint on 410 and keeps its unpushed changes", async () => {
    const a = await device("device-A0000", { checkpointInterval: 0 });
    const b = await device("device-B0000", { checkpointInterval: 0 });
    await a.write("edited.md", "v1");
    await a.write("deleted.md", "doomed");
    await a.write("renamed.md", "moves");
    await a.write("conflict.md", "one\ntwo\nthree\n");
    await a.write("untouched.md", "same");
    await a.sync();
    await b.sync();
    expect(b.engine.lastSeq).toBe(1);

    // a moves on; b does not pull.
    await a.write("edited.md", "v2");
    await a.sync();
    await a.vault.delete("deleted.md");
    await a.vault.rename("renamed.md", "moved.md");
    await a.write("conflict.md", "ONE\ntwo\nthree\n");
    await a.write("new.md", "new on a");
    await a.sync();
    await a.write("edited.md", "v3");
    await a.sync();

    // b edits offline: an edit a also made, and a new file.
    await b.write("conflict.md", "one\ntwo\nTHREE\n");
    await b.write("offline.md", "made on b");
    await b.settle();

    // Checkpoint at the head and prune everything before it.
    const plan = await planGc(
      gcOptions(),
      { mode: "days", days: 1 },
      clock.now() + 2 * DAY,
    );
    expect(plan.pruneBefore).toBe(4);
    await runGc(gcOptions(), plan, server.adminSecret);
    expect(() => server.listCommits(vaultId, 1)).toThrow(ApiError);

    await b.sync();
    expect(b.events).toContainEqual({ type: "reloaded", seq: 4, fromSeq: 1 });
    // GC deleted the version both edits started from, so there is no base
    // to merge with: b keeps its edit and gets a's as a conflict copy.
    const conflicts = b.conflicts();
    expect(conflicts).toHaveLength(1);
    const copyPath = (conflicts[0] as { copyPath: string }).copyPath;
    expect(copyPath).toStartWith("conflict (conflict remote ");
    const expected = {
      "conflict.md": "one\ntwo\nTHREE\n",
      [copyPath]: "ONE\ntwo\nthree\n",
      "edited.md": "v3",
      "moved.md": "moves",
      "new.md": "new on a",
      "offline.md": "made on b",
      "untouched.md": "same",
    };
    expect(b.vault.snapshot()).toEqual(expected);
    await a.sync();
    expect(a.vault.snapshot()).toEqual(expected);
    expect(b.engine.record("conflict.md")?.syncedSha256).toBe(
      sha("one\ntwo\nTHREE\n"),
    );
  });

  test("a local edit of a file deleted behind the checkpoint is kept", async () => {
    const a = await device("device-A0000", { checkpointInterval: 0 });
    const b = await device("device-B0000", { checkpointInterval: 0 });
    await a.write("f.md", "v1");
    await a.sync();
    await b.sync();
    await a.vault.delete("f.md");
    await a.sync();
    await a.write("g.md", "g");
    await a.sync();
    await b.write("f.md", "edited on b");
    await b.settle();

    const plan = await planGc(
      gcOptions(),
      { mode: "days", days: 1 },
      clock.now() + 2 * DAY,
    );
    await runGc(gcOptions(), plan, server.adminSecret);
    await b.sync();
    expect(b.conflicts()).toContainEqual({
      type: "conflict",
      kind: "delete-vs-modify",
      path: "f.md",
      deviceId: "remote",
      kept: "local",
    });
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "f.md": "edited on b", "g.md": "g" });
  });

  test("fails clearly when the log is pruned past every checkpoint", async () => {
    const a = await device("device-A0000", { checkpointInterval: 0 });
    await a.write("f.md", "v1");
    await a.sync();
    const b = await device("device-B0000", {
      api: {
        ...server.client("device-B0000"),
        listCommits: async () => {
          throw new ApiError(410, "commits_pruned", "pruned");
        },
      },
    });
    await expect(b.engine.sync()).rejects.toThrow(/no later checkpoint/);
  });
});

describe("GC", () => {
  /** Five days of edits to the same files, one commit a day. */
  async function history() {
    const a = await device("device-A0000", { checkpointInterval: 0 });
    const days = ["mon", "tue", "wed", "thu", "fri"];
    for (const [i, day] of days.entries()) {
      await a.write("daily.md", `daily ${day}`);
      if (i === 0) await a.write("stable.md", "never changes");
      if (i === 1) await a.write("shared.md", "same bytes");
      if (i === 3) await a.write("copy.md", "same bytes");
      if (i === 2) await a.vault.rename("stable.md", "moved.md");
      await a.sync();
      await clock.advance(DAY);
    }
    return a;
  }

  test("keeping every version deletes nothing", async () => {
    await history();
    const plan = await planGc(gcOptions(), { mode: "all" }, clock.now());
    expect(plan.pruneBefore).toBeNull();
    expect(plan.chunksToDelete).toEqual([]);
    const before = server.chunkCount(vaultId);
    expect(await runGc(gcOptions(), plan, server.adminSecret)).toEqual({
      deleted: 0,
      kept: 0,
      prunedCommits: 0,
      prunedCheckpoints: 0,
    });
    expect(server.chunkCount(vaultId)).toBe(before);
    expect(server.gcRequests).toEqual([]);
  });

  test("a dry run deletes nothing; the run deletes only unreferenced chunks", async () => {
    const a = await history();
    const before = server.chunkCount(vaultId);
    // Keep the last two days: commits 4 and 5, and the vault after commit 3.
    const plan = await planGc(
      gcOptions(),
      { mode: "days", days: 2.5 },
      clock.now(),
    );
    expect(plan.pruneBefore).toBe(3);
    expect(plan.commitsToPrune).toBe(2);
    expect(plan.checkpoint?.seq).toBe(3);
    // Only "daily mon" and "daily tue" are dropped; "same bytes" is shared
    // with a kept version, and the renamed file keeps its chunk.
    expect(plan.chunksToDelete.length).toBe(2);
    expect(server.chunkCount(vaultId)).toBe(before);
    expect(server.gcRequests).toEqual([]);

    const result = await runGc(gcOptions(), plan, server.adminSecret);
    expect(result).toEqual({
      deleted: 2,
      kept: 0,
      prunedCommits: 2,
      prunedCheckpoints: 0,
    });
    expect(server.chunkCount(vaultId)).toBe(before - 2);
    for (const id of referencedChunks()) {
      expect(server.hasChunk(vaultId, id)).toBe(true);
    }

    // A fresh device still syncs, and so does the one that wrote it all.
    const c = await device("device-C0000");
    await c.sync({ scan: true });
    expect(c.vault.snapshot()).toEqual(a.vault.snapshot());
    await c.write("daily.md", "daily sat");
    await c.sync();
    await a.sync();
    expect(a.vault.text("daily.md")).toBe("daily sat");
  });

  test("never deletes a chunk a retained version uses", async () => {
    const a = await device("device-A0000", { checkpointInterval: 0 });
    // Old: a.md "x" then "y". Recent: b.md "x" again (dedup: same chunk).
    await a.write("a.md", "x");
    await a.sync();
    await a.write("a.md", "y");
    await a.sync();
    await clock.advance(10 * DAY);
    await a.write("b.md", "x");
    await a.sync();
    const plan = await planGc(
      gcOptions(),
      { mode: "days", days: 5 },
      clock.now(),
    );
    expect(plan.pruneBefore).toBe(2);
    expect(plan.chunksToDelete).toEqual([]);
    await runGc(gcOptions(), plan, server.adminSecret);
    for (const id of referencedChunks()) {
      expect(server.hasChunk(vaultId, id)).toBe(true);
    }
  });

  test("keeps a chunk a commit made after the plan uses", async () => {
    const a = await device("device-A0000", { checkpointInterval: 0 });
    await a.write("a.md", "old");
    await a.sync();
    await a.write("a.md", "new");
    await a.sync();
    await clock.advance(10 * DAY);
    const plan = await planGc(
      gcOptions(),
      { mode: "days", days: 5 },
      clock.now(),
    );
    expect(plan.chunksToDelete.length).toBe(1);
    // Before GC runs, another file with the old bytes is committed. Its push
    // skips the upload, since the server still has that chunk.
    await a.write("b.md", "old");
    await a.sync();
    const result = await runGc(gcOptions(), plan, server.adminSecret);
    expect(result.deleted).toBe(0);
    for (const id of referencedChunks()) {
      expect(server.hasChunk(vaultId, id)).toBe(true);
    }
  });

  test("the server keeps a chunk that a commit after the re-read uses", async () => {
    const a = await device("device-A0000", { checkpointInterval: 0 });
    await a.write("a.md", "old");
    await a.sync();
    await a.write("a.md", "new");
    await a.sync();
    await clock.advance(10 * DAY);
    const plan = await planGc(
      gcOptions(),
      { mode: "days", days: 5 },
      clock.now(),
    );
    expect(plan.chunksToDelete.length).toBe(1);
    // The commit lands after runGc re-read the log, just before `POST /gc`.
    const api = server.client("device-A0000");
    const options: GcOptions = {
      ...gcOptions(),
      api: {
        ...api,
        gc: async (v, req, secret) => {
          await a.write("b.md", "old");
          await a.sync();
          return api.gc(v, req, secret);
        },
      },
    };
    const result = await runGc(options, plan, server.adminSecret);
    expect(result).toMatchObject({ deleted: 0, kept: 1 });
    expect(server.gcRequests.map((r) => r.head)).toEqual([plan.head]);
    for (const id of referencedChunks()) {
      expect(server.hasChunk(vaultId, id)).toBe(true);
    }
  });

  test("a second GC reads the log from the checkpoint it pruned to", async () => {
    const a = await history();
    const options = gcOptions();
    await runGc(
      options,
      await planGc(options, { mode: "days", days: 2.5 }, clock.now()),
      server.adminSecret,
    );
    await clock.advance(DAY);
    const plan = await planGc(
      options,
      { mode: "days", days: 2.5 },
      clock.now(),
    );
    expect(plan.pruneBefore).toBe(4);
    expect(plan.commitsToPrune).toBe(1);
    expect(plan.checkpointsToPrune).toBe(1);
    expect(plan.chunksToDelete.length).toBe(1); // "daily wed"
    expect(await runGc(options, plan, server.adminSecret)).toEqual({
      deleted: 1,
      kept: 0,
      prunedCommits: 1,
      prunedCheckpoints: 1,
    });
    for (const id of referencedChunks()) {
      expect(server.hasChunk(vaultId, id)).toBe(true);
    }
    const c = await device("device-C0000");
    await c.sync();
    expect(c.vault.snapshot()).toEqual(a.vault.snapshot());
  });

  test("an idle vault keeps its current files", async () => {
    const a = await history();
    await clock.advance(30 * DAY);
    const plan = await planGc(
      gcOptions(),
      { mode: "days", days: 7 },
      clock.now(),
    );
    expect(plan.pruneBefore).toBe(5);
    await runGc(gcOptions(), plan, server.adminSecret);
    const c = await device("device-C0000");
    await c.sync();
    expect(c.vault.snapshot()).toEqual(a.vault.snapshot());
  });

  test("sends at most 1000 chunk IDs per request, pruning with the first", async () => {
    const a = await device("device-A0000", { checkpointInterval: 0 });
    const vault = a.vault;
    for (let i = 0; i < 1001; i++)
      await vault.writeText(`f${i}.md`, `old ${i}`);
    await a.sync();
    for (let i = 0; i < 1001; i++) await vault.delete(`f${i}.md`);
    await a.sync();
    await clock.advance(10 * DAY);
    const plan = await planGc(
      gcOptions(),
      { mode: "days", days: 1 },
      clock.now(),
    );
    expect(plan.chunksToDelete.length).toBe(1001);
    const result = await runGc(gcOptions(), plan, server.adminSecret);
    expect(result.deleted).toBe(1001);
    expect(
      server.gcRequests.map((r) => [r.chunks.length, r.pruneBefore]),
    ).toEqual([
      [1000, plan.pruneBefore ?? undefined],
      [1, undefined],
    ]);
  });

  test("a wrong admin secret deletes nothing", async () => {
    await history();
    const plan = await planGc(
      gcOptions(),
      { mode: "days", days: 1 },
      clock.now(),
    );
    const before = server.chunkCount(vaultId);
    await expect(runGc(gcOptions(), plan, "wrong")).rejects.toMatchObject({
      status: 403,
    });
    expect(server.chunkCount(vaultId)).toBe(before);
    expect(server.commits(vaultId).length).toBe(5);
  });
});
