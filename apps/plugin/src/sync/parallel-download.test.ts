// Downloading several files at once during a pull (card #33): one limit on
// requests and one on memory across all files, files finishing in any order,
// and failures and stops partway. The server here is a Worker without the
// batch route, so every chunk is a request of its own. See
// batch-download.test.ts for batches.

import { beforeEach, describe, expect, test } from "bun:test";
import {
  CHUNK_SIZE,
  deriveVaultSubkeys,
  generateVaultKey,
  type VaultSubkeys,
} from "@privatesync/crypto";
import { NetworkError, requestUrlTransport } from "../transport.ts";
import type { ApiClient } from "./api.ts";
import { downloadBytes } from "./assemble.ts";
import { sha256Hex } from "./codec.ts";
import { conflictCopyPath, keepBothResolver } from "./conflict.ts";
import { HttpApiClient, type HttpRequest } from "./http-api.ts";
import { MemoryIndexStore } from "./index-store.ts";
import { ProgressMeter } from "./progress.ts";
import { TestDevice, type TestDeviceOptions } from "./testing/device.ts";
import { FakeServer } from "./testing/fake-server.ts";
import { ManualClock } from "./testing/manual-clock.ts";
import type { IndexBatch } from "./types.ts";

const vaultId = "vault_0123456789";
const MiB = 1024 * 1024;
let keys: VaultSubkeys;
let clock: ManualClock;
let server: FakeServer;

beforeEach(() => {
  keys = deriveVaultSubkeys(generateVaultKey());
  clock = new ManualClock();
  server = new FakeServer(clock);
  server.hasBatchRoute = false;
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

/** `size` bytes that share no chunk with those of another `seed`. */
function distinctBytes(size: number, seed: number): Uint8Array {
  const data = new Uint8Array(size);
  const words = new Uint32Array(data.buffer, 0, Math.floor(size / 4));
  for (let i = 0; i < words.length; i++) {
    words[i] = Math.imul(i + seed * 0x1000000, 2654435761);
  }
  return data;
}

/** Device A holding `files`, synced. */
async function source(files: Record<string, string | Uint8Array>) {
  const a = await device("device-A0000");
  for (const [path, data] of Object.entries(files)) {
    if (typeof data === "string") await a.write(path, data);
    else await a.vault.write(path, data);
  }
  await a.sync();
  return a;
}

const notes = (n: number) =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [`dir${i % 7}/n${i}.md`, `note ${i}`]),
  );

const ticks = () => new Promise<void>((r) => setTimeout(r, 0));

/** An API that runs `before` ahead of each chunk download, and counts them. */
function watched(
  deviceId: string,
  before: (id: string, call: number) => Promise<void>,
) {
  const inner = server.client(deviceId);
  const stats = { inflight: 0, max: 0, calls: 0 };
  const api: ApiClient = {
    ...inner,
    getChunk: async (v, id) => {
      stats.max = Math.max(stats.max, ++stats.inflight);
      try {
        await before(id, ++stats.calls);
        return await inner.getChunk(v, id);
      } finally {
        stats.inflight--;
      }
    },
  };
  return { api, stats };
}

describe("requests in flight", () => {
  test("reach 8 across notes and a large file, never more, and progress counts them", async () => {
    const big = distinctBytes(3 * CHUNK_SIZE + 10, 1);
    const a = await source({
      ...notes(20),
      "big.bin": big,
      ...Object.fromEntries(
        Object.entries(notes(40)).map(([p, t]) => [`z/${p}`, `z ${t}`]),
      ),
    });
    const { api, stats } = watched("device-B0000", ticks);
    const meter = new ProgressMeter({ clock });
    const b = await device("device-B0000", { api: meter.api(api) });
    await b.sync();
    expect(stats.max).toBe(8);
    expect(stats.calls).toBe(64);
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
    expect(b.engine.pendingPaths).toEqual([]);
    expect(meter.snapshot().chunksDownloaded).toBe(64);
  });

  test("a single large file has 3", async () => {
    await source({ "big.bin": distinctBytes(4 * CHUNK_SIZE, 1) });
    const { api, stats } = watched("device-B0000", ticks);
    const b = await device("device-B0000", { api });
    await b.sync();
    expect(stats.max).toBe(3);
    expect(stats.calls).toBe(4);
  });
});

