/**
 * Chunking, chunk IDs, optional Padmé padding and chunk encryption
 * (technical plan §3.3–3.5).
 */

import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base32Encode } from "./base32.ts";
import { assertLength } from "./bytes.ts";
import { DecryptionError, open, seal } from "./envelope.ts";
import type { VaultSubkeys } from "./keys.ts";

/** 4 MiB. */
export const CHUNK_SIZE = 4 * 1024 * 1024;

/** base32 of a 32-byte HMAC, unpadded: 52 characters. */
export const CHUNK_ID_LENGTH = 52;

const CHUNK_ID_RE = /^[a-z2-7]{51}[aq]$/;

/**
 * Splits a file into chunks of `size` bytes (the last may be shorter). The
 * chunks are views into `data`, not copies. An empty file has no chunks.
 */
export function splitIntoChunks(
  data: Uint8Array,
  size: number = CHUNK_SIZE,
): Uint8Array[] {
  if (!Number.isInteger(size) || size <= 0) {
    throw new RangeError("chunk size must be a positive integer");
  }
  const chunks: Uint8Array[] = [];
  for (let off = 0; off < data.length; off += size) {
    chunks.push(data.subarray(off, off + size));
  }
  return chunks;
}

/**
 * Chunk ID = base32(HMAC-SHA256(k_id, plaintext)), lowercase, unpadded. It
 * deduplicates within a vault without letting the server confirm guesses
 * about known content. Computed over the unpadded plaintext.
 */
export function chunkId(kId: Uint8Array, plaintext: Uint8Array): string {
  assertLength(kId, 32, "k_id");
  return base32Encode(hmac(sha256, kId, plaintext));
}

/** Whether `s` has the form of a chunk ID. */
export function isChunkId(s: string): boolean {
  return CHUNK_ID_RE.test(s);
}

// ------------------------------------------------------------------ padding

/**
 * Padmé length (Nikitin et al., "Reducing Metadata Leakage from Encrypted
 * Files and Communication with PURBs", 2019): rounds `len` up so that only
 * O(log log len) bits of it are revealed, with at most ~12% overhead.
 */
export function padmeLength(len: number): number {
  if (!Number.isSafeInteger(len) || len < 0) {
    throw new RangeError("length must be a non-negative integer");
  }
  if (len < 2) return len;
  const e = Math.floor(Math.log2(len));
  const s = Math.floor(Math.log2(e)) + 1;
  const step = 2 ** (e - s);
  return Math.ceil(len / step) * step;
}

/**
 * Frames chunk plaintext as `data | 0x80 | 0x00*` (ISO/IEC 7816-4 padding).
 * With `padme`, the total length is `padmeLength(data.length + 1)`; without,
 * it is `data.length + 1`. {@link unpad} reverses both, so the setting can
 * change without breaking old chunks.
 */
export function pad(data: Uint8Array, padme: boolean): Uint8Array<ArrayBuffer> {
  const total = padme ? padmeLength(data.length + 1) : data.length + 1;
  const out = new Uint8Array(total);
  out.set(data);
  out[data.length] = 0x80;
  return out;
}

/** Reverses {@link pad}. Returns a view into `framed`. Throws on bad framing. */
export function unpad(framed: Uint8Array): Uint8Array {
  let i = framed.length - 1;
  while (i >= 0 && framed[i] === 0) i--;
  if (i < 0 || framed[i] !== 0x80) throw new Error("invalid padding");
  return framed.subarray(0, i);
}

// --------------------------------------------------------------- encryption

export interface EncryptedChunk {
  /** The chunk ID: the R2 object name and the envelope's AAD object ID. */
  id: string;
  envelope: Uint8Array;
}

export interface EncryptChunkOptions {
  /** Pad to a Padmé length (§3.5). Off by default. */
  padme?: boolean;
}

/** Encrypts one chunk (at most {@link CHUNK_SIZE} bytes) under k_content. */
export function encryptChunk(
  keys: Pick<VaultSubkeys, "content" | "id">,
  vaultId: string,
  plaintext: Uint8Array,
  options: EncryptChunkOptions = {},
): EncryptedChunk {
  if (plaintext.length > CHUNK_SIZE) {
    throw new RangeError(`chunk larger than ${CHUNK_SIZE} bytes`);
  }
  const id = chunkId(keys.id, plaintext);
  const envelope = seal(keys.content, pad(plaintext, options.padme ?? false), {
    vaultId,
    type: "chunk",
    id,
  });
  return { id, envelope };
}

/**
 * Decrypts a chunk and checks that its plaintext hashes to `id`. Throws
 * {@link DecryptionError} on any failure.
 */
export function decryptChunk(
  keys: Pick<VaultSubkeys, "content" | "id">,
  vaultId: string,
  id: string,
  envelope: Uint8Array,
): Uint8Array {
  const framed = open(keys.content, envelope, { vaultId, type: "chunk", id });
  let plaintext: Uint8Array;
  try {
    plaintext = unpad(framed);
  } catch {
    throw new DecryptionError();
  }
  if (chunkId(keys.id, plaintext) !== id) throw new DecryptionError();
  return plaintext;
}
