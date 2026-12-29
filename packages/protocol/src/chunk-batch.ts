// The binary response of `POST /v1/vaults/:v/chunks/batch` (§5.1). One record
// per requested ID, in any order, and nothing else:
//
//   status u8 | chunk ID, 52 ASCII characters | if status is 1: length u32
//   (big-endian), then that many bytes of the encrypted chunk
//
// Status 1 is a chunk, 2 one that is not stored, 3 one the Worker left out.
// Every ID has exactly one record, so a response cut off between two records
// is noticed as well.

import { MAX_BATCH_BYTES } from "./constants.ts";

export interface ChunkBatch {
  /** The encrypted chunks, by ID. */
  chunks: Map<string, Uint8Array>;
  /** IDs that are not stored. */
  missing: string[];
  /** IDs the Worker did not read. They may be stored: ask for them again. */
  leftOut: string[];
}

const FOUND = 1;
const MISSING = 2;
const LEFT_OUT = 3;

const ID_LENGTH = 52;
const HEADER_BYTES = 1 + ID_LENGTH;

/** What a chunk takes in the response on top of its own bytes. */
export const BATCH_CHUNK_OVERHEAD = HEADER_BYTES + 4;

/** Encodes the response. The IDs must be valid chunk IDs. */
export function encodeChunkBatch(batch: ChunkBatch): Uint8Array<ArrayBuffer> {
  let length = (batch.missing.length + batch.leftOut.length) * HEADER_BYTES;
  for (const data of batch.chunks.values()) {
    length += BATCH_CHUNK_OVERHEAD + data.length;
  }
  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  const encoder = new TextEncoder();
  let at = 0;
  const header = (status: number, id: string) => {
    out[at] = status;
    encoder.encodeInto(id, out.subarray(at + 1, at + HEADER_BYTES));
    at += HEADER_BYTES;
  };
  for (const [id, data] of batch.chunks) {
    header(FOUND, id);
    view.setUint32(at, data.length);
    out.set(data, at + 4);
    at += 4 + data.length;
  }
  for (const id of batch.missing) header(MISSING, id);
  for (const id of batch.leftOut) header(LEFT_OUT, id);
  return out;
}

/**
 * Decodes the response to a request for `ids`. Throws unless it has exactly
 * one well-formed record for each of them and at most `MAX_BATCH_BYTES` of
 * chunks. What is in the chunks is not checked here: they are encrypted, and
 * may be empty or garbage.
 *
 * The chunks are views into `body`, so each keeps all of it in memory.
 */
export function decodeChunkBatch(
  body: Uint8Array,
  ids: Iterable<string>,
): ChunkBatch {
  const expected = new Set(ids);
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const decoder = new TextDecoder();
  const batch: ChunkBatch = { chunks: new Map(), missing: [], leftOut: [] };
  let bytes = 0;
  let at = 0;
  const take = (n: number) => {
    if (n > body.length - at) throw new Error("chunk batch is cut off");
    const start = at;
    at += n;
    return start;
  };
  while (at < body.length) {
    const start = take(HEADER_BYTES);
    const status = body[start];
    const id = decoder.decode(body.subarray(start + 1, at));
    if (!expected.delete(id)) {
      throw new Error("chunk batch has an ID twice, or one not asked for");
    }
    if (status === FOUND) {
      const length = view.getUint32(take(4));
      bytes += length;
      if (bytes > MAX_BATCH_BYTES) throw new Error("chunk batch is too large");
      const from = take(length);
      batch.chunks.set(id, body.subarray(from, at));
    } else if (status === MISSING) {
      batch.missing.push(id);
    } else if (status === LEFT_OUT) {
      batch.leftOut.push(id);
    } else {
      throw new Error(`chunk batch has an unknown status ${status}`);
    }
  }
  if (expected.size > 0) {
    throw new Error(`chunk batch lacks ${expected.size} of the IDs`);
  }
  return batch;
}
