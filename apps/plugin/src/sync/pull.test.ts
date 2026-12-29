// Catching up on many commits at once (card #32): the net change per file is
// planned first, so only final versions are downloaded, and an interrupted
// pull resumes where it stopped.

import { beforeEach, describe, expect, test } from "bun:test";
import {
  deriveVaultSubkeys,
  generateVaultKey,
  type VaultSubkeys,
} from "@privatesync/crypto";
import type { Change } from "@privatesync/protocol";
import type { ApiClient } from "./api.ts";
import { sha256Hex } from "./codec.ts";
import { keepBothResolver } from "./conflict.ts";
import { planGc, runGc } from "./gc.ts";
import { MemoryIndexStore } from "./index-store.ts";
import { orderMoves, PullPlanner } from "./pull-plan.ts";
import {
  applyToSnapshot,
  readCommits,
  type SnapshotFiles,
} from "./snapshot.ts";
import { TestDevice, type TestDeviceOptions } from "./testing/device.ts";
import { FakeServer } from "./testing/fake-server.ts";
import { ManualClock } from "./testing/manual-clock.ts";
import type { MemoryVault } from "./testing/memory-vault.ts";
import type { FileRecord } from "./types.ts";

const vaultId = "vault_0123456789";
const LINES = "one\ntwo\nthree\nfour\nfive\nsix\n";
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
    checkpointInterval: 0,
    ...options,
  });
}

/** Devices A and B, both holding `files`. */
async function twoDevices(
  files: Record<string, string>,
  options: Partial<TestDeviceOptions> = {},
) {
  const a = await device("device-A0000");
  const b = await device("device-B0000", options);
  for (const [path, text] of Object.entries(files)) await a.write(path, text);
  await a.sync();
  await b.sync();
  return { a, b };
}

/** Runs each step on `a` and pushes it as its own commit. */
async function commits(a: TestDevice, ...steps: (() => Promise<void>)[]) {
  for (const step of steps) {
    const head = server.head(vaultId);
    await step();
    await a.sync();
    expect(server.head(vaultId)).toBe(head + 1);
  }
}

/** Runs `task` and returns how many chunks were downloaded meanwhile. */
async function downloads(task: () => Promise<unknown>): Promise<number> {
  const before = server.stats.chunksSent;
  await task();
  return server.stats.chunksSent - before;
}

/** An API whose chunk downloads fail while `allowed` is 0. */
function limitedApi(deviceId: string) {
  const inner = server.client(deviceId);
  const limit = { allowed: Number.POSITIVE_INFINITY };
  const api: ApiClient = {
    ...inner,
    getChunk: async (v, id) => {
      if (limit.allowed <= 0) throw new Error("offline");
      limit.allowed--;
      return inner.getChunk(v, id);
    },
    // Leaves out what is over the limit. The engine then asks for it alone.
    getChunks: async (v, ids) => {
      const served = ids.slice(0, limit.allowed);
      if (served.length === 0) throw new Error("offline");
      limit.allowed -= served.length;
      const batch = await inner.getChunks(v, served);
      batch.leftOut.push(...ids.slice(served.length));
      return batch;
    },
  };
  return { api, limit };
}

/** Prunes everything before the head, leaving a checkpoint there. */
async function pruneAll(): Promise<void> {
  const o = { api: server.client("device-G0000"), keys, vaultId };
  const later = clock.now() + 2 * 24 * 60 * 60 * 1000;
  const plan = await planGc(o, { mode: "days", days: 1 }, later);
  await runGc(o, plan, server.adminSecret);
}

async function serverFiles(): Promise<SnapshotFiles> {
  const files: SnapshotFiles = new Map();
  const src = { api: server.client("device-S0000"), keys, vaultId };
  for await (const c of readCommits(src, 0)) applyToSnapshot(files, c.commit);
  return files;
}

