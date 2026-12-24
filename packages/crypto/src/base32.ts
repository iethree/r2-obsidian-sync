/**
 * RFC 4648 base32 without padding, lowercase on output. Lowercase keeps chunk
 * IDs safe as R2 keys and file names on case-insensitive file systems.
 */

const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const LOOKUP: Record<string, number> = {};
for (let i = 0; i < ALPHABET.length; i++) {
  LOOKUP[ALPHABET[i]!] = i;
  LOOKUP[ALPHABET[i]!.toUpperCase()] = i;
}

export function base32Encode(data: Uint8Array): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of data) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/**
 * Decodes unpadded base32 (either case). Throws on characters outside the
 * alphabet, on impossible lengths and on non-zero trailing bits, so every byte
 * string has exactly one accepted encoding.
 */
export function base32Decode(s: string): Uint8Array<ArrayBuffer> {
  const rem = s.length % 8;
  if (rem === 1 || rem === 3 || rem === 6) {
    throw new Error("base32: invalid length");
  }
  const out = new Uint8Array(Math.floor((s.length * 5) / 8));
  let buffer = 0;
  let bits = 0;
  let j = 0;
  for (const ch of s) {
    const v = LOOKUP[ch];
    if (v === undefined) throw new Error("base32: invalid character");
    buffer = (buffer << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out[j++] = (buffer >>> bits) & 0xff;
    }
    buffer &= (1 << bits) - 1;
  }
  if (buffer !== 0) throw new Error("base32: non-zero trailing bits");
  return out;
}
