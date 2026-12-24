// Converts between `@r2os/crypto`'s wrap types, which hold raw bytes, and
// `@r2os/protocol`'s JSON keyring, which holds unpadded base64url strings.
// Used when the keyring is created and when it is unlocked. Device wraps get
// the same treatment in the device pairing card.

import type { KdfParams, PassphraseWrap } from "@r2os/crypto";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  FORMAT_VERSION,
  Keyring,
} from "@r2os/protocol";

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