describe("only final versions are downloaded", () => {
  test("300 notes, 50 of them edited 10 times: 300 downloads", async () => {
    const a = await device("device-A0000");
    for (let i = 0; i < 300; i++) await a.write(`n${i}.md`, `note ${i}`);
    await a.sync();
    for (let round = 1; round <= 10; round++) {
      for (let i = 0; i < 50; i++) await a.write(`n${i}.md`, `${i} v${round}`);
      await a.sync();
    }
    server.pageSize = 3;
    const b = await device("device-B0000");
    expect(await downloads(() => b.sync())).toBe(300);
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
    expect(b.engine.lastSeq).toBe(server.head(vaultId));
    expect(b.events).toEqual([{ type: "pulled", seq: 11, commits: 11 }]);
  });

  test("a checkpoint and the commits after it count as one", async () => {
    const a = await device("device-A0000", { checkpointInterval: 2 });
    await commits(
      a,
      async () => {
        await a.write("edited.md", "v1");
        await a.write("deleted.md", "doomed");
        await a.write("renamed.md", "moves");
      },
      () => a.write("kept.md", "kept"),
    );
    expect(server.latestCheckpoint(vaultId)?.seq).toBe(2);
    await commits(
      a,
      () => a.write("edited.md", "v2"),
      () => a.vault.delete("deleted.md"),
      () => a.vault.rename("renamed.md", "moved.md"),
    );
    const b = await device("device-B0000");
    expect(await downloads(() => b.sync())).toBe(3);
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
  });

  test("a file that ends up deleted is never downloaded", async () => {
    const { a, b } = await twoDevices({ "old.md": "old" });
    await commits(
      a,
      () => a.write("brief.md", "v1"),
      () => a.write("brief.md", "v2"),
      () => a.vault.rename("brief.md", "brief2.md"),
      () => a.write("old.md", "edited, then deleted"),
      async () => {
        await a.vault.delete("brief2.md");
        await a.vault.delete("old.md");
      },
    );
    expect(await downloads(() => b.sync())).toBe(0);
    expect(b.vault.snapshot()).toEqual({});
    expect(b.conflicts()).toEqual([]);
  });

  test("content already at the path is not downloaded", async () => {
    const { a, b } = await twoDevices({ "a.md": "v1" });
    await commits(
      a,
      () => a.write("a.md", "v2"),
      () => a.write("a.md", "v3"),
      () => a.write("new.md", "same on both"),
    );
    await b.write("a.md", "v3");
    await b.write("new.md", "same on both");
    expect(await downloads(() => b.sync())).toBe(0);
    expect(b.conflicts()).toEqual([]);
    expect(b.engine.pendingPaths).toEqual([]);
    expect(server.head(vaultId)).toBe(4);
  });
});

