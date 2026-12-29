// Cleanup (plan §4.4) against the fake server: what it deletes, what makes it
// refuse, and that it can stop anywhere. The e2e tests run it against the real
// Worker, with several devices at once.

import { beforeEach, describe, expect, test } from "bun:test";
import {
  deriveVaultSubkeys,
  generateVaultKey,
  type VaultSubkeys,
} from "@privatesync/crypto";
import {
  type Checkpoint,
  type CleanupStatusResponse,
  LEFTOVER_CHUNK_MIN_AGE_MS,
} from "@privatesync/protocol";
import type { CleanupApiClient } from "./api.ts";
import {
  CLEANUP_LIMITS,
  CLEANUP_TRIGGERS,
  type CleanupOptions,
  isCleanupDue,
  runCleanup,
} from "./cleanup.ts";
import { decodeCheckpoint, encodeCheckpoint, sha256Hex } from "./codec.ts";
import { CleanupRefusedError } from "./errors.ts";
import { cleanUp } from "./testing/cleanup.ts";
import { TestDevice, type TestDeviceOptions } from "./testing/device.ts";
import { FakeServer } from "./testing/fake-server.ts";
import { ManualClock } from "./testing/manual-clock.ts";

const vaultId = "vault_0123456789";
const HOUR = 60 * 60 * 1000;
let keys: VaultSubkeys;
let clock: ManualClock;
let server: FakeServer;

beforeEach(() => {
  keys = deriveVaultSubkeys(generateVaultKey());
  clock = new ManualClock();
  server = new FakeServer(clock);
});

