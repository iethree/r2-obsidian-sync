// Memory on mobile (plan §6.6): pushing a large attachment holds the file
// once (Obsidian's mobile adapter has no ranged read) plus at most one
// encrypted chunk per upload slot; pulling it assembles the chunks in place.

import { beforeEach, describe, expect, test } from "bun:test";
import { heapStats } from "bun:jsc";
import {
  CHUNK_SIZE,
  deriveVaultSubkeys,
  encryptChunk,
  generateVaultKey,
  splitIntoChunks,
  type VaultSubkeys,
} from "@privatesync/crypto";
import type { ApiClient } from "./api.ts";
import { downloadChunks } from "./assemble.ts";
import { ApiChunkSource } from "./chunk-source.ts";
import { sha256Hex } from "./codec.ts";
import { SyncEngine } from "./engine.ts";
import { IntegrityError } from "./errors.ts";
import { MemoryIndexStore } from "./index-store.ts";
import { FakeServer } from "./testing/fake-server.ts";
import { ManualClock } from "./testing/manual-clock.ts";
import { MemoryVault } from "./testing/memory-vault.ts";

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

/** Bytes held in ArrayBuffers, after a full GC. */
function bufferBytes(): number {
  Bun.gc(true);
  return heapStats().extraMemorySize;
}

/** `size` bytes in which no two 4-byte words, so no two chunks, repeat. */
function distinctBytes(size: number): Uint8Array {
  const data = new Uint8Array(size);
  const words = new Uint32Array(data.buffer, 0, Math.floor(size / 4));
  for (let i = 0; i < words.length; i++) words[i] = i * 2654435761;
  return data;
}

/**
 * Wraps an API so calls of one method wait at a gate once `slots` of them
 * are in flight, and records the most in flight at once.
 */
function gated<K extends "putChunk" | "getChunk">(
  base: ApiClient,
  method: K,
  slots: number,
) {
  let inflight = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let saturated!: () => void;
  const full = new Promise<void>((r) => (saturated = r));
  const stats = { maxInflight: 0, calls: 0, maxBody: 0 };
  const call = (base[method] as (...a: unknown[]) => Promise<unknown>).bind(
    base,
  );
  const api: ApiClient = {
    ...base,
    [method]: async (...args: unknown[]) => {
      inflight++;
      stats.calls++;
      stats.maxInflight = Math.max(stats.maxInflight, inflight);
      if (method === "putChunk") {
        stats.maxBody = Math.max(stats.maxBody, (args[2] as Uint8Array).length);
      }
      if (inflight === slots) saturated();
      await gate;
      try {
        return await call(...args);
      } finally {
        inflight--;
      }
    },
  };
  return { api, stats, full, release };
}

describe("a large attachment", () => {
  test("push holds the file plus one encrypted chunk per upload slot; pull gets it back intact", async () => {
    const size = 12 * CHUNK_SIZE - 12345; // 48 MiB, 12 chunks.
    const path = "attachments/video.mp4";
    // Kept referenced to the end, so no large buffer is garbage when the
    // baseline is taken: JSC's GC may keep one alive for a while.
    const original = distinctBytes(size);
    const sha256 = sha256Hex(original);
    const vaultA = new MemoryVault(clock);
    await vaultA.write(path, original);

    const up = gated(server.client("device-A0000"), "putChunk", 3);
    const a = await SyncEngine.open({
      vaultId,
      deviceId: "device-A0000",
      keys,
      vault: vaultA,
      api: up.api,
      index: new MemoryIndexStore(),
      clock,
      concurrency: 3,
    });
    // Queue the file without reading it, so the push's read is the only one.
    await a.notifyChange(path);

    // The original and the vault's copy are in the baseline.
    const before = bufferBytes();
    const pushed = a.flush();
    await up.full;
    const during = bufferBytes() - before;
    up.release();
    await pushed;

    // The read copy of the file, three envelopes, and slack for small
    // allocations. Encrypting every chunk up front would add 9 more.
    const bound = size + 3 * (CHUNK_SIZE + 1024) + 6 * MiB;
    expect(during).toBeLessThan(bound);
    expect(during).toBeGreaterThan(size); // The measurement sees the file.
    expect(up.stats.maxInflight).toBe(3);
    expect(up.stats.calls).toBe(12);
    expect(up.stats.maxBody).toBeLessThanOrEqual(CHUNK_SIZE + 1024);
    expect(server.head(vaultId)).toBe(1);

    const down = gated(server.client("device-B0000"), "getChunk", 3);
    const vaultB = new MemoryVault(clock);
    const b = await SyncEngine.open({
      vaultId,
      deviceId: "device-B0000",
      keys,
      vault: vaultB,
      api: down.api,
      index: new MemoryIndexStore(),
      clock,
    });
    const pulled = b.pull();
    await down.full;
    down.release();
    await pulled;
    expect(down.stats.maxInflight).toBe(3);
    const got = await vaultB.read(path);
    expect(got.length).toBe(size);
    expect(sha256Hex(got)).toBe(sha256);
    expect(got).toEqual(original);
  }, 60_000);
});

describe("downloadChunks", () => {
  async function stored(data: Uint8Array): Promise<string[]> {
    const ids: string[] = [];
    for (const piece of splitIntoChunks(data)) {
      const { id, envelope } = encryptChunk(keys, vaultId, piece);
      server.putChunk(vaultId, id, envelope);
      ids.push(id);
    }
    return ids;
  }
  const ctx = () => ({
    chunks: new ApiChunkSource(server.client("device-A0000"), vaultId, 8),
    keys,
    vaultId,
  });

  test("joins chunks in order, and an empty file has none", async () => {
    const data = distinctBytes(2 * CHUNK_SIZE + 5);
    const chunks = await stored(data);
    const out = await downloadChunks(ctx(), { chunks, size: data.length });
    expect(out).toEqual(data);
    expect(out.byteOffset).toBe(0);
    expect(out.buffer.byteLength).toBe(data.length);
    expect(await downloadChunks(ctx(), { chunks: [], size: 0 })).toEqual(
      new Uint8Array(0),
    );
  });

  test("a size the chunks cannot hold, or a short middle chunk, is an IntegrityError", async () => {
    const data = distinctBytes(CHUNK_SIZE + 5);
    const chunks = await stored(data);
    for (const size of [-1, 0, CHUNK_SIZE, 2 * CHUNK_SIZE + 1, 1.5]) {
      await expect(downloadChunks(ctx(), { chunks, size })).rejects.toThrow(
        IntegrityError,
      );
    }
    await expect(
      downloadChunks(ctx(), { chunks: [], size: 1 }),
    ).rejects.toThrow(IntegrityError);
    // The short chunk first: right total, wrong layout.
    const swapped = [chunks[1]!, chunks[0]!];
    await expect(
      downloadChunks(ctx(), { chunks: swapped, size: data.length }),
    ).rejects.toThrow(IntegrityError);
  });
});