describe("renames across commits", () => {
  test("a chain is one local rename, with no download", async () => {
    const { a, b } = await twoDevices({ "a.md": "text" });
    await commits(
      a,
      () => a.vault.rename("a.md", "b.md"),
      () => a.vault.rename("b.md", "dir/c.md"),
      () => a.vault.rename("dir/c.md", "d.md"),
    );
    const ops: string[] = [];
    b.vault.beforeGuarded = (op, path) => void ops.push(`${op} ${path}`);
    expect(await downloads(() => b.sync())).toBe(0);
    expect(ops).toEqual(["rename a.md"]);
    expect(b.vault.snapshot()).toEqual({ "d.md": "text" });
    expect(b.engine.pendingPaths).toEqual([]);
  });

  test("files that take over each other's names move without downloads", async () => {
    const { a, b } = await twoDevices({
      "1.md": "x",
      "2.md": "y",
      "3.md": "z",
    });
    // 2→3→4, 1→2, then a new 1.
    await commits(
      a,
      () => a.vault.rename("3.md", "4.md"),
      () => a.vault.rename("2.md", "3.md"),
      () => a.vault.rename("1.md", "2.md"),
    );
    expect(await downloads(() => b.sync())).toBe(0);
    expect(b.vault.snapshot()).toEqual({
      "2.md": "x",
      "3.md": "y",
      "4.md": "z",
    });
  });

  test("a swap needs no download, and local edits follow their file", async () => {
    const { a, b } = await twoDevices({ "a.md": "A", "b.md": "B" });
    const swap = () =>
      commits(
        a,
        () => a.vault.rename("a.md", "tmp.md"),
        () => a.vault.rename("b.md", "a.md"),
        () => a.vault.rename("tmp.md", "b.md"),
      );
    await swap();
    expect(await downloads(() => b.sync())).toBe(0);
    expect(b.vault.snapshot()).toEqual({ "a.md": "B", "b.md": "A" });
    expect(b.engine.pendingPaths).toEqual([]);

    await swap();
    await b.write("a.md", "B, edited on b");
    await b.sync();
    expect(b.vault.snapshot()).toEqual({
      "a.md": "A",
      "b.md": "B, edited on b",
    });
    expect(b.conflicts()).toEqual([]);
    await a.sync();
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });

  test("a swap of two files edited locally loses neither edit", async () => {
    const { a, b } = await twoDevices({ "a.md": "A", "b.md": "B" });
    await commits(
      a,
      () => a.vault.rename("a.md", "tmp.md"),
      () => a.vault.rename("b.md", "a.md"),
      () => a.vault.rename("tmp.md", "b.md"),
    );
    await b.write("a.md", "A, edited on b");
    await b.write("b.md", "B, edited on b");
    await b.sync();
    const texts = Object.values(b.vault.snapshot());
    expect(texts).toContain("A, edited on b");
    expect(texts).toContain("B, edited on b");
    await a.sync();
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });

  test("rename then edit downloads the edit and merges a local one", async () => {
    const { a, b } = await twoDevices({ "a.md": LINES });
    await commits(
      a,
      () => a.write("a.md", LINES.replace("one", "ONE")),
      () => a.vault.rename("a.md", "b.md"),
      () => a.write("b.md", LINES.replace("one", "ONE!")),
      () => a.vault.rename("b.md", "c.md"),
      () => a.write("c.md", LINES.replace("one", "ONE!!")),
    );
    const c = await device("device-C0000");
    expect(await downloads(() => c.sync())).toBe(1);

    await b.write("a.md", LINES.replace("six", "SIX"));
    // Only the final version: the base of the merge is on the device.
    expect(await downloads(() => b.sync())).toBe(1);
    const merged = LINES.replace("one", "ONE!!").replace("six", "SIX");
    expect(b.vault.snapshot()).toEqual({ "c.md": merged });
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "c.md": merged });
  });

  test("the same rename made on both sides, then edited remotely", async () => {
    const { a, b } = await twoDevices({ "a.md": LINES });
    await commits(
      a,
      () => a.vault.rename("a.md", "b.md"),
      () => a.write("b.md", LINES.replace("one", "ONE")),
    );
    await b.vault.rename("a.md", "b.md");
    await b.write("b.md", LINES.replace("six", "SIX"));
    await b.sync();
    const merged = LINES.replace("one", "ONE").replace("six", "SIX");
    expect(b.vault.snapshot()).toEqual({ "b.md": merged });
  });

  test("a rename into an excluded folder deletes, one out of it downloads", async () => {
    const isExcluded = (p: string) => p.startsWith("private/");
    const { a, b } = await twoDevices(
      { "a.md": "A", "private/p.md": "P" },
      { isExcluded },
    );
    await commits(
      a,
      () => a.vault.rename("a.md", "private/a.md"),
      () => a.write("private/p.md", "P2"),
      () => a.vault.rename("private/p.md", "p.md"),
    );
    await b.sync();
    expect(b.vault.snapshot()).toEqual({ "p.md": "P2" });
  });
});

describe("delete, then create again", () => {
  test("one download replaces an unedited file", async () => {
    const { a, b } = await twoDevices({ "a.md": "old" });
    await commits(
      a,
      () => a.vault.delete("a.md"),
      () => a.write("a.md", "new v1"),
      () => a.write("a.md", "new v2"),
    );
    expect(await downloads(() => b.sync())).toBe(1);
    expect(b.vault.snapshot()).toEqual({ "a.md": "new v2" });
    expect(b.conflicts()).toEqual([]);
    expect(b.engine.pendingPaths).toEqual([]);
  });

  test("a local edit of the old file is not merged into the new one", async () => {
    const { a, b } = await twoDevices({ "a.md": LINES });
    await commits(
      a,
      () => a.vault.delete("a.md"),
      () => a.write("a.md", LINES.replace("one", "ONE")),
    );
    const edited = LINES.replace("six", "SIX");
    await b.write("a.md", edited);
    await b.sync();
    expect(b.vault.text("a.md")).toBe(edited);
    const [conflict] = b.conflicts() as { copyPath: string }[];
    expect(b.conflicts()).toHaveLength(1);
    expect(b.vault.text(conflict!.copyPath)).toBe(LINES.replace("one", "ONE"));
    await a.sync();
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });

  test("a local rename of the old file does not take the new one along", async () => {
    const { a, b } = await twoDevices({ "a.md": "old" });
    await commits(
      a,
      () => a.vault.delete("a.md"),
      () => a.write("a.md", "new"),
    );
    await b.vault.rename("a.md", "b.md");
    await b.sync();
    await a.sync();
    expect(b.vault.snapshot()).toEqual({ "a.md": "new", "b.md": "old" });
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });
});

