// Random secrets and the hashes the server stores in their place.

import { bytesToBase64Url } from "@privatesync/protocol";

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

/** A device ID: 16 random bytes as base64url (22 characters, a valid `Id`). */
export function newDeviceId(): string {
  return bytesToBase64Url(randomBytes(16));
}

/** A device token: 32 random bytes as base64url. */
export function newDeviceToken(): string {
  return bytesToBase64Url(randomBytes(32));
}

// Crockford base32: no I, L, O or U, so a code read aloud or typed on a phone
// has no look-alike characters.
const PAIRING_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PAIRING_CODE_LENGTH = 10; // 50 bits

/** A pairing code such as `7KQ2M-X9D4R`, for a person to type. */
export function newPairingCode(): string {
  // 256 is a multiple of 32, so `b & 31` picks each character uniformly.
  const chars = Array.from(
    randomBytes(PAIRING_CODE_LENGTH),
    (b) => PAIRING_ALPHABET[b & 31],
  );
  const half = PAIRING_CODE_LENGTH / 2;
  return `${chars.slice(0, half).join("")}-${chars.slice(half).join("")}`;
}

/**
 * The canonical form of a typed pairing code: upper case, without separators
 * or spaces, and with the look-alikes Crockford base32 allows read as digits.
 */
export function normalizePairingCode(code: string): string {
  return code
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
}

/** SHA-256 of the UTF-8 text, as lower-case hex. */
export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * Compares two secrets in time that depends only on their hashes, not on
 * where they first differ.
 */
export async function secretsEqual(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return diff === 0;
}