function device(
  deviceId = "device-A0000",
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

/** A cleanup by `d`, as the plugin runs it. */
async function cleanUpBy(d: TestDevice, options: Partial<CleanupOptions> = {}) {
  const state = await d.engine.syncedState();
  if (!state) throw new Error("not ready");
  return runCleanup(
    {
      api: server.client("device-A0000"),
      keys,
      vaultId,
      managementKey: () => server.managementKey.slice(),
      isExcluded: () => false,
      ...options,
    },
    state,
  );
}

/** A few commits that replace, rename and delete files. */
async function history(): Promise<TestDevice> {
  const a = await device();
  for (const day of ["mon", "tue", "wed", "thu", "fri"]) {
    await a.write("daily.md", `daily ${day}`);
    if (day === "mon") await a.write("stable.md", "never changes");
    if (day === "tue") await a.write("shared.md", "same bytes");
    if (day === "wed") await a.vault.rename("stable.md", "moved.md");
    if (day === "thu") await a.write("copy.md", "same bytes");
    if (day === "thu") await a.vault.delete("shared.md");
    await a.sync();
  }
  return a;
}

/** Everything the server stores for the vault, to compare before and after. */
function stored() {
  return {
    chunks: server.chunkIds(vaultId).sort(),
    commits: server.commits(vaultId).map((c) => c.seq),
    log: server.cleanupStatus(vaultId).prunedBefore,
    checkpoints: server.listCheckpoints(vaultId).map((c) => c.seq),
  };
}

/** The chunks of the latest version of each file on `d`. */
function currentChunks(d: TestDevice): string[] {
  const ids = Object.keys(d.vault.snapshot()).flatMap(
    (path) => d.engine.record(path)!.syncedChunks,
  );
  return [...new Set(ids)].sort();
}

async function expectRebuilds(d: TestDevice) {
  const fresh = await device("device-F0000");
  await fresh.sync({ scan: true });
  expect(fresh.vault.snapshot()).toEqual(d.vault.snapshot());
}

describe("a cleanup", () => {
  test("leaves the latest version of each file and nothing else", async () => {
    const a = await history();
    expect(server.chunkCount(vaultId)).toBe(7);
    expect(await cleanUpBy(a)).toEqual({
      kind: "done",
      seq: 5,
      prunedCommits: 4,
      deletedChunks: 4,
      left: false,
    });
    expect(stored()).toEqual({
      chunks: currentChunks(a),
      commits: [5],
      log: 5,
      checkpoints: [5],
    });
    expect(server.cleanupStatus(vaultId)).toMatchObject({
      cleanedSeq: 5,
      unfinished: false,
    });
    await expectRebuilds(a);

    // And again, from the checkpoint the first one left.
    await a.write("daily.md", "daily sat");
    await a.vault.rename("copy.md", "copied.md");
    await a.sync();
    expect(await cleanUpBy(a)).toMatchObject({
      seq: 6,
      prunedCommits: 1,
      deletedChunks: 1,
    });
    expect(stored().chunks).toEqual(currentChunks(a));
    await expectRebuilds(a);
  });

  test("of an empty vault, or one with nothing to remove, is harmless", async () => {
    const a = await device();
    expect(await a.engine.syncedState()).toBeNull();
    await a.write("a.md", "a");
    await a.sync();
    for (let i = 0; i < 2; i++) {
      expect(await cleanUpBy(a)).toMatchObject({ seq: 1, deletedChunks: 0 });
      await expectRebuilds(a);
    }
  });

  test("keeps files the device excludes, and does not mind old records", async () => {
    let excluded = false;
    const isExcluded = (p: string) => excluded && p.startsWith("private/");
    const a = await device("device-A0000", { isExcluded });
    const b = await device("device-B0000");
    await a.write("private/s.md", "v1");
    await a.write("a.md", "a");
    await a.sync();
    await b.sync();
    excluded = true;
    await b.write("private/s.md", "v2");
    await b.write("private/new.md", "new");
    await b.sync();
    await a.sync();
    // A still has the record of v1. It says nothing about the server.
    expect(await cleanUpBy(a, { isExcluded })).toMatchObject({ kind: "done" });
    excluded = false;
    await b.write("a.md", "a2");
    await b.sync();
    await a.sync();
    expect(await cleanUpBy(a, { isExcluded })).toMatchObject({ kind: "done" });
    await expectRebuilds(b);
  });

  test("removes uploads that were never committed, once they are old", async () => {
    const a = await history();
    await cleanUpBy(a);
    const leftover = "a".repeat(52);
    server.putChunk(vaultId, leftover, new Uint8Array([1]));
    await clock.advance(LEFTOVER_CHUNK_MIN_AGE_MS - 1);
    expect(await cleanUpBy(a)).toMatchObject({ deletedChunks: 0 });
    expect(server.gcRequests.at(-2)?.step).toBe("prune"); // it did not ask
    await clock.advance(1);
    expect(await cleanUpBy(a)).toMatchObject({ deletedChunks: 1 });
    expect(server.hasChunk(vaultId, leftover)).toBe(false);
    await expectRebuilds(a);
  });

  test("a device offline in the middle of a push uploads again what was removed", async () => {
    const a = await history();
    const b = await device("device-B0000");
    await b.sync();
    await b.write("big.md", "from b");
    await b.settle();
    // The upload gets through, the commit does not.
    server.beforePush = (_, deviceId) => {
      if (deviceId === "device-B0000") throw new Error("offline");
    };
    await expect(b.engine.flush()).rejects.toThrow("offline");
    server.beforePush = undefined;
    const before = server.chunkCount(vaultId);
    await clock.advance(LEFTOVER_CHUNK_MIN_AGE_MS);
    await a.write("daily.md", "daily sat");
    await a.sync();
    await cleanUpBy(a);
    expect(server.chunkCount(vaultId)).toBeLessThan(before);

    await b.sync();
    expect(b.engine.pendingPaths).toEqual([]);
    await a.sync();
    expect(a.vault.text("big.md")).toBe("from b");
    await expectRebuilds(a);
  });

  test("goes in batches and leaves the rest for the next one", async () => {
    const a = await device();
    for (let i = 0; i < 9; i++) {
      await a.write("n.md", `version ${i}`);
      await a.sync();
    }
    server.pruneBatch = 3;
    server.chunkPageSize = 2;
    const limits = { pruneRequests: 2, chunks: 5 };
    expect(await cleanUpBy(a, { limits })).toMatchObject({
      prunedCommits: 6,
      deletedChunks: 5,
      left: true,
    });
    expect(server.cleanupStatus(vaultId)).toMatchObject({
      cleanedSeq: 0,
      unfinished: true,
    });
    await expectRebuilds(a);
    await a.write("n.md", "version 9");
    await a.sync();
    expect(await cleanUpBy(a, { limits })).toMatchObject({
      prunedCommits: 3,
      deletedChunks: 4,
      left: false,
    });
    expect(stored().chunks).toEqual(currentChunks(a));
    await expectRebuilds(a);
  });

  test("a commit without a chunk list after the start stops the deletes only", async () => {
    const a = await history();
    const api = server.client("device-A0000");
    const old: CleanupApiClient = {
      ...api,
      gc: async (v, req, key) => {
        if (req.step === "delete" && server.head(v) === 5) {
          server.appendRaw(v, "device-O0000", "AAAA");
        }
        return api.gc(v, req, key);
      },
    };
    const before = server.chunkCount(vaultId);
    expect(await cleanUpBy(a, { api: old })).toMatchObject({
      deletedChunks: 0,
      left: true,
    });
    expect(server.chunkCount(vaultId)).toBe(before);
  });
});

describe("the device must have caught up", () => {
  test("not after a failed pull, nor with bases still to store", async () => {
    const a = await history();
    const b = await device("device-B0000");
    await b.sync();
    expect((await b.engine.syncedState())?.seq).toBe(5);
    await a.write("daily.md", "daily sat");
    await a.sync();
    const id = a.engine.record("daily.md")!.syncedChunks[0]!;
    server.loseChunk(vaultId, id);
    await expect(b.engine.pull()).rejects.toThrow("daily.md");
    expect(await b.engine.syncedState()).toBeNull();
    b.engine.close();
    expect(await b.engine.syncedState()).toBeNull();

    // An index from before merge bases: they are filled in after the sync.
    const files = await a.index.load();
    const { MemoryIndexStore } = await import("./index-store.ts");
    const c = await device("device-C0000", {
      vault: a.vault,
      index: new MemoryIndexStore(files),
    });
    expect(await c.engine.syncedState()).toBeNull();
    await c.engine.pull();
    while (!(await c.engine.syncedState())) await c.engine.idle();
    const { stored: have, wanted } = await c.bases();
    expect(have).toEqual(wanted);
  });
});

describe("refuses, and deletes nothing, when", () => {
  /** Runs a cleanup that must refuse with `message`. */
  async function expectRefused(
    a: TestDevice,
    message: string,
    options: Partial<CleanupOptions> = {},
  ) {
    const before = stored();
    const error = await cleanUpBy(a, options).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CleanupRefusedError);
    expect((error as Error).message).toContain(message);
    expect(server.gcRequests).toEqual([]);
    const { checkpoints: _, ...after } = stored();
    expect(before).toMatchObject(after);
  }

  test("the checkpoint is garbage a stolen token put there", async () => {
    const a = await history();
    server.putCheckpoint(vaultId, 5, new Uint8Array(200).fill(9));
    await expectRefused(a, "Settings > Devices");
    // It does not hold up cleanup for good: the next seq is free.
    await a.write("daily.md", "daily sat");
    await a.sync();
    expect(await cleanUpBy(a)).toMatchObject({ kind: "done", seq: 6 });
    await expectRebuilds(a);
  });

  test("the checkpoint is a real one from another seq", async () => {
    const a = await history();
    const api = server.client("device-A0000");
    await cleanUp(server, vaultId, keys, {
      api: {
        ...api,
        gc: async () => {
          throw new Error("stop");
        },
      },
    }).catch(() => {});
    const moved = server.getCheckpoint(vaultId, 5);
    await a.write("daily.md", "daily sat");
    await a.sync();
    server.putCheckpoint(vaultId, 6, moved);
    await expectRefused(a, "Settings > Devices");
  });

  test.each([
    ["a file is missing", (cp: Checkpoint) => delete cp.files["moved.md"]],
    [
      "there is a file too many",
      (cp: Checkpoint) => (cp.files["x.md"] = cp.files["moved.md"]!),
    ],
    [
      "a hash differs",
      (cp: Checkpoint) => (cp.files["moved.md"]!.sha256 = "0".repeat(64)),
    ],
    [
      "a chunk differs",
      (cp: Checkpoint) =>
        (cp.files["moved.md"]!.chunks = cp.files["copy.md"]!.chunks),
    ],
    ["a time differs", (cp: Checkpoint) => cp.files["moved.md"]!.mtime++],
  ])("the checkpoint decrypts, but %s", async (_, change) => {
    const a = await history();
    const other = new FakeServer(clock);
    // The right checkpoint, taken from a copy of the log.
    for (const c of server.commits(vaultId)) {
      other.appendRaw(vaultId, c.deviceId, c.payload);
    }
    const o = { ...other.client("x"), listChunks: undefined as never };
    await cleanUp(other, vaultId, keys, { api: o }).catch(() => {});
    const cp = decodeCheckpoint(
      keys,
      vaultId,
      5,
      other.getCheckpoint(vaultId, 5),
    );
    change(cp);
    server.putCheckpoint(vaultId, 5, encodeCheckpoint(keys, vaultId, cp));
    await expectRefused(a, "not the one this device made");
  });

  test("the checkpoint cannot be read back", async () => {
    const a = await history();
    const api = server.client("device-A0000");
    await expectRefused(a, "not the one this device made", {
      api: { ...api, putCheckpoint: async () => {} },
    });
  });

  test("the server lost a chunk of the latest version of a file", async () => {
    const a = await history();
    server.loseChunk(vaultId, a.engine.record("moved.md")!.syncedChunks[0]!);
    await expectRefused(a, "part of the content of moved.md");
  });

  test("a chunk in use is being deleted", async () => {
    const a = await history();
    const id = a.engine.record("copy.md")!.syncedChunks[0]!;
    const api = server.client("device-A0000");
    await expectRefused(a, "part of the content of copy.md", {
      api: {
        ...api,
        listChunks: async (v, cursor) => {
          const page = await api.listChunks(v, cursor);
          for (const c of page.chunks) if (c.id === id) c.deleting = true;
          return page;
        },
      },
    });
  });

  test("the log and the index disagree", async () => {
    const a = await history();
    const state = (await a.engine.syncedState())!;
    const options = {
      api: server.client("device-A0000"),
      keys,
      vaultId,
      managementKey: () => server.managementKey.slice(),
      isExcluded: () => false,
    };
    const other = { syncedSha256: sha256Hex(new Uint8Array([1])) };
    const wrong = [
      state.files.map((f) => ({ ...f, ...other })),
      state.files.map((f) => ({ ...f, syncedChunks: ["b".repeat(52)] })),
      state.files.map((f) => ({ ...f, path: `other/${f.path}` })),
    ];
    for (const files of wrong) {
      await expect(runCleanup(options, { seq: 5, files })).rejects.toThrow(
        "this device disagree about",
      );
    }
    expect(server.gcRequests).toEqual([]);
    expect(await cleanUpBy(a)).toMatchObject({ kind: "done" });
  });

  test("the log is damaged, or ends too early", async () => {
    const a = await history();
    const api = server.client("device-A0000");
    const log = server.commits(vaultId);
    const swapped = [log[1]!, log[0]!, ...log.slice(2)].map((c, i) => ({
      ...c,
      seq: i + 1,
    }));
    await expectRefused(a, "log is damaged", {
      api: { ...api, listCommits: async () => ({ commits: swapped, head: 5 }) },
    });
    await expectRefused(a, "changes are missing", {
      api: {
        ...api,
        listCommits: async (_, after) => ({
          commits: after < 3 ? log.slice(0, 3) : [],
          head: 5,
        }),
      },
    });
    await expectRefused(a, "fewer changes", {
      api: {
        ...api,
        cleanupStatus: async (v) => ({ ...server.cleanupStatus(v), head: 4 }),
      },
    });
  });
});