describe("memory", () => {
  test("several large files share 32 MiB, and one that needs more runs alone", async () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 3; i++) {
      files[`a${i}.bin`] = distinctBytes(5 * MiB, i + 1);
    }
    files["huge.bin"] = distinctBytes(20 * MiB, 50);
    for (let i = 0; i < 3; i++) {
      files[`b${i}.bin`] = distinctBytes(3 * MiB, i + 10);
    }
    const a = await source(files);
    /** The file each chunk belongs to. */
    const owner = new Map<string, string>();
    for (const path of Object.keys(files)) {
      for (const id of a.engine.record(path)!.syncedChunks) owner.set(id, path);
    }

    // What the device holds: every file from its first request until it is
    // written, and the encrypted chunks in flight.
    const open = new Set<string>();
    let inflight = 0;
    let most = 0;
    let mostFiles = 0;
    const alone: boolean[] = [];
    const inner = server.client("device-B0000");
    const api: ApiClient = {
      ...inner,
      getChunk: async (v, id) => {
        const path = owner.get(id)!;
        open.add(path);
        const { length } = await inner.getChunk(v, id);
        inflight += length;
        let held = inflight;
        for (const p of open) held += files[p]!.length;
        if (!open.has("huge.bin")) most = Math.max(most, held);
        else alone.push(open.size === 1);
        mostFiles = Math.max(mostFiles, open.size);
        await ticks();
        inflight -= length;
        return inner.getChunk(v, id);
      },
    };
    const b = await device("device-B0000", { api });
    b.vault.on((e) => {
      if (e.type === "change") open.delete(e.path);
    });
    await b.sync();
    expect(most).toBeLessThanOrEqual(32 * MiB);
    expect(most).toBeGreaterThan(16 * MiB);
    expect(mostFiles).toBeGreaterThanOrEqual(3);
    expect(alone).toEqual(Array(5).fill(true));
    for (const [path, data] of Object.entries(files)) {
      expect(sha256Hex(await b.vault.read(path))).toBe(sha256Hex(data));
    }
    // The estimate covers what was measured, and is not far above it.
    const one = downloadBytes({ chunks: ["x"], size: 3 * MiB });
    expect(one).toBeGreaterThan(3 * MiB * 2);
    expect(one).toBeLessThan(3 * MiB * 2.2);
  }, 30_000);

  test("files that all need more than the limit go one by one", async () => {
    const a = await source(notes(12));
    const { api, stats } = watched("device-B0000", ticks);
    const b = await device("device-B0000", { api, maxDownloadBytes: 1 });
    await b.sync();
    expect(stats.max).toBe(1);
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
  });
});

describe("a failure partway", () => {
  test("keeps the files in flight, stops there, and a retry gets the rest", async () => {
    const a = await source(notes(100));
    let failAt = 30;
    let failed = false;
    let startedAfter = 0;
    const { api, stats } = watched("device-B0000", async (_, call) => {
      if (failed) startedAfter++;
      // The failing request is quicker than the ones around it.
      if (call === failAt) {
        failed = true;
        throw new Error("offline");
      }
      await ticks();
      await ticks();
    });
    const index = new MemoryIndexStore();
    const b = await device("device-B0000", { api, index });
    await expect(b.engine.pull()).rejects.toThrow("offline");
    expect(stats.inflight).toBe(0);
    // At most the ones next in line for the slots that came free.
    expect(startedAfter).toBeLessThan(8);
    expect(stats.calls).toBeLessThan(45);
    // Every download but the failed one was applied and saved.
    const written = Object.keys(b.vault.snapshot());
    expect(written).toHaveLength(stats.calls - 1);
    const stored = await index.load();
    expect(stored.files.map((f) => f.path).sort()).toEqual(written.sort());
    expect(stored.state.lastSeq).toBe(0);

    await ticks();
    expect(Object.keys(b.vault.snapshot())).toHaveLength(written.length);

    failAt = 0;
    failed = false;
    const before = stats.calls;
    await b.sync();
    expect(stats.calls - before).toBe(100 - written.length);
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
    expect(b.engine.lastSeq).toBe(1);
    expect(b.conflicts()).toEqual([]);
    expect(b.engine.pendingPaths).toEqual([]);
  });

  test("a file that never downloads does not hold back the others for good", async () => {
    const a = await source(notes(40));
    const bad = a.engine.record("dir0/n0.md")!.syncedChunks[0];
    const { api } = watched("device-B0000", async (id) => {
      await ticks();
      if (id === bad) throw new Error("chunk is gone");
    });
    const b = await device("device-B0000", { api });
    for (let i = 0; i < 10; i++) {
      await expect(b.engine.pull()).rejects.toThrow("chunk is gone");
      expect(b.engine.lastSeq).toBe(0);
    }
    const { "dir0/n0.md": _, ...rest } = a.vault.snapshot();
    expect(b.vault.snapshot()).toEqual(rest);
  });

  test("a request that hangs times out, and the other files are kept", async () => {
    const a = await source(notes(8));
    const http = server.transport();
    let hang = true;
    const transport = requestUrlTransport(
      (async (req: HttpRequest) => {
        if (hang && req.url.includes("/chunks/")) {
          hang = false;
          await new Promise(() => {});
        }
        const { status, body } = await http(req);
        return { status, arrayBuffer: body.slice().buffer };
      }) as never,
      { clock },
    );
    const b = await device("device-B0000", {
      api: new HttpApiClient({
        baseUrl: "https://sync.test",
        deviceToken: "device-B0000",
        transport,
      }),
    });
    const pulled = b.engine.pull().then(
      () => null,
      (e: unknown) => e,
    );
    while (Object.keys(b.vault.snapshot()).length < 7) await ticks();
    await clock.advance(10 * 60_000);
    expect(await pulled).toBeInstanceOf(NetworkError);
    expect(Object.keys(b.vault.snapshot())).toHaveLength(7);
    await b.sync();
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
  });
});

