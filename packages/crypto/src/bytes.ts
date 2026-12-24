/** Small byte helpers shared by the package. Browser-safe: no Node or Bun APIs. */

import {
  concatBytes,
  randomBytes as nobleRandomBytes,
} from "@noble/hashes/utils.js";

export { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
export { concatBytes };

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** `crypto.getRandomValues` returns at most 64 KiB per call. */
const RANDOM_QUOTA = 65536;

/** Returns `n` cryptographically secure random bytes (`crypto.getRandomValues`). */
export function randomBytes(n: number): Uint8Array<ArrayBuffer> {
  if (n <= RANDOM_QUOTA) return nobleRandomBytes(n);
  const out = new Uint8Array(n);
  for (let off = 0; off < n; off += RANDOM_QUOTA) {
    out.set(nobleRandomBytes(Math.min(RANDOM_QUOTA, n - off)), off);
  }
  return out;
}

export function utf8Encode(s: string): Uint8Array<ArrayBuffer> {
  return encoder.encode(s);
}

/** Decodes UTF-8 and throws on invalid input. */
export function utf8Decode(b: Uint8Array): string {
  return decoder.decode(b);
}

/** Big-endian u32. */
export function u32be(n: number): Uint8Array<ArrayBuffer> {
  if (!Number.isInteger(n) || n < 0 || n > 0xffffffff) {
    throw new RangeError(`u32 out of range: ${n}`);
  }
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, false);
  return out;
}

/** `u32be(len) || bytes`: an unambiguous encoding for concatenated fields. */
export function lengthPrefixed(b: Uint8Array): Uint8Array<ArrayBuffer> {
  return concatBytes(u32be(b.length), b);
}

/** Overwrites the arrays with zeros. Best effort: JS gives no guarantees about copies. */
export function wipe(...arrays: Uint8Array[]): void {
  for (const a of arrays) a.fill(0);
}

export function assertLength(b: Uint8Array, len: number, what: string): void {
  if (!(b instanceof Uint8Array) || b.length !== len) {
    throw new RangeError(`${what} must be ${len} bytes`);
  }
}
