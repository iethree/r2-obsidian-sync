import { describe, expect, test } from "bun:test";
import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { bytesToHex, hexToBytes, randomBytes, utf8Encode } from "./bytes.ts";
import {
  type AadContext,
  DecryptionError,
  ENVELOPE_OVERHEAD,
  encodeAad,
  type ObjectType,
  open,
  seal,
  sealWithNonce,
} from "./envelope.ts";

const key = hexToBytes(
  "808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f",
);
const nonce = hexToBytes("404142434445464748494a4b4c4d4e4f5051525354555657");
const ctx: AadContext = { vaultId: "vault-1", type: "commit", id: "c-42" };

describe("XChaCha20-Poly1305 primitive", () => {
  // draft-irtf-cfrg-xchacha-03, Appendix A.3.1.
  test("draft-irtf-cfrg-xchacha A.3.1 known answer", () => {
    const pt = utf8Encode(
      "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
    );
    const aad = hexToBytes("50515253c0c1c2c3c4c5c6c7");
    const out = xchacha20poly1305(key, nonce, aad).encrypt(pt);
    expect(bytesToHex(out)).toBe(
      "bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb" +
        "731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b452" +
        "2f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff9" +
        "21f9664c97637da9768812f615c68b13b52e" +
        "c0875924c1c7987947deafd8780acf49",
    );
  });
});

describe("envelope format", () => {
  test("AAD is header | lp(vaultId) | lp(type) | lp(id)", () => {
    expect(bytesToHex(encodeAad(ctx))).toBe(
      "52324f53" +
        "01" +
        "01" +
        "00000007" +
        bytesToHex(utf8Encode("vault-1")) +
        "00000006" +
        bytesToHex(utf8Encode("commit")) +
        "00000004" +
        bytesToHex(utf8Encode("c-42")),
    );
  });

  test("layout: R2OS | version 1 | alg 1 | nonce | ct+tag", () => {
    const pt = utf8Encode("hello");
    const env = sealWithNonce(key, pt, ctx, nonce);
    expect(env).toHaveLength(pt.length + ENVELOPE_OVERHEAD);
    expect(bytesToHex(env.subarray(0, 6))).toBe("52324f530101");
    expect(env.subarray(6, 30)).toEqual(nonce);
    const ct = xchacha20poly1305(key, nonce, encodeAad(ctx)).encrypt(pt);
    expect(env.subarray(30)).toEqual(ct);
  });

  test("known answer (pins the format)", () => {
    const env = sealWithNonce(key, utf8Encode("hello"), ctx, nonce);
    expect(bytesToHex(env)).toBe(PINNED_ENVELOPE);
    expect(open(key, env, ctx)).toEqual(utf8Encode("hello"));
  });

  test("random nonces: sealing twice gives different envelopes", () => {
    const pt = utf8Encode("same");
    expect(seal(key, pt, ctx)).not.toEqual(seal(key, pt, ctx));
  });
});

const PINNED_ENVELOPE =
  "52324f530101404142434445464748494a4b4c4d4e4f505152535455565799691f98346f1037ff2f5935c4df64dad588bb46be";

describe("envelope round trips", () => {
  const types: ObjectType[] = [
    "chunk",
    "commit",
    "checkpoint",
    "vault-name",
    "vault-key",
    "mk-passphrase",
    "mk-recovery",
    "mk-device",
    "device-registry",
  ];
  for (const type of types) {
    test(type, () => {
      const k = randomBytes(32);
      const c = { vaultId: type.startsWith("mk-") ? "" : "v", type, id: "x" };
      for (const len of [0, 1, 1000]) {
        const pt = randomBytes(len);
        expect(open(k, seal(k, pt, c), c)).toEqual(pt);
      }
    });
  }

  test("unicode context fields", () => {
    const c: AadContext = {
      vaultId: "Ünïcødé 🔐",
      type: "vault-name",
      id: "名前",
    };
    const pt = utf8Encode("x");
    expect(open(key, seal(key, pt, c), c)).toEqual(pt);
  });
});

describe("envelope tampering fails closed", () => {
  const pt = utf8Encode("the quick brown fox jumps over the lazy dog");
  const env = seal(key, pt, ctx);

  const expectFail = (k: Uint8Array, e: Uint8Array, c: AadContext) =>
    expect(() => open(k, e, c)).toThrow(DecryptionError);

  test("every single-bit flip", () => {
    for (let i = 0; i < env.length; i++) {
      for (let bit = 0; bit < 8; bit++) {
        const t = env.slice();
        t[i]! ^= 1 << bit;
        expectFail(key, t, ctx);
      }
    }
  });

  test("wrong AAD: vault ID, type or ID", () => {
    expectFail(key, env, { ...ctx, vaultId: "vault-2" });
    expectFail(key, env, { ...ctx, type: "checkpoint" });
    expectFail(key, env, { ...ctx, id: "c-43" });
    expectFail(key, env, { ...ctx, vaultId: "" });
  });

  test("field boundaries are unambiguous", () => {
    const a: AadContext = { vaultId: "ab", type: "commit", id: "c" };
    const b: AadContext = { vaultId: "a", type: "commit", id: "bc" };
    expectFail(key, seal(key, pt, a), b);
  });

  test("truncation", () => {
    for (const len of [
      0,
      1,
      5,
      6,
      29,
      30,
      ENVELOPE_OVERHEAD - 1,
      ENVELOPE_OVERHEAD,
      env.length - 1,
    ]) {
      expectFail(key, env.subarray(0, len), ctx);
    }
  });

  test("extension", () => {
    const longer = new Uint8Array(env.length + 1);
    longer.set(env);
    expectFail(key, longer, ctx);
  });

  test("wrong key", () => {
    expectFail(randomBytes(32), env, ctx);
  });

  test("unknown version or algorithm", () => {
    for (const [i, v] of [
      [4, 2],
      [4, 0],
      [5, 2],
      [5, 0],
    ] as const) {
      const t = env.slice();
      t[i] = v;
      expectFail(key, t, ctx);
    }
  });

  test("rejects keys and nonces of the wrong size", () => {
    expect(() => seal(new Uint8Array(16), pt, ctx)).toThrow(RangeError);
    expect(() => open(new Uint8Array(16), env, ctx)).toThrow(RangeError);
    expect(() => sealWithNonce(key, pt, ctx, new Uint8Array(12))).toThrow(
      RangeError,
    );
  });
});