describe("local edits against several pending remote edits", () => {
  test("merge once, against the final version", async () => {
    const { a, b } = await twoDevices({ "a.md": LINES });
    await commits(
      a,
      () => a.write("a.md", LINES.replace("one", "ONE")),
      () => a.write("a.md", LINES.replace("one", "ONE").replace("two", "2")),
      () => a.write("a.md", LINES.replace("one", "1").replace("two", "2")),
    );
    await b.write("a.md", LINES.replace("six", "SIX"));
    expect(await downloads(() => b.sync())).toBe(1);
    expect(b.vault.snapshot()).toEqual({
      "a.md": LINES.replace("one", "1")
        .replace("two", "2")
        .replace("six", "SIX"),
    });
    expect(b.conflicts()).toEqual([
      expect.objectContaining({ kind: "merged", path: "a.md" }),
    ]);
  });

  test("one conflict copy, named after the device that wrote the final version", async () => {
    const { a, b } = await twoDevices(
      { "a.md": "base" },
      { conflictResolver: keepBothResolver },
    );
    const c = await device("device-C0000");
    await c.sync();
    await commits(a, () => a.write("a.md", "from a"));
    await c.sync();
    await commits(c, () => c.write("a.md", "from c"));
    await a.sync();
    // The last commit moves the file, but C wrote what is in it.
    await commits(a, () => a.vault.rename("a.md", "b.md"));

    await b.write("a.md", "from b");
    await b.sync();
    expect(b.conflicts()).toEqual([
      expect.objectContaining({
        kind: "both-modified",
        path: "b.md",
        deviceId: "device-C0000",
      }),
    ]);
    const { copyPath } = b.conflicts()[0] as { copyPath: string };
    expect(copyPath).toStartWith("b (conflict device-C0000 ");
    expect(b.vault.snapshot()).toEqual({
      "b.md": "from b",
      [copyPath]: "from c",
    });
  });

  test("remote edits that cancel out leave a local change alone", async () => {
    const { a, b } = await twoDevices({ "a.md": "base", "b.md": "base" });
    await commits(
      a,
      () => a.write("a.md", "changed"),
      () => a.write("b.md", "changed"),
      () => a.write("a.md", "base"),
      () => a.write("b.md", "base"),
    );
    await b.write("a.md", "edited on b");
    await b.vault.delete("b.md");
    expect(await downloads(() => b.sync())).toBe(0);
    expect(b.conflicts()).toEqual([]);
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "a.md": "edited on b" });
  });

  test("delete against modify: the modify wins on either side", async () => {
    const { a, b } = await twoDevices({ "a.md": "base", "b.md": "base" });
    await commits(
      a,
      () => a.write("a.md", "v2"),
      () => a.write("a.md", "v3"),
      () => a.write("b.md", "v2"),
      () => a.vault.delete("b.md"),
    );
    await b.vault.delete("a.md");
    await b.write("b.md", "edited on b");
    await b.sync();
    expect(b.vault.snapshot()).toEqual({ "a.md": "v3", "b.md": "edited on b" });
    expect(b.conflicts()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "a.md", kept: "remote" }),
        expect.objectContaining({ path: "b.md", kept: "local" }),
      ]),
    );
    await a.sync();
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });

  test("a save during the download is merged with the final version", async () => {
    const { a, b } = await twoDevices({ "a.md": LINES });
    await commits(
      a,
      () => a.write("a.md", LINES.replace("one", "ONE")),
      () => a.write("a.md", LINES.replace("one", "1")),
    );
    let saved = false;
    b.vault.beforeGuarded = async (op) => {
      if (saved || op !== "write") return;
      saved = true;
      await b.vault.writeText("a.md", LINES.replace("six", "SIX"));
    };
    await b.sync();
    expect(b.vault.snapshot()).toEqual({
      "a.md": LINES.replace("one", "1").replace("six", "SIX"),
    });
  });
});

