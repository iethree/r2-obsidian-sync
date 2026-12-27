// Stored and decrypted objects (§3.2, §3.4, §4.1). Each has `v: 1`; a new
// format gets a new literal so old clients reject it instead of misreading it.

import { z } from "zod";
import { CHUNK_SIZE } from "./constants.ts";
import {
  ByteSize,
  ChunkId,
  CommitId,
  DeviceId,
  NonEmptyBytes,
  Seq,
  Sha256Hex,
  Timestamp,
  VaultId,
  VaultPath,
} from "./primitives.ts";

/** Current version of every object format in this file. */
export const FORMAT_VERSION = 1;
const V1 = z.literal(FORMAT_VERSION);

// --- Keys -----------------------------------------------------------------

/**
 * Argon2id parameters for the passphrase KEK. `m` is in KiB, as Argon2 defines
 * it. They travel with the keyring so they can be retuned without breaking
 * existing data. The upper bounds stop a bad keyring from asking a phone for
 * more memory or time than it has.
 */
export const KdfParams = z.object({
  alg: z.literal("argon2id"),
  m: z
    .int()
    .min(8)
    .max(4 * 1024 * 1024),
  t: z.int().min(1).max(64),
  p: z.int().min(1).max(16),
  salt: NonEmptyBytes,
});
export type KdfParams = z.infer<typeof KdfParams>;

/**
 * The account keyring, stored opaquely in AccountDO. `wrappedMK` is MK wrapped
 * under the passphrase KEK. `recoveryWrappedMK`, if set, is MK wrapped under
 * the printable recovery key. `deviceRegistry`, if set, is the sealed
 * {@link DeviceRegistry}: the devices that may hold a wrap of MK. Accounts
 * made before it existed have none until a device confirms their devices.
 */
export const Keyring = z.object({
  v: V1,
  kdf: KdfParams,
  wrappedMK: NonEmptyBytes,
  recoveryWrappedMK: NonEmptyBytes.optional(),
  deviceRegistry: NonEmptyBytes.optional(),
});
export type Keyring = z.infer<typeof Keyring>;

/**
 * MK wrapped to one device with X-Wing. Stored in AccountDO. `pairingProof`
 * is set on the first wrap an existing device makes for a newly paired one:
 * an HMAC under the pairing key, so the new device can tell the wrap came
 * from a device that holds MK and not from the server. Wraps written later
 * (a passphrase unlock, a rotation) have none.
 */
export const DeviceWrap = z.object({
  v: V1,
  deviceId: DeviceId,
  xwingPublicKey: NonEmptyBytes,
  kemCiphertext: NonEmptyBytes,
  wrappedMK: NonEmptyBytes,
  pairingProof: NonEmptyBytes.optional(),
});
export type DeviceWrap = z.infer<typeof DeviceWrap>;

/** A device the account's devices have authorised to hold a wrap of MK. */
export const DeviceRegistryEntry = z.object({
  deviceId: DeviceId,
  xwingPublicKey: NonEmptyBytes,
  /** When a device added it (that device's clock). */
  addedAt: Timestamp,
});
export type DeviceRegistryEntry = z.infer<typeof DeviceRegistryEntry>;

/**
 * The decrypted device registry. It is sealed under a key derived from MK
 * and kept in the keyring's `deviceRegistry`, so only a device that holds MK
 * can change it and the server cannot add a recipient. Clients wrap MK only
 * to keys listed here, and refuse a device list from the server that has a
 * wrapped device this does not. `version` goes up by one with every change,
 * and survives MK rotation, so a client that remembers the highest version
 * it has seen can detect a server that serves an older registry.
 */
export const DeviceRegistry = z.object({
  v: V1,
  version: z.int().min(1),
  devices: z
    .array(DeviceRegistryEntry)
    .refine((d) => new Set(d.map((e) => e.deviceId)).size === d.length, {
      message: "device IDs must be unique",
    }),
});
export type DeviceRegistry = z.infer<typeof DeviceRegistry>;