describe("another device", () => {
  type Method = Exclude<keyof CleanupApiClient, symbol>;

  /** `api` with `hook` run before each request, given its number. */
  function hooked(hook: (n: number, method: Method) => Promise<void>) {
    const api = server.client("device-A0000");
    let n = 0;
    return new Proxy(api, {
      get:
        (target, method: Method) =>
        async (...args: unknown[]) => {
          await hook(n++, method);
          return (target[method] as (...a: unknown[]) => unknown)(...args);
        },
    });
  }

  /** How many requests a cleanup of `history()` makes. */
  const REQUESTS = 9;

  test("the requests, in order", async () => {
    const a = await history();
    const made: string[] = [];
    await cleanUpBy(a, { api: hooked(async (_, m) => void made.push(m)) });
    expect(made).toEqual([
      "cleanupStatus",
      "listCommits",
      "putCheckpoint",
      "getCheckpoint",
      "listChunks",
      "gc",
      "gc",
      "gc",
    ]);
    expect(server.gcRequests.map((r) => r.step)).toEqual([
      "prune",
      "delete",
      "finish",
    ]);
    expect(made.length).toBeLessThan(REQUESTS);
  });

  test("a chunk that a later commit uses is not asked for", async () => {
    // The server would keep it, but that must not be all that saves it.
    const a = await history();
    const b = await device("device-B0000");
    await b.sync();
    const api = hooked(async (_, method) => {
      if (method !== "listChunks") return;
      await b.write("back.md", "daily mon");
      await b.sync();
    });
    await cleanUpBy(a, { api });
    const [reused] = b.engine.record("back.md")!.syncedChunks;
    const asked = server.gcRequests.flatMap((r) =>
      r.step === "delete" ? r.chunks : [],
    );
    expect(asked.length).toBeGreaterThan(0);
    expect(asked).not.toContain(reused);
  });

  for (let at = 0; at < REQUESTS; at++) {
    test(`cleaning up further before request ${at} stops this one`, async () => {
      const a = await history();
      const b = await device("device-B0000");
      await b.sync();
      const api = hooked(async (n) => {
        if (n !== at) return;
        await b.write("daily.md", "daily sat");
        await b.write("back.md", "daily mon"); // reuses an old chunk
        await b.sync();
        await cleanUpBy(b);
      });
      const result = await cleanUpBy(a, { api });
      expect(["done", "superseded"]).toContain(result.kind);
      await expectRebuilds(b);
      await a.sync();
      expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
      await cleanUpBy(a);
      expect(stored().chunks).toEqual(currentChunks(b));
    });

    test(`pushing before request ${at} loses nothing`, async () => {
      const a = await history();
      const b = await device("device-B0000");
      await b.sync();
      const api = hooked(async (n) => {
        if (n !== at) return;
        await b.write("back.md", "daily mon");
        await b.write("daily.md", "from b");
        await b.sync();
      });
      expect(await cleanUpBy(a, { api })).toMatchObject({ kind: "done" });
      await expectRebuilds(b);
    });

    test(`carries on after a failure at request ${at}`, async () => {
      const a = await history();
      const api = hooked(async (n) => {
        if (n === at) throw new Error("offline");
      });
      const run = cleanUpBy(a, { api });
      if (at < REQUESTS - 1) await expect(run).rejects.toThrow("offline");
      await expectRebuilds(a);
      const b = await device("device-B0000");
      await b.sync();
      await cleanUpBy(b);
      expect(stored()).toEqual({
        chunks: currentChunks(a),
        commits: [5],
        log: 5,
        checkpoints: [5],
      });
      await expectRebuilds(a);
    });

    test(`stopping at request ${at} makes no further request`, async () => {
      const a = await history();
      const stop = new AbortController();
      let after = 0;
      const api = hooked(async (n) => {
        if (n === at) stop.abort();
        if (n > at) after++;
      });
      await cleanUpBy(a, { api, signal: stop.signal }).catch(() => {});
      expect(after).toBe(0);
      await expectRebuilds(a);
    });
  }
});