describe("closing the engine during a pull", () => {
  test("nothing is written or requested afterwards, and a new engine finishes", async () => {
    const a = await source(notes(60));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let full!: () => void;
    const saturated = new Promise<void>((r) => (full = r));
    const { api, stats } = watched("device-B0000", async (_, call) => {
      if (call <= 20) return;
      if (call === 28) full();
      await gate;
    });
    const index = new MemoryIndexStore();
    const b = await device("device-B0000", { api, index });
    const pulled = b.engine.pull();
    await saturated;
    while (Object.keys(b.vault.snapshot()).length < 20) await ticks();
    b.engine.close();
    release();
    await expect(pulled).rejects.toThrow("stopped");
    await b.engine.idle();
    expect(stats).toMatchObject({ calls: 28, inflight: 0 });
    expect(Object.keys(b.vault.snapshot())).toHaveLength(20);
    expect((await index.load()).files).toHaveLength(20);

    const again = await device("device-B0000", { vault: b.vault, index });
    await again.sync();
    expect(again.vault.snapshot()).toEqual(a.vault.snapshot());
    expect(again.conflicts()).toEqual([]);
  });

  test("a pull that is still planning applies nothing", async () => {
    const a = await source({ "a.md": "A", "b.md": "B" });
    const b = await device("device-B0000");
    await b.sync();
    await a.vault.delete("a.md");
    await a.write("b.md", "B2");
    await a.sync();
    const pulled = b.engine.pull();
    b.engine.close();
    await expect(pulled).rejects.toThrow("stopped");
    expect(b.vault.snapshot()).toEqual({ "a.md": "A", "b.md": "B" });
  });
});

describe("files that finish in any order", () => {
  /** Lets waiting downloads go one at a time, the latest first. */
  function newestFirst(deviceId: string) {
    const waiting: (() => void)[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const next = () => {
      waiting.pop()?.();
      timer = waiting.length > 0 ? setTimeout(next, 0) : null;
    };
    return watched(deviceId, () => {
      timer ??= setTimeout(next, 0);
      return new Promise<void>((r) => waiting.push(r));
    });
  }

  test("every index save holds only files that are in place", async () => {
    const a = await source(notes(150));
    const { api } = newestFirst("device-B0000");
    const index = new MemoryIndexStore();
    const b = await device("device-B0000", { api, index });
    const order: string[] = [];
    b.vault.on((e) => {
      if (e.type === "change") order.push(e.path);
    });
    const saves: number[] = [];
    const write = index.write.bind(index);
    index.write = async (batch: IndexBatch) => {
      await write(batch);
      if (!batch.state) return;
      const stored = await index.load();
      const files = b.vault.snapshot();
      for (const f of stored.files) {
        const text = new TextEncoder().encode(files[f.path]);
        expect(f.syncedSha256).toBe(sha256Hex(text));
      }
      // The seq moves only with the last save.
      expect(stored.state.lastSeq).toBe(stored.files.length < 150 ? 0 : 1);
      saves.push(stored.files.length);
    };
    await b.engine.pull();
    expect(saves).toEqual([32, 64, 96, 128, 150]);
    expect(order).not.toEqual(Object.keys(notes(150)));
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
  });

  test("conflict copies resolved together keep every version", async () => {
    const paths = Array.from({ length: 10 }, (_, i) => `n${i}.md`);
    const base = Object.fromEntries(paths.map((p) => [p, `base ${p}`]));
    const a = await source(base);
    const { api } = newestFirst("device-B0000");
    const b = await device("device-B0000", {
      api,
      conflictResolver: keepBothResolver,
    });
    await b.sync();
    const expected: string[] = [];
    for (const p of paths) {
      // A also has a file with the name the conflict copy would get.
      const taken = conflictCopyPath(p, "device-A0000", clock.now());
      await a.write(p, `from a ${p}`);
      await a.write(taken, `a's own ${p}`);
      await b.write(p, `from b ${p}`);
      expected.push(`from a ${p}`, `a's own ${p}`, `from b ${p}`);
    }
    await a.sync();
    await b.sync();
    expect(Object.values(b.vault.snapshot()).sort()).toEqual(expected.sort());
    await a.sync();
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });

  test("vault writes never overlap", async () => {
    await source(notes(40));
    const { api } = watched("device-B0000", ticks);
    const b = await device("device-B0000", { api });
    let writing = 0;
    let most = 0;
    const write = b.vault.writeIfUnchanged.bind(b.vault);
    b.vault.writeIfUnchanged = async (...args) => {
      most = Math.max(most, ++writing);
      await ticks();
      try {
        return await write(...args);
      } finally {
        writing--;
      }
    };
    await b.sync();
    expect(most).toBe(1);
  });
});
