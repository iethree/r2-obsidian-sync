import { z } from "zod";
import { isBase64Url } from "./base64url.ts";

/**
 * Opaque bytes in JSON (keys, KEM ciphertexts, encrypted envelopes), as
 * unpadded base64url. Protocol does not look inside them; `@privatesync/crypto`
 * produces and opens them.
 */
export const Bytes = z
  .string()
  .refine(isBase64Url, { message: "expected unpadded base64url" });
export type Bytes = z.infer<typeof Bytes>;

/** {@link Bytes} that must not be empty. */
export const NonEmptyBytes = Bytes.refine((s) => s.length > 0, {
  message: "expected non-empty bytes",
});

/**
 * ID of a vault, device or commit: 8 to 64 URL-safe characters. Clients and the
 * server make them from random bytes; nothing else reads meaning into them.
 * The character set keeps them safe in URLs and R2 keys.
 */
export const Id = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, {
  message: "expected 8-64 characters of [A-Za-z0-9_-]",
});
export type Id = z.infer<typeof Id>;

export const VaultId = Id;
export type VaultId = Id;
export const DeviceId = Id;
export type DeviceId = Id;
export const CommitId = Id;
export type CommitId = Id;

/**
 * Chunk ID: `base32(HMAC-SHA256(k_id, plaintext))`, RFC 4648 base32 in lower
 * case without padding, so 52 characters for the 32-byte MAC (§3.3).
 */
export const ChunkId = z.string().regex(/^[a-z2-7]{52}$/, {
  message: "expected 52 characters of lower-case base32",
});
export type ChunkId = z.infer<typeof ChunkId>;

/** SHA-256 digest as 64 lower-case hex characters. */
export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, {
  message: "expected 64 lower-case hex characters",
});
export type Sha256Hex = z.infer<typeof Sha256Hex>;

/**
 * Position in a vault's commit log. The first commit has seq 1, so a head of 0
 * means the log is empty.
 */
export const Seq = z.int().nonnegative();
export type Seq = z.infer<typeof Seq>;

/** Milliseconds since the Unix epoch. */
export const Timestamp = z.int().nonnegative();
export type Timestamp = z.infer<typeof Timestamp>;

/** Byte count. */
export const ByteSize = z.int().nonnegative();

/**
 * Vault-relative file path with `/` separators, as Obsidian reports it: no
 * leading or trailing slash, no empty, `.` or `..` segments, no backslashes or
 * control characters. These rules stop a commit from writing outside the vault.
 */
export const VaultPath = z
  .string()
  .min(1)
  .max(1024)
  .refine(isVaultPath, { message: "invalid vault path" });
export type VaultPath = z.infer<typeof VaultPath>;

function isVaultPath(path: string): boolean {
  if (/[\\\u0000-\u001f\u007f]/.test(path)) return false;
  return path
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}
