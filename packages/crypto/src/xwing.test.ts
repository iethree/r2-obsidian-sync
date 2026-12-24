import { describe, expect, test } from "bun:test";
import { bytesToHex, hexToBytes } from "./bytes.ts";
import vectorsFile from "./testdata/xwing-draft-11.json";
import {
  XWING_CIPHERTEXT_LENGTH,
  XWING_PUBLIC_KEY_LENGTH,
  xwingDecapsulate,
  xwingEncapsulate,
  xwingKeygen,
  xwingPublicKey,
} from "./xwing.ts";

const { vectors } = vectorsFile;

describe("X-Wing: draft-connolly-cfrg-xwing-kem-11 Appendix C", () => {
  test("has the draft's three vectors", () => {
    expect(vectors).toHaveLength(3);
  });

  vectors.forEach((v, i) => {
    test(`vector ${i}: GenerateKeyPairDerand`, () => {
      const kp = xwingKeygen(hexToBytes(v.seed));
      expect(bytesToHex(kp.seed)).toBe(v.sk);
      expect(bytesToHex(kp.publicKey)).toBe(v.pk);
      expect(bytesToHex(xwingPublicKey(hexToBytes(v.sk)))).toBe(v.pk);
    });

    test(`vector ${i}: EncapsulateDerand`, () => {
      const enc = xwingEncapsulate(hexToBytes(v.pk), hexToBytes(v.eseed));
      expect(bytesToHex(enc.ciphertext)).toBe(v.ct);
      expect(bytesToHex(enc.sharedSecret)).toBe(v.ss);
    });

    test(`vector ${i}: Decapsulate`, () => {
      const ss = xwingDecapsulate(hexToBytes(v.ct), hexToBytes(v.sk));
      expect(bytesToHex(ss)).toBe(v.ss);
    });
  });
});

describe("X-Wing", () => {
  test("random round trip", () => {
    const kp = xwingKeygen();
    expect(kp.publicKey).toHaveLength(XWING_PUBLIC_KEY_LENGTH);
    const enc = xwingEncapsulate(kp.publicKey);
    expect(enc.ciphertext).toHaveLength(XWING_CIPHERTEXT_LENGTH);
    expect(xwingDecapsulate(enc.ciphertext, kp.seed)).toEqual(enc.sharedSecret);
  });

  test("a bit flip in either half of the ciphertext changes the shared secret", () => {
    const kp = xwingKeygen();
    const enc = xwingEncapsulate(kp.publicKey);
    for (const pos of [0, 1087, 1088, 1119]) {
      const ct = enc.ciphertext.slice();
      ct[pos]! ^= 1;
      expect(xwingDecapsulate(ct, kp.seed)).not.toEqual(enc.sharedSecret);
    }
  });

  test("another key pair gets a different shared secret", () => {
    const a = xwingKeygen();
    const b = xwingKeygen();
    const enc = xwingEncapsulate(a.publicKey);
    expect(xwingDecapsulate(enc.ciphertext, b.seed)).not.toEqual(
      enc.sharedSecret,
    );
  });

  test("rejects wrong lengths", () => {
    const kp = xwingKeygen();
    expect(() => xwingKeygen(new Uint8Array(31))).toThrow();
    expect(() => xwingEncapsulate(kp.publicKey.subarray(1))).toThrow();
    expect(() => xwingEncapsulate(kp.publicKey, new Uint8Array(32))).toThrow();
    expect(() => xwingDecapsulate(new Uint8Array(1119), kp.seed)).toThrow();
  });
});
