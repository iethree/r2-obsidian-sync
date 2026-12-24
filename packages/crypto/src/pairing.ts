/**
 * Authenticated device pairing (technical plan §3.2).
 *
 * An existing device mints a pairing code on the server, which is 10
 * characters. It appends 10 characters of its own secret, which the server
 * never sees, and shows the 20-character code to the user:
 *
 *   SSSSS-SSSSS-PPPPP-PPPPP     S: server part, P: secret part
 *
 * The new device sends only the server part to `POST /v1/enroll`, which
 * authenticates it to the server. Both devices derive the pairing key
 * K = HKDF(code, "r2os/v1/pairing/key") from the full code. The new device
 * proves its X-Wing public key with HMAC(K, ...), and the existing device
 * proves the wrap it stores with HMAC(K, ...). A server that relays the
 * messages cannot substitute its own key in either direction without the
 * secret part.
 *
 * Codes use Crockford base32 (no I, L, O or U) and are read case-insensitively,
 * with or without the dashes.
 */

import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base32Encode } from "./base32.ts";
import {
  concatBytes,
  lengthPrefixed,
  randomBytes,
  utf8Encode,
} from "./bytes.ts";
import { hkdfSha256 } from "./keys.ts";

/** Crockford base32. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Characters in the server's part of a pairing code. */
export const PAIRING_SERVER_PART_LENGTH = 10;
/** Characters in the secret part: 50 bits. */
export const PAIRING_SECRET_LENGTH = 10;

const LABELS = Object.freeze({
  key: "r2os/v1/pairing/key",
  deviceProof: "r2os/v1/pairing/device-key",
  wrapProof: "r2os/v1/pairing/wrap",
  fingerprint: "r2os/v1/pairing/fingerprint",
});

/**
 * The canonical form of a typed code: upper case, without spaces or dashes,
 * with the look-alikes Crockford allows read as digits. The Worker
 * normalizes the server part the same way.
 */
export function normalizePairingCode(text: string): string {
  return text
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
}

/** A fresh secret part: {@link PAIRING_SECRET_LENGTH} random characters. */
export function generatePairingSecret(): string {
  // 256 is a multiple of 32, so `b & 31` picks each character uniformly.
  return Array.from(
    randomBytes(PAIRING_SECRET_LENGTH),
    (b) => ALPHABET[b & 31],
  ).join("");
}

/** The code to show: both parts, in groups of five separated by dashes. */
export function formatPairingCode(serverPart: string, secret: string): string {
  const s = normalizePairingCode(serverPart) + normalizePairingCode(secret);
  return s.match(/.{1,5}/g)!.join("-");
}

export interface ParsedPairingCode {
  /** What `POST /v1/enroll` takes as `pairingCode`. */
  serverPart: string;
  /** Never sent to the server. */
  secret: string;
}

/** Splits a typed code. Throws if it has the wrong length or characters. */
export function parsePairingCode(text: string): ParsedPairingCode {
  const s = normalizePairingCode(text);
  const length = PAIRING_SERVER_PART_LENGTH + PAIRING_SECRET_LENGTH;
  if (s.length !== length || ![...s].every((c) => ALPHABET.includes(c))) {
    throw new Error(
      `A pairing code has ${length} letters and digits, like ABCDE-FGHJK-MNPQR-STVWX.`,
    );
  }
  return {
    serverPart: s.slice(0, PAIRING_SERVER_PART_LENGTH),
    secret: s.slice(PAIRING_SERVER_PART_LENGTH),
  };
}

/** K = HKDF-SHA256(serverPart | secret, "r2os/v1/pairing/key"). */
export function derivePairingKey(code: ParsedPairingCode): Uint8Array {
  return hkdfSha256(
    utf8Encode(
      normalizePairingCode(code.serverPart) + normalizePairingCode(code.secret),
    ),
    LABELS.key,
  );
}

function mac(key: Uint8Array, label: string, ...fields: Uint8Array[]) {
  return hmac(
    sha256,
    key,
    concatBytes(
      lengthPrefixed(utf8Encode(label)),
      ...fields.map(lengthPrefixed),
    ),
  );
}

/** Compares in time that does not depend on where the inputs differ. */
function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/** The new device's proof that it holds the code: HMAC over its public key. */
export function pairingDeviceProof(
  key: Uint8Array,
  xwingPublicKey: Uint8Array,
): Uint8Array {
  return mac(key, LABELS.deviceProof, xwingPublicKey);
}

export function verifyPairingDeviceProof(
  key: Uint8Array,
  xwingPublicKey: Uint8Array,
  proof: Uint8Array,
): boolean {
  return equalBytes(pairingDeviceProof(key, xwingPublicKey), proof);
}

/** The fields of a device wrap that the wrap proof covers. */
export interface PairingWrapFields {
  deviceId: string;
  xwingPublicKey: Uint8Array;
  kemCiphertext: Uint8Array;
  wrappedMK: Uint8Array;
}

/** The existing device's proof that it made the wrap: HMAC over every field. */
export function pairingWrapProof(
  key: Uint8Array,
  wrap: PairingWrapFields,
): Uint8Array {
  return mac(
    key,
    LABELS.wrapProof,
    utf8Encode(wrap.deviceId),
    wrap.xwingPublicKey,
    wrap.kemCiphertext,
    wrap.wrappedMK,
  );
}

export function verifyPairingWrapProof(
  key: Uint8Array,
  wrap: PairingWrapFields,
  proof: Uint8Array,
): boolean {
  return equalBytes(pairingWrapProof(key, wrap), proof);
}

/**
 * A short fingerprint of the new device's public key, such as `K7QM-2XD4`,
 * for the user to compare on both screens. The proofs already detect a
 * substituted key; this is an optional visual check.
 */
export function pairingFingerprint(xwingPublicKey: Uint8Array): string {
  const digest = sha256(
    concatBytes(utf8Encode(LABELS.fingerprint), xwingPublicKey),
  );
  const s = base32Encode(digest.subarray(0, 5)).toUpperCase();
  return `${s.slice(0, 4)}-${s.slice(4, 8)}`;
}
