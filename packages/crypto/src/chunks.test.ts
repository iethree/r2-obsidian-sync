import { describe, expect, test } from "bun:test";
import { base32Encode } from "./base32.ts";
import { bytesToHex, randomBytes, utf8Encode } from "./bytes.ts";
import {
  CHUNK_ID_LENGTH,
  CHUNK_SIZE,
  chunkId,
  decryptChunk,
  encryptChunk,
  isChunkId,
  pad,
  padmeLength,
  splitIntoChunks,
  unpad,
} from "./chunks.ts";
import { DecryptionError, ENVELOPE_OVERHEAD, open } from "./envelope.ts";
import { deriveVaultSubkeys, generateVaultKey } from "./keys.ts";

const keys = deriveVaultSubkeys(generateVaultKey());

describe("splitIntoChunks", () => {
  test("4 MiB chunks", () => {
    expect(CHUNK_SIZE).toBe(4 * 1024 * 1024);
    const data = randomBytes(2 * CHUNK_SIZE + 5);
    const chunks = splitIntoChunks(data);
    expect(chunks.map((c) => c.length)).toEqual([CHUNK_SIZE, CHUNK_SIZE, 5]);
    expect(chunks[2]).toEqual(data.subarray(2 * CHUNK_SIZE));
  });

  test("edge sizes", () => {
    expect(splitIntoChunks(new Uint8Array(0))).toEqual([]);
    expect(splitIntoChunks(new Uint8Array(1))).toHaveLength(1);
    expect(splitIntoChunks(new Uint8Array(10), 5).map((c) => c.length)).toEqual(
      [5, 5],
    );
    expect(splitIntoChunks(new Uint8Array(11), 5).map((c) => c.length)).toEqual(
      [5, 5, 1],
    );
    expect(() => splitIntoChunks(new Uint8Array(1), 0)).toThrow();
  });
});

describe("chunk IDs", () => {
  test("= base32(HMAC-SHA256(k_id, plaintext)), checked against WebCrypto", async () => {
    const pt = randomBytes(1000);
    const k = await crypto.subtle.importKey(
      "raw",
      keys.id as BufferSource,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = new Uint8Array(
      await crypto.subtle.sign("HMAC", k, pt as BufferSource),
    );
    expect(chunkId(keys.id, pt)).toBe(base32Encode(mac));
  });

  test("known answer", () => {
    // Computed independently with Python's hmac and base64.b32encode.
    const id = chunkId(new Uint8Array(32).fill(0x0b), utf8Encode("Hi There"));
    expect(id).toBe(PINNED_CHUNK_ID);
  });

  test("shape, determinism, key separation", () => {
    const pt = utf8Encode("note");
    const id = chunkId(keys.id, pt);
    expect(id).toHaveLength(CHUNK_ID_LENGTH);
    expect(isChunkId(id)).toBe(true);
    expect(chunkId(keys.id, pt)).toBe(id);
    expect(chunkId(deriveVaultSubkeys(generateVaultKey()).id, pt)).not.toBe(id);
    expect(chunkId(keys.id, utf8Encode("notE"))).not.toBe(id);
  });

  test("isChunkId rejects other strings", () => {
    const id = chunkId(keys.id, new Uint8Array(0));
    for (const bad of [
      "",
      id.slice(1),
      id + "a",
      id.toUpperCase(),
      id.slice(0, -1) + "b",
      "../" + id.slice(3),
    ]) {
      expect(isChunkId(bad)).toBe(false);
    }
  });
});

const PINNED_CHUNK_ID = "dgfga7vujp54ngidudy46k55yw5avi7t3gxdyhd2hmljnifwrt3q";

describe("Padmé", () => {
  // Reference implementation from the PURBs paper (Algorithm 1), with 32-bit ints.
  const padmeRef = (L: number) => {
    const E = 31 - Math.clz32(L);
    const S = 31 - Math.clz32(E) + 1;
    const mask = (1 << (E - S)) - 1;
    return (L + mask) & ~mask;
  };

  test("known values", () => {
    const cases: [number, number][] = [
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 3],
      [9, 10],
      [100, 104],
      [1000, 1024],
      [1025, 1088],
      [CHUNK_SIZE + 1, 4325376],
    ];
    for (const [len, want] of cases) expect(padmeLength(len)).toBe(want);
  });

  test("matches the paper's algorithm, never shrinks, overhead at most 12%", () => {
    for (let L = 2; L < 70000; L++) {
      const p = padmeLength(L);
      expect(p).toBe(padmeRef(L));
      if (p < L || (p - L) / L > 0.12 || padmeLength(p) !== p) {
        throw new Error(`bad padme(${L}) = ${p}`);
      }
    }
  });

  test("pad/unpad round trip, with and without Padmé", () => {
    for (const len of [0, 1, 2, 7, 100, 1000, 4096]) {
      const data = randomBytes(len);
      const plain = pad(data, false);
      const padded = pad(data, true);
      expect(plain).toHaveLength(len + 1);
      expect(padded).toHaveLength(padmeLength(len + 1));
      expect(unpad(plain)).toEqual(data);
      expect(unpad(padded)).toEqual(data);
    }
    // Trailing zeros in the data survive.
    const zeros = new Uint8Array(10);
    expect(unpad(pad(zeros, true))).toEqual(zeros);
  });

  test("unpad rejects bad framing", () => {
    expect(() => unpad(new Uint8Array(0))).toThrow();
    expect(() => unpad(new Uint8Array(5))).toThrow();
    expect(() => unpad(Uint8Array.of(1, 2, 0x81, 0))).toThrow();
  });
});

