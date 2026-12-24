// Encrypting and decrypting commits and checkpoints, and hashing files.
//
// Both objects are JSON sealed under k_meta. The envelope's AAD object ID is
// the decimal seq the object belongs to: `baseSeq + 1` for a commit (the seq
// the server must give it) and the snapshot's seq for a checkpoint. The server
// therefore cannot reorder commits or serve a checkpoint under another seq
// without decryption failing.

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { open, seal, type VaultSubkeys } from "@privatesync/crypto";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  Checkpoint,
  Commit,
  commitChunks,
  type StoredCommit,
} from "@privatesync/protocol";
import { ProtocolError } from "./errors.ts";

type MetaKey = Pick<VaultSubkeys, "meta">;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** SHA-256 as 64 lower-case hex characters. */
export function sha256Hex(data: Uint8Array): string {
  return bytesToHex(sha256(data));
}

/** Seals a commit for `POST /commits`. Returns the base64url payload. */
export function encodeCommit(
  keys: MetaKey,
  vaultId: string,
  commit: Commit,
): string {
  const json = encoder.encode(JSON.stringify(Commit.parse(commit)));
  const envelope = seal(keys.meta, json, {
    vaultId,
    type: "commit",
    id: String(commit.baseSeq + 1),
  });
  return bytesToBase64Url(envelope);
}

/**
 * Opens a stored commit and validates it. Throws `DecryptionError` if the
 * payload was tampered with or moved to another seq, and `ProtocolError` if it
 * decrypts but is not a valid commit for that seq, or if the server's
 * plaintext chunk list (when there is one) is not the set of chunks the
 * commit references. The server checks that list against GC, so a list that
 * hid a chunk would let GC delete it unnoticed.
 */
export function decodeCommit(
  keys: MetaKey,
  vaultId: string,
  stored: StoredCommit,
): Commit {
  const plaintext = open(keys.meta, base64UrlToBytes(stored.payload), {
    vaultId,
    type: "commit",
    id: String(stored.seq),
  });
  const commit = parseJson(Commit, plaintext, `commit ${stored.seq}`);
  if (commit.baseSeq !== stored.seq - 1) {
    throw new ProtocolError(
      `commit ${stored.seq} says it was built on ${commit.baseSeq}`,
    );
  }
  if (stored.chunks !== undefined) {
    const listed = new Set(stored.chunks);
    const used = commitChunks(commit);
    if (listed.size !== used.length || !used.every((id) => listed.has(id))) {
      throw new ProtocolError(
        `commit ${stored.seq} lists chunks other than the ones it uses`,
      );
    }
  }
  return commit;
}

/** Seals a checkpoint for `PUT /checkpoints/:seq`. */
export function encodeCheckpoint(
  keys: MetaKey,
  vaultId: string,
  checkpoint: Checkpoint,
): Uint8Array {
  const json = encoder.encode(JSON.stringify(Checkpoint.parse(checkpoint)));
  return seal(keys.meta, json, {
    vaultId,
    type: "checkpoint",
    id: String(checkpoint.seq),
  });
}

/** Opens and validates the checkpoint stored under `seq`. */
export function decodeCheckpoint(
  keys: MetaKey,
  vaultId: string,
  seq: number,
  envelope: Uint8Array,
): Checkpoint {
  const plaintext = open(keys.meta, envelope, {
    vaultId,
    type: "checkpoint",
    id: String(seq),
  });
  const checkpoint = parseJson(Checkpoint, plaintext, `checkpoint ${seq}`);
  if (checkpoint.seq !== seq) {
    throw new ProtocolError(
      `checkpoint ${seq} says it is at ${checkpoint.seq}`,
    );
  }
  return checkpoint;
}

function parseJson<T>(
  schema: {
    safeParse(v: unknown): { success: true; data: T } | { success: false };
  },
  bytes: Uint8Array,
  what: string,
): T {
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(bytes));
  } catch {
    throw new ProtocolError(`${what} is not valid JSON`);
  }
  const result = schema.safeParse(value);
  if (!result.success) throw new ProtocolError(`${what} is malformed`);
  return result.data;
}