/**
 * One entry of the vault registry. `encName` is the vault name encrypted with
 * the vault's `k_meta`; `wrappedVK` is the vault key wrapped under MK.
 */
export const VaultRecord = z.object({
  v: V1,
  vaultId: VaultId,
  encName: NonEmptyBytes,
  wrappedVK: NonEmptyBytes,
});
export type VaultRecord = z.infer<typeof VaultRecord>;

// --- File versions ----------------------------------------------------------

const fileVersionShape = {
  chunks: z.array(ChunkId),
  size: ByteSize,
  sha256: Sha256Hex,
};

/**
 * Every chunk but the last holds exactly {@link CHUNK_SIZE} bytes, so the
 * chunk count follows from the size. An empty file has no chunks.
 */
function chunkCountMatchesSize(v: { chunks: unknown[]; size: number }) {
  return v.chunks.length === Math.ceil(v.size / CHUNK_SIZE);
}
const chunkCountMessage = {
  message: "chunk count does not match size",
  path: ["chunks"],
};

/** The content of one version of a file (§3.4). */
export const FileVersion = z
  .object(fileVersionShape)
  .refine(chunkCountMatchesSize, chunkCountMessage);
export type FileVersion = z.infer<typeof FileVersion>;

// --- Commits ----------------------------------------------------------------

/**
 * Creates or replaces the file at `path`. `prevSha256` is the version the
 * device last synced, or `null` if the file is new to it.
 */
export const PutChange = z
  .object({
    op: z.literal("put"),
    path: VaultPath,
    ...fileVersionShape,
    mtime: Timestamp,
    prevSha256: Sha256Hex.nullable(),
  })
  .refine(chunkCountMatchesSize, chunkCountMessage);
export type PutChange = z.infer<typeof PutChange>;

export const DeleteChange = z.object({
  op: z.literal("delete"),
  path: VaultPath,
  prevSha256: Sha256Hex,
});
export type DeleteChange = z.infer<typeof DeleteChange>;

export const RenameChange = z
  .object({
    op: z.literal("rename"),
    from: VaultPath,
    to: VaultPath,
    prevSha256: Sha256Hex,
  })
  .refine((c) => c.from !== c.to, {
    message: "rename must change the path",
    path: ["to"],
  });
export type RenameChange = z.infer<typeof RenameChange>;

export const Change = z.discriminatedUnion("op", [
  PutChange,
  DeleteChange,
  RenameChange,
]);
export type Change = z.infer<typeof Change>;

/**
 * A decrypted commit (§4.1). The server stores it encrypted with `k_meta` and
 * sees only its seq, device ID, time and size. `baseSeq` is the head the
 * device built it on; `ts` is the device's clock.
 */
export const Commit = z.object({
  v: V1,
  id: CommitId,
  deviceId: DeviceId,
  baseSeq: Seq,
  ts: Timestamp,
  changes: z.array(Change).min(1),
});
export type Commit = z.infer<typeof Commit>;

/**
 * The chunks a commit references: those of its puts, each once, in order of
 * first use. A push lists exactly these as `chunks` in plaintext.
 */
export function commitChunks(commit: Pick<Commit, "changes">): string[] {
  const ids = new Set<string>();
  for (const c of commit.changes) {
    if (c.op === "put") for (const id of c.chunks) ids.add(id);
  }
  return [...ids];
}

// --- Checkpoints ------------------------------------------------------------

/** A file in a checkpoint: its current version and modification time. */
export const CheckpointFile = z
  .object({ ...fileVersionShape, mtime: Timestamp })
  .refine(chunkCountMatchesSize, chunkCountMessage);
export type CheckpointFile = z.infer<typeof CheckpointFile>;

/**
 * A decrypted checkpoint: every file in the vault after commit `seq`. Stored in
 * R2 encrypted with `k_meta`. A new device loads the latest one and replays the
 * commits after `seq`.
 */
export const Checkpoint = z.object({
  v: V1,
  seq: Seq,
  files: z.record(VaultPath, CheckpointFile),
});
export type Checkpoint = z.infer<typeof Checkpoint>;
