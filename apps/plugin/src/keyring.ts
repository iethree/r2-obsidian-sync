// Converts between `@privatesync/crypto`'s wrap types, which hold raw bytes, and
// `@privatesync/protocol`'s JSON keyring and device wraps, which hold unpadded
// base64url strings.

import type {
  DeviceWrap as CryptoDeviceWrap,
  KdfParams,
  PassphraseWrap,
} from "@privatesync/crypto";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  DeviceWrap,
  FORMAT_VERSION,
  Keyring,
} from "@privatesync/protocol";

/** The keyring with its byte fields decoded. */
export interface DecodedKeyring {
  passphrase: PassphraseWrap;
  /** MK wrapped under the recovery key, if the keyring has one. */
  recoveryWrappedMK: Uint8Array | null;
}

/** Builds the protocol keyring. Throws if the result fails the schema. */
export function encodeKeyring(
  passphrase: PassphraseWrap,
  recoveryWrappedMK?: Uint8Array | null,
): Keyring {
  const { kdf } = passphrase;
  return Keyring.parse({
    v: FORMAT_VERSION,
    kdf: {
      alg: kdf.alg,
      m: kdf.m,
      t: kdf.t,
      p: kdf.p,
      salt: bytesToBase64Url(kdf.salt),
    },
    wrappedMK: bytesToBase64Url(passphrase.wrappedMK),
    ...(recoveryWrappedMK
      ? { recoveryWrappedMK: bytesToBase64Url(recoveryWrappedMK) }
      : {}),
  } satisfies Keyring);
}

/** Validates a protocol keyring and decodes its byte fields. */
export function decodeKeyring(keyring: unknown): DecodedKeyring {
  const k = Keyring.parse(keyring);
  const kdf: KdfParams = {
    alg: k.kdf.alg,
    m: k.kdf.m,
    t: k.kdf.t,
    p: k.kdf.p,
    salt: base64UrlToBytes(k.kdf.salt),
  };
  return {
    passphrase: { kdf, wrappedMK: base64UrlToBytes(k.wrappedMK) },
    recoveryWrappedMK: k.recoveryWrappedMK
      ? base64UrlToBytes(k.recoveryWrappedMK)
      : null,
  };
}

/**
 * The keyring with its passphrase entry (KDF parameters and wrappedMK)
 * replaced. Every other field, the recovery wrap and the device registry
 * included, is kept as it is.
 * Throws if the result fails the schema.
 */
export function replacePassphraseWrap(
  keyring: Keyring,
  passphrase: PassphraseWrap,
): Keyring {
  const encoded = encodeKeyring(passphrase);
  return Keyring.parse({
    ...keyring,
    kdf: encoded.kdf,
    wrappedMK: encoded.wrappedMK,
  } satisfies Keyring);
}

/** Builds the protocol device wrap, with the pairing proof if given. */
export function encodeDeviceWrap(
  wrap: CryptoDeviceWrap,
  pairingProof?: Uint8Array | null,
): DeviceWrap {
  return DeviceWrap.parse({
    v: FORMAT_VERSION,
    deviceId: wrap.deviceId,
    xwingPublicKey: bytesToBase64Url(wrap.xwingPublicKey),
    kemCiphertext: bytesToBase64Url(wrap.kemCiphertext),
    wrappedMK: bytesToBase64Url(wrap.wrappedMK),
    ...(pairingProof ? { pairingProof: bytesToBase64Url(pairingProof) } : {}),
  } satisfies DeviceWrap);
}

/** A device wrap with its byte fields decoded. */
export interface DecodedDeviceWrap {
  wrap: CryptoDeviceWrap;
  pairingProof: Uint8Array | null;
}

/** Validates a protocol device wrap and decodes its byte fields. */
export function decodeDeviceWrap(value: unknown): DecodedDeviceWrap {
  const w = DeviceWrap.parse(value);
  return {
    wrap: {
      deviceId: w.deviceId,
      xwingPublicKey: base64UrlToBytes(w.xwingPublicKey),
      kemCiphertext: base64UrlToBytes(w.kemCiphertext),
      wrappedMK: base64UrlToBytes(w.wrappedMK),
    },
    pairingProof: w.pairingProof ? base64UrlToBytes(w.pairingProof) : null,
  };
}