describe("an interrupted pull", () => {
  /** Reopens B on its vault and its stored index, as after the app was killed. */
  async function restart(b: TestDevice, options: Partial<TestDeviceOptions>) {
    b.engine.close();
    const index = new MemoryIndexStore(await b.index.load());
    return device("device-B0000", { vault: b.vault, index, ...options });
  }

  for (const how of ["retried", "after a restart"]) {
    test(`resumes without downloading a file twice, ${how}`, async () => {
      const { api, limit } = limitedApi("device-B0000");
      const { a, b: first } = await twoDevices({ "a.md": "A" }, { api });
      let b = first;
      await commits(
        a,
        async () => {
          for (let i = 0; i < 100; i++) await a.write(`n${i}.md`, `v1 ${i}`);
        },
        async () => {
          for (let i = 0; i < 100; i++) await a.write(`n${i}.md`, `v2 ${i}`);
        },
      );
      limit.allowed = 60;
      await expect(b.engine.pull()).rejects.toThrow("offline");
      expect(b.engine.lastSeq).toBe(1);
      expect(b.vault.list()).resolves.toHaveLength(61);
      expect((await b.index.load()).state.lastSeq).toBe(1);

      if (how === "after a restart") b = await restart(b, { api });
      // One of the files already written changes once more.
      await commits(a, () => a.write("n0.md", "v3 0"));
      limit.allowed = Number.POSITIVE_INFINITY;
      expect(await downloads(() => b.sync())).toBe(41);
      expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
      expect(b.engine.lastSeq).toBe(server.head(vaultId));
      expect(b.conflicts()).toEqual([]);
      expect(server.head(vaultId)).toBe(4);
    });
  }

  test("files written but not yet in the index are recognised", async () => {
    const { a, b } = await twoDevices({ "a.md": "A", "old.md": "moves" });
    await commits(
      a,
      () => a.write("a.md", "A2"),
      () => a.vault.rename("old.md", "new.md"),
    );
    const index = new MemoryIndexStore(await b.index.load());
    await b.sync();
    // As if the app was killed before the index was saved.
    b.engine.close();
    const again = await device("device-B0000", { vault: b.vault, index });
    expect(again.engine.lastSeq).toBe(1);
    expect(await downloads(() => again.sync())).toBe(0);
    expect(again.vault.snapshot()).toEqual(a.vault.snapshot());
    expect(again.conflicts()).toEqual([]);
    expect(again.engine.lastSeq).toBe(3);
  });

  test("a renamed file that must be downloaded is not forgotten", async () => {
    const { api, limit } = limitedApi("device-B0000");
    const { a, b: first } = await twoDevices({ "a.md": "A" }, { api });
    await commits(
      a,
      () => a.vault.rename("a.md", "b.md"),
      () => a.write("a.md", "another file"),
    );
    // B deleted the file, so the rename needs its content, which only the
    // index knows: the commit that wrote it is not pending.
    await first.vault.delete("a.md");
    await first.settle();
    limit.allowed = 0;
    await expect(first.engine.pull()).rejects.toThrow("offline");
    expect(first.engine.record("a.md")).toBeUndefined();

    const b = await restart(first, { api });
    limit.allowed = Number.POSITIVE_INFINITY;
    await b.sync();
    expect(b.vault.snapshot()).toEqual({
      "a.md": "another file",
      "b.md": "A",
    });
    expect((await b.index.load()).state.unfinished).toBeUndefined();
    expect(server.head(vaultId)).toBe(3);
  });

  test("edits made before it resumes still merge with later remote ones", async () => {
    const { api, limit } = limitedApi("device-B0000");
    const { a, b } = await twoDevices(
      { "old.md": LINES, "z.md": "z" },
      { api },
    );
    await commits(
      a,
      () => a.write("new.md", LINES),
      () => a.vault.rename("old.md", "moved.md"),
      () => a.write("z.md", "z2"),
    );
    limit.allowed = 1;
    await expect(b.engine.pull()).rejects.toThrow("offline");
    expect(b.vault.snapshot()).toEqual({
      "moved.md": LINES,
      "new.md": LINES,
      "z.md": "z",
    });

    // Both files are in place at B, which edits them. So does A.
    await commits(a, async () => {
      await a.write("new.md", LINES.replace("one", "ONE"));
      await a.write("moved.md", LINES.replace("one", "ONE"));
    });
    await b.write("new.md", LINES.replace("six", "SIX"));
    await b.write("moved.md", LINES.replace("six", "SIX"));
    limit.allowed = Number.POSITIVE_INFINITY;
    await b.sync();
    const merged = LINES.replace("one", "ONE").replace("six", "SIX");
    expect(b.vault.snapshot()).toEqual({
      "moved.md": merged,
      "new.md": merged,
      "z.md": "z2",
    });
  });

  test("a push in between pulls the rest first", async () => {
    const { api, limit } = limitedApi("device-B0000");
    const { a, b } = await twoDevices({ "a.md": "A", "b.md": "B" }, { api });
    await commits(
      a,
      () => a.vault.rename("a.md", "c.md"),
      () => a.write("b.md", "B2"),
      () => a.write("d.md", "D"),
    );
    limit.allowed = 1;
    await expect(b.engine.pull()).rejects.toThrow("offline");
    limit.allowed = Number.POSITIVE_INFINITY;
    await b.write("c.md", "edited on b");
    await b.settle();
    await b.engine.flush();
    await a.sync();
    expect(a.vault.snapshot()).toEqual({
      "b.md": "B2",
      "c.md": "edited on b",
      "d.md": "D",
    });
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
  });

  test("resumes from a checkpoint if the commits were pruned meanwhile", async () => {
    const { api, limit } = limitedApi("device-B0000");
    const { a, b } = await twoDevices({ "a.md": "A", "b.md": "B" }, { api });
    await commits(
      a,
      () => a.vault.rename("a.md", "c.md"),
      () => a.write("b.md", "B2"),
      () => a.write("d.md", "D"),
    );
    limit.allowed = 1;
    await expect(b.engine.pull()).rejects.toThrow("offline");
    await commits(a, () => a.vault.delete("c.md"));
    await pruneAll();
    limit.allowed = Number.POSITIVE_INFINITY;
    expect(await downloads(() => b.sync())).toBe(1);
    expect(b.vault.snapshot()).toEqual({ "b.md": "B2", "d.md": "D" });
    expect(b.events).toContainEqual({ type: "reloaded", seq: 5, fromSeq: 1 });
    expect(b.conflicts()).toEqual([]);
  });
});

