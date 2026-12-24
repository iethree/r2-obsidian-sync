/**
 * X-Wing hybrid KEM (ML-KEM-768 + X25519), draft-connolly-cfrg-xwing-kem.
 *
 * `@noble/post-quantum`'s `ml_kem768_x25519` implements X-Wing exactly: the
 * 32-byte seed is expanded with SHAKE256 into the ML-KEM-768 (d, z) and the
 * X25519 secret, and the combiner is
 * SHA3-256(ss_M | ss_X | ct_X | pk_X | "\.//^\"). xwing.test.ts checks it
 * against the draft's test vectors (Appendix C of draft -11).
 */

import { ml_kem768_x25519 } from "@noble/post-quantum/hybrid.js";
import { assertLength, randomBytes } from "./bytes.ts";

export const XWING_SEED_LENGTH = 32;
export const XWING_PUBLIC_KEY_LENGTH = 1216;
export const XWING_CIPHERTEXT_LENGTH = 1120;
export const XWING_SHARED_SECRET_LENGTH = 32;
/** Bytes of randomness one encapsulation uses (ML-KEM m, then the X25519 ephemeral key). */
export const XWING_ESEED_LENGTH = 64;

export interface XWingKeyPair {
  /** The 32-byte decapsulation key. Secret: keep it on the device. */
  seed: Uint8Array;
  /** The 1216-byte encapsulation key (pk_M | pk_X). */
  publicKey: Uint8Array;
}

export interface XWingEncapsulation {
  sharedSecret: Uint8Array;
  /** 1120 bytes (ct_M | ct_X). */
  ciphertext: Uint8Array;
}

/** GenerateKeyPair, or GenerateKeyPairDerand when `seed` is given. */
export function xwingKeygen(
  seed: Uint8Array = randomBytes(XWING_SEED_LENGTH),
): XWingKeyPair {
  assertLength(seed, XWING_SEED_LENGTH, "X-Wing seed");
  const { secretKey, publicKey } = ml_kem768_x25519.keygen(seed);
  return { seed: secretKey, publicKey };
}

/** The encapsulation key for a decapsulation key. */
export function xwingPublicKey(seed: Uint8Array): Uint8Array {
  assertLength(seed, XWING_SEED_LENGTH, "X-Wing seed");
  return ml_kem768_x25519.getPublicKey(seed);
}

/** Encapsulate, or EncapsulateDerand when `eseed` (64 bytes) is given. */
export function xwingEncapsulate(
  publicKey: Uint8Array,
  eseed: Uint8Array = randomBytes(XWING_ESEED_LENGTH),
): XWingEncapsulation {
  assertLength(publicKey, XWING_PUBLIC_KEY_LENGTH, "X-Wing public key");
  assertLength(eseed, XWING_ESEED_LENGTH, "X-Wing eseed");
  const { sharedSecret, cipherText } = ml_kem768_x25519.encapsulate(
    publicKey,
    eseed,
  );
  return { sharedSecret, ciphertext: cipherText };
}

/**
 * Decapsulate. Like ML-KEM, it never fails on a well-sized ciphertext: a
 * tampered one yields an unrelated shared secret, so the AEAD that uses it
 * is what detects tampering.
 */
export function xwingDecapsulate(
  ciphertext: Uint8Array,
  seed: Uint8Array,
): Uint8Array {
  assertLength(ciphertext, XWING_CIPHERTEXT_LENGTH, "X-Wing ciphertext");
  assertLength(seed, XWING_SEED_LENGTH, "X-Wing seed");
  return ml_kem768_x25519.decapsulate(ciphertext, seed);
}
