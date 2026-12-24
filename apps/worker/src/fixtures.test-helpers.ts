// Valid protocol objects shared by the tests.

import type { DeviceWrap, Keyring, VaultRecord } from "@privatesync/protocol";

export const bytes = "AAECAwQFBgcICQ"; // 0..9 in base64url

export function keyring(wrappedMK = bytes): Keyring {
  return {
    v: 1,
    kdf: { alg: "argon2id", m: 65536, t: 3, p: 1, salt: bytes },
    wrappedMK,
  };
}

export function deviceWrap(deviceId: string): DeviceWrap {
  return {
    v: 1,
    deviceId,
    xwingPublicKey: bytes,
    kemCiphertext: bytes,
    wrappedMK: bytes,
  };
}

/** The key and proof a pairing device enrols with. */
export const enrolmentKey = { xwingPublicKey: "AQID", keyProof: "BAUG" };

export function vaultRecord(vaultId: string): VaultRecord {
  return { v: 1, vaultId, encName: bytes, wrappedVK: bytes };
}
