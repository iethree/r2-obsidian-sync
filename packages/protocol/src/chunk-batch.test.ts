import { describe, expect, test } from "bun:test";
import { ChunkBatchRequest } from "./api.ts";
import {
  BATCH_CHUNK_OVERHEAD,
  type ChunkBatch,
  decodeChunkBatch,
  encodeChunkBatch,
} from "./chunk-batch.ts";
import { MAX_BATCH_BYTES, MAX_BATCH_IDS } from "./constants.ts";
import { accepts, chunkA, chunkB, rejects } from "./fixtures.test-helpers.ts";

const chunkC = "c".repeat(52);
const chunkD = "d".repeat(52);
const ids = [chunkA, chunkB, chunkC, chunkD];

const batch = (o: Partial<ChunkBatch> = {}): ChunkBatch => ({
  chunks: new Map(),
  missing: [],
  leftOut: [],
  ...o,
});
const mixed = batch({
  chunks: new Map([
    [chunkA, Uint8Array.of(1, 2, 3)],
    [chunkB, new Uint8Array()],
  ]),
  missing: [chunkC],
  leftOut: [chunkD],
});

test("a request has 1 to MAX_BATCH_IDS IDs", () => {
  accepts(ChunkBatchRequest, { ids: [chunkA] });
  accepts(ChunkBatchRequest, { ids: Array(MAX_BATCH_IDS).fill(chunkA) });
  rejects(ChunkBatchRequest, { ids: [] });
  rejects(ChunkBatchRequest, { ids: Array(MAX_BATCH_IDS + 1).fill(chunkA) });
  rejects(ChunkBatchRequest, { ids: ["../../secret"] });
});

describe("the response", () => {
  test("keeps chunks, missing and left-out IDs apart", () => {
    const body = encodeChunkBatch(mixed);
    expect(body.length).toBe(2 * BATCH_CHUNK_OVERHEAD + 3 + 2 * 53);
    expect(decodeChunkBatch(body, ids)).toEqual(mixed);
  });

  test("has the documented bytes", () => {
    const body = encodeChunkBatch(
      batch({ chunks: new Map([[chunkA, Uint8Array.of(7, 8)]]) }),
    );
    expect([...body]).toEqual([1, ...Array(52).fill(97), 0, 0, 0, 2, 7, 8]);
  });

  test("decodes from a view into a larger buffer", () => {
    const body = encodeChunkBatch(mixed);
    const larger = new Uint8Array(body.length + 20).fill(255);
    larger.set(body, 7);
    const view = larger.subarray(7, 7 + body.length);
    expect(decodeChunkBatch(view, ids)).toEqual(mixed);
  });

  test("cut off anywhere is refused", () => {
    const body = encodeChunkBatch(mixed);
    for (let n = 0; n < body.length; n++) {
      expect(() => decodeChunkBatch(body.subarray(0, n), ids)).toThrow();
    }
  });

  test("with an ID twice, or one not asked for, is refused", () => {
    const twice = [
      batch({ missing: [chunkA, chunkA] }),
      batch({ chunks: mixed.chunks, leftOut: [chunkA] }),
    ];
    for (const b of twice) {
      expect(() => decodeChunkBatch(encodeChunkBatch(b), ids)).toThrow("twice");
    }
    expect(() => decodeChunkBatch(encodeChunkBatch(mixed), [chunkA])).toThrow(
      "not asked for",
    );
  });

  test("without a record for every ID is refused", () => {
    const body = encodeChunkBatch(batch({ missing: [chunkA] }));
    expect(() => decodeChunkBatch(body, [chunkA, chunkB])).toThrow("lacks 1");
    expect(() => decodeChunkBatch(new Uint8Array(), [chunkA])).toThrow("lacks");
  });

  test("with a length past its end or over the limit is refused", () => {
    const one = batch({ chunks: new Map([[chunkA, Uint8Array.of(1)]]) });
    const body = encodeChunkBatch(one);
    new DataView(body.buffer).setUint32(53, 2);
    expect(() => decodeChunkBatch(body, [chunkA])).toThrow("cut off");
    new DataView(body.buffer).setUint32(53, 0xffffffff);
    expect(() => decodeChunkBatch(body, [chunkA])).toThrow("too large");

    const half = new Uint8Array(MAX_BATCH_BYTES / 2);
    const chunks = new Map([
      [chunkA, half],
      [chunkB, half],
    ]);
    const most = encodeChunkBatch(batch({ chunks }));
    expect(decodeChunkBatch(most, [chunkA, chunkB]).chunks.size).toBe(2);
    chunks.set(chunkC, Uint8Array.of(1));
    const over = encodeChunkBatch(batch({ chunks }));
    expect(() => decodeChunkBatch(over, [chunkA, chunkB, chunkC])).toThrow(
      "too large",
    );
  });

  test("that is something else entirely is refused", () => {
    const body = encodeChunkBatch(mixed);
    body[0] = 9;
    expect(() => decodeChunkBatch(body, ids)).toThrow("unknown status 9");
    const html = new TextEncoder().encode("<html>".repeat(100));
    expect(() => decodeChunkBatch(html, ids)).toThrow();
  });
});
