import { describe, expect, test } from "bun:test";
import {
  generateDeviceKeyPair,
  generateMasterKey,
  unwrapMasterKeyForDevice,
  wrapMasterKeyForDevice,
} from "./keys.ts";
import {
  derivePairingKey,
  formatPairingCode,
  generatePairingSecret,
  normalizePairingCode,
  pairingDeviceProof,
  pairingFingerprint,
  pairingWrapProof,
  parsePairingCode,
  verifyPairingDeviceProof,
  verifyPairingWrapProof,
} from "./pairing.ts";

const CROCKFORD = /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]+$/;

describe("pairing codes", () => {
  test("the secret part is 10 Crockford base32 characters", () => {
    const a = generatePairingSecret();
    expect(a).toHaveLength(10);
    expect(a).toMatch(CROCKFORD);
    expect(generatePairingSecret()).not.toBe(a);
  });

  test("format and parse round trip, in groups of five", () => {
    const code = formatPairingCode("7KQ2M-X9D4R", "ABCDEFGHJK");
    expect(code).toBe("7KQ2M-X9D4R-ABCDE-FGHJK");
    expect(parsePairingCode(code)).toEqual({
      serverPart: "7KQ2MX9D4R",
      secret: "ABCDEFGHJK",
    });
  });

  test("are read as typed: any case, spaces, and look-alike letters", () => {
    expect(parsePairingCode(" 7kq2m x9d4r abcde fghjk ")).toEqual(
      parsePairingCode("7KQ2M-X9D4R-ABCDE-FGHJK"),
    );
    expect(normalizePairingCode("o-i-l")).toBe("011");
    expect(parsePairingCode("OOOOO-IIIII-LLLLL-00000").serverPart).toBe(
      "0000011111",
    );
  });

  test("the wrong length or characters are rejected", () => {
    expect(() => parsePairingCode("7KQ2M-X9D4R")).toThrow("20 letters");
    expect(() => parsePairingCode("7KQ2M-X9D4R-ABCDE-FGHJKA")).toThrow();
    expect(() => parsePairingCode("7KQ2M-X9D4R-ABCDE-FGHJU")).toThrow();
  });

  test("the key depends on both parts and ignores formatting", () => {
    const k = derivePairingKey(parsePairingCode("7KQ2M-X9D4R-ABCDE-FGHJK"));
    expect(k).toHaveLength(32);
    expect(derivePairingKey(parsePairingCode("7kq2mx9d4rabcdefghjk"))).toEqual(
      k,
    );
    expect(
      derivePairingKey(parsePairingCode("7KQ2M-X9D4R-ABCDE-FGHJM")),
    ).not.toEqual(k);
    expect(
      derivePairingKey(parsePairingCode("7KQ2M-X9D4S-ABCDE-FGHJK")),
    ).not.toEqual(k);
  });
});

describe("pairing proofs", () => {
  const key = derivePairingKey(parsePairingCode("7KQ2M-X9D4R-ABCDE-FGHJK"));
  const otherKey = derivePairingKey(
    parsePairingCode("7KQ2M-X9D4R-ABCDE-FGHJM"),
  );

  test("the device proof binds the public key to the code", () => {
    const device = generateDeviceKeyPair();
    const proof = pairingDeviceProof(key, device.publicKey);
    expect(verifyPairingDeviceProof(key, device.publicKey, proof)).toBe(true);
    // A server that swaps in its own key cannot make a proof for it.
    const server = generateDeviceKeyPair();
    expect(verifyPairingDeviceProof(key, server.publicKey, proof)).toBe(false);
    expect(verifyPairingDeviceProof(otherKey, device.publicKey, proof)).toBe(
      false,
    );
    const flipped = proof.slice();
    flipped[0]! ^= 1;
    expect(verifyPairingDeviceProof(key, device.publicKey, flipped)).toBe(
      false,
    );
    expect(
      verifyPairingDeviceProof(key, device.publicKey, proof.subarray(1)),
    ).toBe(false);
  });

  test("the wrap proof covers every field of the wrap", () => {
    const device = generateDeviceKeyPair();
    const mk = generateMasterKey();
    const wrap = wrapMasterKeyForDevice(mk, "device-new", device.publicKey);
    const proof = pairingWrapProof(key, wrap);
    expect(verifyPairingWrapProof(key, wrap, proof)).toBe(true);
    expect(unwrapMasterKeyForDevice(wrap, device.seed)).toEqual(mk);

    // A server-made wrap of another MK to the same public key fails.
    const forged = wrapMasterKeyForDevice(
      generateMasterKey(),
      "device-new",
      device.publicKey,
    );
    expect(verifyPairingWrapProof(key, forged, proof)).toBe(false);
    expect(
      verifyPairingWrapProof(key, { ...wrap, deviceId: "device-other" }, proof),
    ).toBe(false);
    expect(verifyPairingWrapProof(otherKey, wrap, proof)).toBe(false);
    // Device proofs and wrap proofs are domain-separated.
    expect(
      verifyPairingWrapProof(
        key,
        wrap,
        pairingDeviceProof(key, device.publicKey),
      ),
    ).toBe(false);
  });

  test("fingerprints are short, stable and differ per key", () => {
    const a = generateDeviceKeyPair().publicKey;
    const fp = pairingFingerprint(a);
    expect(fp).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    expect(pairingFingerprint(a)).toBe(fp);
    expect(pairingFingerprint(generateDeviceKeyPair().publicKey)).not.toBe(fp);
  });
});