describe("chunk encryption", () => {
  test("round trip, with and without padding", () => {
    for (const padme of [false, true]) {
      for (const len of [0, 1, 1000, 100_000]) {
        const pt = randomBytes(len);
        const { id, envelope } = encryptChunk(keys, "v1", pt, { padme });
        expect(id).toBe(chunkId(keys.id, pt));
        const framed = padme ? padmeLength(len + 1) : len + 1;
        expect(envelope).toHaveLength(framed + ENVELOPE_OVERHEAD);
        expect(decryptChunk(keys, "v1", id, envelope)).toEqual(pt);
      }
    }
  });

  test("a full 4 MiB chunk round trips; larger is refused", () => {
    const pt = randomBytes(CHUNK_SIZE);
    const { id, envelope } = encryptChunk(keys, "v1", pt, { padme: true });
    expect(decryptChunk(keys, "v1", id, envelope)).toEqual(pt);
    expect(() => encryptChunk(keys, "v1", randomBytes(CHUNK_SIZE + 1))).toThrow(
      RangeError,
    );
  });

  test("the same content gets the same ID but a different envelope", () => {
    const pt = utf8Encode("dedupe me");
    const a = encryptChunk(keys, "v1", pt);
    const b = encryptChunk(keys, "v1", pt);
    expect(a.id).toBe(b.id);
    expect(bytesToHex(a.envelope)).not.toBe(bytesToHex(b.envelope));
  });

  test("uses k_content with the chunk ID as AAD object ID", () => {
    const pt = utf8Encode("x");
    const { id, envelope } = encryptChunk(keys, "v1", pt);
    expect(
      unpad(open(keys.content, envelope, { vaultId: "v1", type: "chunk", id })),
    ).toEqual(pt);
  });

  test("tampering fails closed: bit flip, swapped ID, wrong vault, wrong key, truncation", () => {
    const a = encryptChunk(keys, "v1", utf8Encode("chunk a"));
    const b = encryptChunk(keys, "v1", utf8Encode("chunk b"));
    const flipped = a.envelope.slice();
    flipped[35]! ^= 1;
    const otherKeys = deriveVaultSubkeys(generateVaultKey());
    const attempts: [typeof keys, string, string, Uint8Array][] = [
      [keys, "v1", a.id, flipped],
      [keys, "v1", b.id, a.envelope], // server swaps two chunks
      [keys, "v2", a.id, a.envelope],
      [otherKeys, "v1", a.id, a.envelope],
      [keys, "v1", a.id, a.envelope.subarray(0, a.envelope.length - 1)],
      [keys, "v1", a.id, a.envelope.subarray(0, 10)],
    ];
    for (const [k, vault, id, env] of attempts) {
      expect(() => decryptChunk(k, vault, id, env)).toThrow(DecryptionError);
    }
  });

  test("a chunk whose content does not match its ID is rejected", () => {
    // Someone holding k_content but a different k_id (or a buggy client) sealed it.
    const forged = encryptChunk(
      { content: keys.content, id: otherId() },
      "v1",
      utf8Encode("x"),
    );
    expect(() => decryptChunk(keys, "v1", forged.id, forged.envelope)).toThrow(
      DecryptionError,
    );
  });
});

function otherId(): Uint8Array {
  return deriveVaultSubkeys(generateVaultKey()).id;
}