describe("a pull during a cleanup", () => {
  /**
   * Device b, whose downloads wait for `during` once. The version it asks for
   * is replaced and cleaned up by then.
   */
  async function pullWhile(
    during: (a: TestDevice) => Promise<void>,
    times = 1,
  ) {
    const a = await history();
    const api = server.client("device-B0000");
    let ran = 0;
    const race = async () => {
      if (ran < times) {
        ran++;
        await during(a);
      }
    };
    const b = await device("device-B0000", {
      api: {
        ...api,
        getChunk: async (v, id) => {
          await race();
          return api.getChunk(v, id);
        },
        getChunks: async (v, ids) => {
          await race();
          return api.getChunks(v, ids);
        },
      },
    });
    const stop = () => (times = 0);
    return { a, b, ran: () => ran, stop };
  }

  let version = 0;
  const replace = async (a: TestDevice) => {
    await a.write("daily.md", `newer ${version++}`);
    await a.vault.rename("moved.md", `moved-${version}.md`).catch(() => {});
    await a.sync();
    await cleanUpBy(a);
  };

  test("takes the newer version when the one it wanted is gone", async () => {
    const { a, b, ran } = await pullWhile(replace, 3);
    await b.write("mine.md", "not pushed yet");
    await b.sync();
    expect(ran()).toBe(3);
    expect(b.events.filter((e) => e.type === "error")).toEqual([]);
    await a.sync();
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
    expect(b.vault.text("mine.md")).toBe("not pushed yet");
  });

  test("gives up after a few tries, and the next pull goes on", async () => {
    const { a, b, ran, stop } = await pullWhile(replace, 100);
    await expect(b.engine.pull()).rejects.toMatchObject({ status: 404 });
    expect(ran()).toBeGreaterThanOrEqual(5);
    expect(ran()).toBeLessThan(15);
    stop();
    await b.sync();
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
  });

  test("reports a chunk that is really lost, and names the file", async () => {
    const { a, b, ran } = await pullWhile(async (d) => {
      server.loseChunk(vaultId, d.engine.record("daily.md")!.syncedChunks[0]!);
    }, 100);
    await expect(b.engine.pull()).rejects.toThrow(
      "the server lost the content of daily.md",
    );
    // Nothing newer exists, so it does not download everything again.
    expect(ran()).toBeLessThanOrEqual(2);
    expect(b.engine.lastSeq).toBe(0);
    expect(a.engine.lastSeq).toBe(5);
  });

  test("the checkpoint is replaced between asking for it and reading it", async () => {
    const a = await history();
    await cleanUpBy(a);
    const api = server.client("device-B0000");
    let raced = false;
    const b = await device("device-B0000", {
      api: {
        ...api,
        getCheckpoint: async (v, seq) => {
          if (!raced) await replace(a);
          raced = true;
          return api.getCheckpoint(v, seq);
        },
      },
    });
    await b.sync();
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());

    // The newest one is missing: a real error.
    const c = await device("device-C0000", {
      api: {
        ...api,
        getCheckpoint: async (v) => api.getCheckpoint(v, 99),
      },
    });
    await expect(c.engine.pull()).rejects.toMatchObject({ status: 404 });
  });
});

