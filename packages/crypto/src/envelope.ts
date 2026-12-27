/**
 * AEAD envelope (technical plan §3.3):
 *
 *   magic "R2OS" | version u8 | alg u8 | nonce[24] | ciphertext+tag
 *
 * The cipher is XChaCha20-Poly1305 with a random 24-byte nonce. The AAD is
 * the 6-byte header followed by the object's context (vault ID, object type,
 * object ID), each length-prefixed. The server therefore cannot move an
 * object to another vault, type or ID, or change the version or algorithm
 * bytes, without decryption failing.
 */

import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import {
  assertLength,
  concatBytes,
  lengthPrefixed,
  randomBytes,
  utf8Encode,
} from "./bytes.ts";

export const MAGIC = utf8Encode("R2OS");
export const ENVELOPE_VERSION = 1;
export const ALG_XCHACHA20_POLY1305 = 1;
export const KEY_LENGTH = 32;
export const NONCE_LENGTH = 24;
export const TAG_LENGTH = 16;
export const HEADER_LENGTH = MAGIC.length + 2;
/** Bytes an envelope adds to its plaintext. */
export const ENVELOPE_OVERHEAD = HEADER_LENGTH + NONCE_LENGTH + TAG_LENGTH;

/**
 * What an envelope holds. Vault-scoped types use the vault's ID; the
 * account-scoped `mk-*` wraps use the empty string as `vaultId`.
 */
export type ObjectType =
  | "chunk"
  | "commit"
  | "checkpoint"
  | "vault-name"
  | "vault-key"
  | "mk-passphrase"
  | "mk-recovery"
  | "mk-device"
  | "device-registry";

export interface AadContext {
  vaultId: string;
  type: ObjectType;
  id: string;
}

/**
 * Thrown when an envelope cannot be opened, whatever the reason (bad format,
 * unknown version, wrong key, wrong context, tampering). The message does not
 * say which, so callers cannot become an oracle.
 */
export class DecryptionError extends Error {
  constructor() {
    super("decryption failed");
    this.name = "DecryptionError";
  }
}

const HEADER = concatBytes(
  MAGIC,
  Uint8Array.of(ENVELOPE_VERSION, ALG_XCHACHA20_POLY1305),
);

/** The AAD for an envelope with this context. Exported for tests. */
export function encodeAad(ctx: AadContext): Uint8Array<ArrayBuffer> {
  return concatBytes(
    HEADER,
    lengthPrefixed(utf8Encode(ctx.vaultId)),
    lengthPrefixed(utf8Encode(ctx.type)),
    lengthPrefixed(utf8Encode(ctx.id)),
  );
}

/** Encrypts `plaintext` under `key` (32 bytes) into an envelope bound to `ctx`. */
export function seal(
  key: Uint8Array,
  plaintext: Uint8Array,
  ctx: AadContext,
): Uint8Array<ArrayBuffer> {
  return sealWithNonce(key, plaintext, ctx, randomBytes(NONCE_LENGTH));
}

/**
 * `seal` with a caller-chosen nonce. Only for known-answer tests: reusing a
 * nonce under the same key breaks confidentiality and integrity.
 */
export function sealWithNonce(
  key: Uint8Array,
  plaintext: Uint8Array,
  ctx: AadContext,
  nonce: Uint8Array,
): Uint8Array<ArrayBuffer> {
  assertLength(key, KEY_LENGTH, "key");
  assertLength(nonce, NONCE_LENGTH, "nonce");
  const ct = xchacha20poly1305(key, nonce, encodeAad(ctx)).encrypt(plaintext);
  return concatBytes(HEADER, nonce, ct);
}

/** Decrypts an envelope. Throws {@link DecryptionError} on any failure. */
export function open(
  key: Uint8Array,
  envelope: Uint8Array,
  ctx: AadContext,
): Uint8Array<ArrayBuffer> {
  assertLength(key, KEY_LENGTH, "key");
  if (envelope.length < ENVELOPE_OVERHEAD) throw new DecryptionError();
  for (let i = 0; i < HEADER_LENGTH; i++) {
    if (envelope[i] !== HEADER[i]) throw new DecryptionError();
  }
  const nonce = envelope.subarray(HEADER_LENGTH, HEADER_LENGTH + NONCE_LENGTH);
  const ct = envelope.subarray(HEADER_LENGTH + NONCE_LENGTH);
  try {
    return xchacha20poly1305(key, nonce, encodeAad(ctx)).decrypt(ct);
  } catch {
    throw new DecryptionError();
  }
}
