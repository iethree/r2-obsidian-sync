// Pulls that fetch many small files in one request (card #34). The server
// answers after a delay, as a real one does: without one, each request ends
// before the next file asks for its chunk.

import { beforeEach, describe, expect, test } from "bun:test";
import {
  CHUNK_SIZE,
  deriveVaultSubkeys,
  generateVaultKey,
  type VaultSubkeys,
} from "@privatesync/crypto";
import { MAX_BATCH_BYTES, MAX_BATCH_IDS } from "@privatesync/protocol";
import { NetworkError, requestUrlTransport } from "../transport.ts";
import { type ApiClient, ApiError } from "./api.ts";
import { HttpApiClient, type HttpRequest } from "./http-api.ts";
import { MemoryIndexStore } from "./index-store.ts";
import { ProgressMeter } from "./progress.ts";
import { TestDevice, type TestDeviceOptions } from "./testing/device.ts";
import { FakeServer } from "./testing/fake-server.ts";
import { ManualClock } from "./testing/manual-clock.ts";

const vaultId = "vault_0123456789";
const MiB = 1024 * 1024;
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

/** `size` bytes that share no chunk with those of another `seed`. */
function distinctBytes(size: number, seed: number): Uint8Array {
  const data = new Uint8Array(size);
  const words = new Uint32Array(data.buffer, 0, Math.floor(size / 4));
  for (let i = 0; i < words.length; i++) {
    words[i] = Math.imul(i + seed * 0x1000000, 2654435761);
  }
  return data;
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** An API whose chunk downloads take `ms`, and what they were. */
function slow(
  deviceId: string,
  ms = 5,
  before: (ids: string[], call: number) => void | Promise<void> = () => {},
) {
  const inner = server.client(deviceId);
  const stats = { inflight: 0, max: 0, calls: [] as string[][] };
  const run = async <T>(ids: string[], request: () => Promise<T>) => {
    stats.calls.push(ids);
    const call = stats.calls.length;
    stats.max = Math.max(stats.max, ++stats.inflight);
    try {
      await delay(ms);
      await before(ids, call);
      return await request();
    } finally {
      stats.inflight--;
    }
  };
  const api: ApiClient = {
    ...inner,
    getChunk: (v, id) => run([id], () => inner.getChunk(v, id)),
    getChunks: (v, ids) => run(ids, () => inner.getChunks(v, ids)),
  };
  return { api, stats };
}

const chunkOf = (a: TestDevice, path: string) =>
  a.engine.record(path)!.syncedChunks[0]!;

describe("requests", () => {
  test("300 notes take a handful, and progress counts the notes", async () => {
    const a = await source(notes(300));
    const { api, stats } = slow("device-B0000", 20);
    const meter = new ProgressMeter({ clock });
    const b = await device("device-B0000", { api: meter.api(api) });
    await b.sync();
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
    expect(b.engine.pendingPaths).toEqual([]);
    // One alone, six full batches and the rest, if the machine is quick.
    expect(stats.calls.length).toBeGreaterThanOrEqual(8);
    expect(stats.calls.length).toBeLessThanOrEqual(16);
    expect(stats.max).toBeLessThanOrEqual(8);
    for (const ids of stats.calls) {
      expect(ids.length).toBeLessThanOrEqual(MAX_BATCH_IDS);
    }
    expect(new Set(stats.calls.flat()).size).toBe(300);
    expect(stats.calls.flat()).toHaveLength(300);
    expect(meter.snapshot().chunksDownloaded).toBe(300);
  });

  test("one note takes one, on the single-chunk route", async () => {
    await source(notes(1));
    const b = await device("device-B0000", { api: slow("device-B0000").api });
    await b.sync();
    expect(server.stats).toMatchObject({ getChunk: 1, getChunks: 0 });
  });

  test("large chunks keep their own, small ones share", async () => {
    const big = distinctBytes(CHUNK_SIZE + 10, 1);
    const a = await source({ ...notes(30), "big.bin": big, "z.md": "z" });
    const { api, stats } = slow("device-B0000", 20);
    const b = await device("device-B0000", { api });
    await b.sync();
    expect(await b.vault.read("big.bin")).toEqual(big);
    const [first, last] = a.engine.record("big.bin")!.syncedChunks;
    expect(stats.calls).toContainEqual([first!]);
    // The end of a large file is a small chunk like any other.
    expect(server.batches.some((ids) => ids.includes(last!))).toBe(true);
    expect(stats.calls.length).toBeLessThan(10);
  });

  test("two files with the same content get it from one chunk", async () => {
    const a = await source({ ...notes(20), "x.md": "same", "y.md": "same" });
    const { api } = slow("device-B0000", 20);
    const b = await device("device-B0000", { api });
    await b.sync();
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
  });
});

describe("memory", () => {
  test("files and batch responses stay within 32 MiB, and nothing is left out", async () => {
    const files: Record<string, Uint8Array> = {};
    for (let i = 0; i < 250; i++) {
      files[`f${i}.bin`] = distinctBytes(180 * 1024, i + 1);
    }
    const a = await source(files);
    const owner = new Map(
      Object.keys(files).map((path) => [chunkOf(a, path), path]),
    );
    // Every file from its request until it is written, and the responses.
    const open = new Set<string>();
    let responses = 0;
    let most = 0;
    const inner = server.client("device-B0000");
    const held = async <T>(ids: string[], bytes: (r: T) => number, r: T) => {
      for (const id of ids) open.add(owner.get(id)!);
      const size = bytes(r);
      expect(size).toBeLessThanOrEqual(MAX_BATCH_BYTES);
      responses += size;
      most = Math.max(most, responses + open.size * 180 * 1024);
      await delay(1);
      responses -= size;
      return r;
    };
    const api: ApiClient = {
      ...inner,
      getChunk: async (v, id) =>
        held([id], (r) => r.length, await inner.getChunk(v, id)),
      getChunks: async (v, ids) => {
        const batch = await inner.getChunks(v, ids);
        expect(batch.leftOut).toEqual([]);
        const sum = () =>
          [...batch.chunks.values()].reduce((n, c) => n + c.length, 0);
        return held(ids, sum, batch);
      },
    };
    const b = await device("device-B0000", { api });
    b.vault.on((e) => {
      if (e.type === "change") open.delete(e.path);
    });
    await b.sync();
    expect(await b.vault.list()).toHaveLength(250);
    expect(most).toBeLessThanOrEqual(32 * MiB);
    expect(most).toBeGreaterThan(8 * MiB);
    expect(server.batches.length).toBeGreaterThan(0);
  }, 30_000);

  test.each([1, 1000, 5000])(
    "a pull with room for %d bytes does not get stuck",
    async (maxDownloadBytes) => {
      const a = await source(notes(60));
      const { api } = slow("device-B0000", 1);
      const b = await device("device-B0000", { api, maxDownloadBytes });
      await b.sync();
      expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
    },
  );
});

describe("a bad chunk fails its own file only", () => {
  const bad = "dir3/n10.md";

  test.each([
    ["missing", { status: 404, code: "not_found" }],
    ["corrupt", { name: "DecryptionError" }],
    ["empty", { name: "DecryptionError" }],
    ["another file's", { name: "DecryptionError" }],
  ])("%s", async (kind, error) => {
    const a = await source(notes(40));
    const id = chunkOf(a, bad);
    const good = server.getChunk(vaultId, id);
    if (kind === "missing") server.loseChunk(vaultId, id);
    else {
      const bytes = good.slice();
      bytes[40]! ^= 1;
      const other = server.getChunk(vaultId, chunkOf(a, "dir0/n0.md"));
      server.corruptChunk(
        vaultId,
        id,
        kind === "corrupt"
          ? bytes
          : kind === "empty"
            ? new Uint8Array()
            : other,
      );
    }
    const { api } = slow("device-B0000", 20);
    const b = await device("device-B0000", { api });
    await expect(b.engine.pull()).rejects.toMatchObject(error);
    expect(server.batches.some((ids) => ids.includes(id))).toBe(true);
    const { [bad]: _, ...rest } = a.vault.snapshot();
    // Whatever had not started yet comes with the next pull.
    await expect(b.engine.pull()).rejects.toMatchObject(error);
    expect(b.vault.snapshot()).toEqual(rest);
    expect(b.engine.lastSeq).toBe(0);

    server.corruptChunk(vaultId, id, good);
    await b.sync();
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
  });
});

describe("a failure or a stop partway", () => {
  test("a failed batch keeps the files of the others, and a retry gets the rest", async () => {
    const a = await source(notes(300));
    let fail = true;
    const { api, stats } = slow("device-B0000", 10, (_, call) => {
      if (fail && call === 3) throw new Error("offline");
    });
    const index = new MemoryIndexStore();
    const b = await device("device-B0000", { api, index });
    await expect(b.engine.pull()).rejects.toThrow("offline");
    expect(stats.inflight).toBe(0);
    const written = Object.keys(b.vault.snapshot()).length;
    expect(written).toBe(stats.calls.flat().length - stats.calls[2]!.length);
    expect(written).toBeGreaterThan(0);
    expect((await index.load()).files).toHaveLength(written);

    fail = false;
    stats.calls.length = 0;
    await b.sync();
    expect(stats.calls.flat()).toHaveLength(300 - written);
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
    expect(b.conflicts()).toEqual([]);
  });

  test("closing the engine writes and requests nothing afterwards", async () => {
    const a = await source(notes(300));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let two!: () => void;
    const started = new Promise<void>((r) => (two = r));
    const { api, stats } = slow("device-B0000", 1, (_, call) => {
      if (call === 2) two();
      return gate;
    });
    const index = new MemoryIndexStore();
    const b = await device("device-B0000", { api, index });
    const pulled = b.engine.pull();
    await started;
    b.engine.close();
    const calls = stats.calls.length;
    release();
    await expect(pulled).rejects.toThrow("stopped");
    expect(stats.calls).toHaveLength(calls);
    expect(stats.inflight).toBe(0);
    expect(b.vault.snapshot()).toEqual({});

    const again = await device("device-B0000", { vault: b.vault, index });
    await again.sync();
    expect(again.vault.snapshot()).toEqual(a.vault.snapshot());
  });
});

describe("over HTTP", () => {
  /** An HttpApiClient on Obsidian's transport, with `serve` in between. */
  function httpApi(serve: (req: HttpRequest) => Promise<void> | void) {
    const http = server.transport();
    const transport = requestUrlTransport(
      (async (req: HttpRequest) => {
        await delay(5);
        await serve(req);
        const { status, body } = await http(req);
        return { status, arrayBuffer: body.slice().buffer };
      }) as never,
      { clock },
    );
    return new HttpApiClient({
      baseUrl: "https://sync.test",
      deviceToken: "device-B0000",
      transport,
    });
  }

  test("batches work, and one that hangs times out", async () => {
    const a = await source(notes(100));
    let hung: (() => void) | null = null;
    const hanging = new Promise<void>((r) => (hung = r));
    const api = httpApi(async (req) => {
      if (!hung || !req.url.endsWith("/chunks/batch")) return;
      hung();
      hung = null;
      await new Promise(() => {});
    });
    const b = await device("device-B0000", { api });
    const pulled = b.engine.pull().catch((e: unknown) => e);
    await hanging;
    await delay(50);
    // 30 s, and the time for a full response at 32 KiB/s.
    await clock.advance(93_000);
    expect(await Promise.race([pulled, delay(20)])).toBeUndefined();
    await clock.advance(2_000);
    expect(await pulled).toBeInstanceOf(NetworkError);
    await b.sync();
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
  });

  test.each([404, 405])(
    "an old Worker's %d means single requests from then on",
    async (status) => {
      const a = await source(notes(60));
      let refused = 0;
      const inner = httpApi(() => {});
      const api: ApiClient = {
        ...server.client("device-B0000"),
        getChunk: (v, id) => inner.getChunk(v, id),
        getChunks: async () => {
          refused++;
          await delay(5);
          throw new ApiError(status, "not_found", "no route");
        },
      };
      const b = await device("device-B0000", { api });
      await b.sync();
      expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
      // Only the batches in flight before the first answer.
      expect(refused).toBeGreaterThan(0);
      expect(refused).toBeLessThanOrEqual(2);
      const before = refused;
      for (let i = 0; i < 30; i++) await a.write(`more${i}.md`, `more ${i}`);
      await a.sync();
      await b.sync();
      expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
      expect(refused).toBe(before);
      expect(server.stats.chunksSent).toBe(90);
    },
  );
});

describe("conflicts during a batched pull", () => {
  test("a merge that downloads its base finishes among many notes", async () => {
    const lines = "one\ntwo\nthree\nfour\nfive\n";
    const a = await source({ "a.md": lines, ...notes(5) });
    const { api } = slow("device-B0000", 5);
    const b = await device("device-B0000", { api });
    await b.sync();
    await b.write("a.md", lines.replace("five", "FIVE"));
    await a.write("a.md", lines.replace("one", "ONE"));
    for (let i = 0; i < 200; i++) await a.write(`new/${i}.md`, `new ${i}`);
    await a.sync();
    await b.sync();
    await a.sync();
    expect(b.vault.text("a.md")).toBe("ONE\ntwo\nthree\nfour\nFIVE\n");
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });
});