describe("a cleanup is due", () => {
  const status = (s: Partial<CleanupStatusResponse>) =>
    isCleanupDue({
      head: 1000,
      prunedBefore: 500,
      cleanedSeq: 500,
      unfinished: false,
      ageMs: 0,
      ...s,
    });
  const { commits, minIntervalMs, maxIntervalMs, idleIntervalMs, resumeMs } =
    CLEANUP_TRIGGERS;

  test("after many changes, but not every few minutes", () => {
    expect(status({ ageMs: minIntervalMs })).toBe(true);
    expect(status({ ageMs: minIntervalMs - 1 })).toBe(false);
    const head = 500 + commits - 1;
    expect(status({ head, ageMs: maxIntervalMs - 1 })).toBe(false);
  });

  test("after a day with any change, and after a week without", () => {
    expect(status({ head: 501, ageMs: maxIntervalMs })).toBe(true);
    expect(status({ head: 500, ageMs: maxIntervalMs })).toBe(false);
    expect(status({ head: 500, ageMs: idleIntervalMs })).toBe(true);
  });

  test("never for an empty vault; hours later if one was interrupted", () => {
    expect(status({ head: 0, cleanedSeq: 0, ageMs: 1e12 })).toBe(false);
    expect(status({ unfinished: true, ageMs: resumeMs - 1 })).toBe(false);
    expect(status({ unfinished: true, ageMs: resumeMs })).toBe(true);
  });

  test("so rarely that the Free plan's daily row writes are not used up", () => {
    const rows =
      CLEANUP_LIMITS.pruneRequests * 1000 + CLEANUP_LIMITS.chunks * 4;
    expect(rows * ((24 * HOUR) / resumeMs)).toBeLessThan(100_000);
  });
});