/** Mulberry32: a small seeded generator, so a failure can be replayed. */
function random(seed: number): (n: number) => number {
  let s = seed;
  return (n) => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

const NAMES = ["a.md", "b.md", "c.md", "d.md", "e.md"];
let written = 0;

/** One random user action on a small set of names, so they collide often. */
async function randomStep(rnd: (n: number) => number, vault: MemoryVault) {
  const path = NAMES[rnd(NAMES.length)]!;
  const to = NAMES[rnd(NAMES.length)]!;
  const exists = vault.text(path) !== undefined;
  const kind = rnd(4);
  if (exists && kind === 0) await vault.delete(path);
  else if (exists && kind <= 2 && vault.text(to) === undefined) {
    await vault.rename(path, to);
  } else await vault.writeText(path, `text ${written++}`);
}

describe("random histories", () => {
  test("a device catches up exactly, however often it is interrupted", async () => {
    for (let seed = 1; seed <= 150; seed++) {
      const rnd = random(seed);
      server = new FakeServer(clock);
      server.pageSize = 1 + rnd(5);
      const { api, limit } = limitedApi("device-B0000");
      const a = await device("device-A0000");
      let b = await device("device-B0000", { api });
      const act = async (steps: number) => {
        for (let i = 0; i < steps; i++) {
          await randomStep(rnd, a.vault);
          if (rnd(3) > 0) await a.sync();
        }
        await a.sync();
      };
      const conflicts: unknown[] = [];
      for (let round = 0; round < 4; round++) {
        await act(1 + rnd(8));
        for (let tries = rnd(4); tries > 0; tries--) {
          limit.allowed = rnd(3);
          const from = b.engine.lastSeq;
          await b.engine.pull().catch(() => {
            expect(b.engine.lastSeq).toBe(from);
          });
          await b.settle();
          if (rnd(2) === 0) {
            conflicts.push(...b.conflicts());
            b.engine.close();
            const index = new MemoryIndexStore(await b.index.load());
            b = await device("device-B0000", { api, index, vault: b.vault });
          }
          if (rnd(2) === 0) await act(1 + rnd(3));
          if (rnd(8) === 0) await pruneAll();
        }
        limit.allowed = Number.POSITIVE_INFINITY;
        await b.engine.pull();
        await b.settle();
        const context = `seed ${seed}, round ${round}`;
        expect(b.vault.snapshot(), context).toEqual(a.vault.snapshot());
        expect(b.engine.lastSeq, context).toBe(server.head(vaultId));
        expect(b.engine.pendingPaths, context).toEqual([]);
        expect([...conflicts, ...b.conflicts()], context).toEqual([]);
        const stored = await b.index.load();
        expect(stored.state.unfinished, context).toBeUndefined();
        const bases = await b.bases();
        expect(bases.stored, context).toEqual(bases.wanted);
        expect(
          stored.files.map((f) => [f.path, f.syncedSha256]).sort(),
          context,
        ).toEqual(
          Object.entries(a.vault.snapshot())
            .map(([p, text]) => [p, sha256Hex(new TextEncoder().encode(text))])
            .sort(),
        );
      }
    }
  });

  test("downloads only content the device does not have", async () => {
    for (let seed = 1; seed <= 100; seed++) {
      const rnd = random(seed);
      server = new FakeServer(clock);
      const { a, b } = await twoDevices({ "a.md": "A", "b.md": "B" });
      for (let i = 0; i < 12; i++) {
        await randomStep(rnd, a.vault);
        await a.sync();
      }
      const had = new Set(Object.values(b.vault.snapshot()));
      const n = await downloads(() => b.sync());
      const files = Object.values(a.vault.snapshot());
      expect(n, `seed ${seed}`).toBe(files.filter((t) => !had.has(t)).length);
      expect((await serverFiles()).size).toBe(files.length);
      expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
    }
  });

  test("local changes are never lost, and both devices converge", async () => {
    for (let seed = 1; seed <= 150; seed++) {
      const rnd = random(seed);
      server = new FakeServer(clock);
      const { api, limit } = limitedApi("device-B0000");
      const { a, b } = await twoDevices(
        { "a.md": "A", "b.md": "B", "c.md": "C" },
        { api },
      );
      const synced = new Set(Object.values(b.vault.snapshot()));
      for (let i = 0; i < 6; i++) {
        await randomStep(rnd, a.vault);
        await a.sync();
      }
      for (let i = 0; i < 3; i++) await randomStep(rnd, b.vault);
      const mine = Object.values(b.vault.snapshot()).filter(
        (t) => !synced.has(t),
      );
      await b.settle();
      if (rnd(2) === 0) {
        limit.allowed = rnd(3);
        await b.engine.pull().catch(() => {});
        limit.allowed = Number.POSITIVE_INFINITY;
      }
      await b.sync({ scan: true });
      await a.sync();
      await b.sync();
      const texts = Object.values(b.vault.snapshot());
      for (const text of mine) expect(texts, `seed ${seed}`).toContain(text);
      expect(a.vault.snapshot(), `seed ${seed}`).toEqual(b.vault.snapshot());
      expect(b.engine.pendingPaths).toEqual([]);
      for (const d of [a, b]) {
        const bases = await d.bases();
        expect(bases.stored, `seed ${seed}`).toEqual(bases.wanted);
      }
    }
  });
});

describe("PullPlanner", () => {
  const origin = { seq: 0, deviceId: "d", ts: 0 };
  const move = (from: string, to: string) => ({ from, to, origin });

  test("orderMoves frees each destination first and finds cycles", () => {
    const order = orderMoves([
      move("a", "b"),
      move("x", "y"),
      move("b", "c"),
      move("y", "x"),
      move("p", "q"),
    ]);
    expect(
      order.map((g) => [g.cycle, g.steps.map((m) => `${m.from}${m.to}`)]),
    ).toEqual([
      [false, ["bc", "ab"]],
      [false, ["pq"]],
      [true, ["yx", "xy"]],
    ]);
  });

  test("memory grows with the files, not the commits", () => {
    const planner = new PullPlanner({
      index: new Map<string, FileRecord>(),
      seq: 0,
      isExcluded: () => false,
      now: 0,
    });
    for (let seq = 1; seq <= 1000; seq++) {
      const change: Change = {
        op: "put",
        path: `n${seq % 3}.md`,
        chunks: [],
        size: 0,
        sha256: String(seq),
        mtime: 0,
        prevSha256: null,
      };
      planner.add(seq, {
        v: 1,
        id: "i",
        deviceId: "d",
        baseSeq: seq - 1,
        ts: 0,
        changes: [change],
      });
    }
    const plan = planner.finish();
    expect(plan.commits).toBe(1000);
    expect(plan.puts.map((p) => [p.path, p.version.seq]).sort()).toEqual([
      ["n0.md", 999],
      ["n1.md", 1000],
      ["n2.md", 998],
    ]);
  });
});
