// Request and response bodies of the v1 API (§5.1). Every route needs
// `Authorization: Bearer <deviceToken>` except `POST /v1/enroll`. The
// sensitive account routes and `POST gc` also need a management proof (see
// below). Chunk and checkpoint bodies are raw encrypted envelopes
// (`application/octet-stream`), so they have no schema here; everything else
// is JSON.

import { z } from "zod";
import {
  MAX_BATCH_IDS,
  MAX_COMMITS_PER_PAGE,
  MAX_GC_CHUNKS,
  MAX_IDS_PER_REQUEST,
  WS_PROTOCOL,
  WS_TOKEN_PROTOCOL_PREFIX,
} from "./constants.ts";
import { DeviceWrap, Keyring, VaultRecord } from "./objects.ts";
import {
  ByteSize,
  ChunkId,
  DeviceId,
  NonEmptyBytes,
  Seq,
  Timestamp,
  VaultId,
} from "./primitives.ts";

// --- Errors -----------------------------------------------------------------

/** Body of every 4xx and 5xx response except the two 409s below. */
export const ErrorResponse = z.object({
  error: z.object({
    code: z.string().min(1),
    message: z.string(),
  }),
});
export type ErrorResponse = z.infer<typeof ErrorResponse>;

// --- Management proofs ------------------------------------------------------

/**
 * `PUT /v1/keyring`, `POST /v1/keyring/rotate`, `PUT /v1/devices/:id`,
 * `DELETE /v1/devices/:id` and `POST /v1/vaults/:v/gc` need the
 * `MANAGEMENT_PROOF_HEADER` header as well as the device token, so a token
 * stolen from a device's settings cannot change keys or devices, or delete
 * anything. Its value is `<timestamp>.<nonce>.<mac>`:
 * the client's time in ms, 16 random bytes as base64url, and the base64url
 * HMAC-SHA256 of {@link managementProofMessage} under the management key,
 * HKDF(MK, "r2os/v1/management"). The server stores that key (it reveals
 * nothing about MK), refuses a timestamp more than
 * `MANAGEMENT_PROOF_MAX_SKEW_MS` away from its clock, and accepts each nonce
 * once.
 *
 * Errors, all 403: `management_proof_required` (no header: an old client),
 * `invalid_management_proof`, `management_proof_expired` (clock skew),
 * `management_proof_replayed`, or `management_not_set_up` if the account
 * has no management key yet (see {@link PutKeyringRequest}).
 */
export interface ManagementProofFields {
  method: string;
  /** The URL path, without the query. */
  path: string;
  /** SHA-256 of the exact body bytes as lower-case hex; of "" if none. */
  bodySha256: string;
  timestamp: number;
  nonce: string;
}

/** The text a management proof's HMAC covers, one field per line. */
export function managementProofMessage(f: ManagementProofFields): string {
  return [
    "r2os/v1/management-request",
    f.method.toUpperCase(),
    f.path,
    f.bodySha256,
    String(f.timestamp),
    f.nonce,
  ].join("\n");
}

export interface ManagementProof {
  timestamp: number;
  nonce: string;
  mac: string;
}

/** The header value for a proof. */
export function formatManagementProof(p: ManagementProof): string {
  return `${p.timestamp}.${p.nonce}.${p.mac}`;
}

/** Parses a header value; `null` if it is malformed. */
export function parseManagementProof(
  header: string | null | undefined,
): ManagementProof | null {
  const m =
    /^(0|[1-9][0-9]{0,15})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/.exec(
      header?.trim() ?? "",
    );
  if (!m) return null;
  return { timestamp: Number(m[1]), nonce: m[2]!, mac: m[3]! };
}

// --- POST /v1/enroll --------------------------------------------------------

/**
 * The first device enrols with `ADMIN_SECRET`; later devices use a one-time
 * pairing code. A pairing enrolment carries the new device's X-Wing public
 * key and `keyProof`, an HMAC of it under a key derived from the full code
 * the user typed (the server sees only `pairingCode`, the code's server
 * part). The device that minted the code checks the proof before it wraps MK
 * to the key.
 */
export const EnrollRequest = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("admin"), adminSecret: z.string().min(1) }),
  z.object({
    kind: z.literal("pairing"),
    pairingCode: z.string().min(1),
    xwingPublicKey: NonEmptyBytes,
    keyProof: NonEmptyBytes,
  }),
]);
export type EnrollRequest = z.infer<typeof EnrollRequest>;

/** The server picks the device ID. It stores only a hash of the token. */
export const EnrollResponse = z.object({
  deviceId: DeviceId,
  deviceToken: z.string().min(1),
});
export type EnrollResponse = z.infer<typeof EnrollResponse>;

// --- POST /v1/pairing-codes ------------------------------------------------

/**
 * An enrolled device mints a one-time pairing code for a new device to pass as
 * `pairingCode` to `POST /v1/enroll` before `expiresAt`. No request body; 201.
 * The server stores only a hash of the code and deletes it once used.
 */
export const CreatePairingCodeResponse = z.object({
  pairingCode: z.string().min(1),
  expiresAt: Timestamp,
});
export type CreatePairingCodeResponse = z.infer<
  typeof CreatePairingCodeResponse
>;

// --- GET/PUT /v1/keyring ----------------------------------------------------

/**
 * `version` counts keyring writes and starts at 0, when there is no keyring
 * yet. It is separate from the keyring's format version `v`.
 */
export const KeyringVersion = z.int().nonnegative();

/**
 * `managementKeySet` says whether the account has a management key, which
 * management proofs need. Servers from before management proofs omit it.
 */
export const GetKeyringResponse = z.object({
  version: KeyringVersion,
  keyring: Keyring.nullable(),
  managementKeySet: z.boolean().optional(),
});
export type GetKeyringResponse = z.infer<typeof GetKeyringResponse>;

/**
 * Succeeds only if the stored version equals `expectedVersion`. Needs a
 * management proof, except while the account has no management key: then
 * the request must carry `managementKey` (HKDF(MK, "r2os/v1/management")),
 * which the server stores. That is how a new account, and an account made
 * before management proofs, gets its key. Otherwise `managementKey` is
 * ignored. A keyring that has a `deviceRegistry` cannot be replaced by one
 * without (400 `registry_required`).
 */
export const PutKeyringRequest = z.object({
  expectedVersion: KeyringVersion,
  keyring: Keyring,
  managementKey: NonEmptyBytes.optional(),
});
export type PutKeyringRequest = z.infer<typeof PutKeyringRequest>;

/** 200: the new version. */
export const PutKeyringResponse = z.object({ version: KeyringVersion });
export type PutKeyringResponse = z.infer<typeof PutKeyringResponse>;

/** 409: `expectedVersion` was stale; this is the stored version. */
export const KeyringConflictResponse = z.object({ version: KeyringVersion });
export type KeyringConflictResponse = z.infer<typeof KeyringConflictResponse>;

/**
 * POST /v1/keyring/rotate: replaces the keyring, every device wrap and every
 * vault's `wrappedVK` in one transaction, after a new MK was made (plan
 * §3.2). It applies only if the keyring version equals `expectedVersion`,
 * `devices` holds exactly one wrap for each device that has a wrap now (with
 * the same public key), and `vaults` names exactly the vaults in the
 * registry. Otherwise nothing changes and the response is 409 with error code
 * `version_mismatch`, `devices_mismatch` or `vaults_mismatch`: re-read and
 * try again. 200 with the new keyring version.
 *
 * It needs a management proof under the current management key, and
 * replaces that key with `managementKey`, derived from the new MK, in the
 * same transaction. The server's device check cannot stop a compromised
 * server from listing a device of its own, so clients wrap the new MK only to
 * the keys in the device registry (see `DeviceRegistry`).
 */
export const RotateKeyringRequest = z.object({
  expectedVersion: KeyringVersion,
  keyring: Keyring,
  managementKey: NonEmptyBytes,
  devices: z.array(DeviceWrap),
  vaults: z.array(z.object({ vaultId: VaultId, wrappedVK: NonEmptyBytes })),
});
export type RotateKeyringRequest = z.infer<typeof RotateKeyringRequest>;

export const RotateKeyringResponse = z.object({ version: KeyringVersion });
export type RotateKeyringResponse = z.infer<typeof RotateKeyringResponse>;

// --- GET /v1/devices --------------------------------------------------------

/**
 * One enrolled device. `pairedBy` is the device whose pairing code it used
 * (`null` for admin enrolment). `xwingPublicKey` is the key of its wrap if it
 * has one, otherwise the key it enrolled with, if any; `keyProof` is the
 * proof it enrolled with. A device that `pairedBy` lists with `hasWrap:
 * false` is waiting for that device to wrap MK to it.
 */
export const DeviceInfo = z.object({
  deviceId: DeviceId,
  enrolledVia: z.enum(["admin", "pairing"]),
  createdAt: Timestamp,
  pairedBy: DeviceId.nullable(),
  xwingPublicKey: NonEmptyBytes.nullable(),
  keyProof: NonEmptyBytes.nullable(),
  hasWrap: z.boolean(),
});
export type DeviceInfo = z.infer<typeof DeviceInfo>;

/** Every enrolled device, oldest first. Revoked devices are gone. */
export const ListDevicesResponse = z.object({ devices: z.array(DeviceInfo) });
export type ListDevicesResponse = z.infer<typeof ListDevicesResponse>;

// --- GET/PUT/DELETE /v1/devices/:id -----------------------------------------

/** GET returns the wrap; 404 if there is none. */
export const GetDeviceResponse = DeviceWrap;
export type GetDeviceResponse = DeviceWrap;

/**
 * PUT body. Its `deviceId` must equal `:id`. 204 on success. Needs a
 * management proof, for a device's own wrap too.
 */
export const PutDeviceRequest = DeviceWrap;
export type PutDeviceRequest = DeviceWrap;

// DELETE has no body and returns 204. It revokes the device's token too, and
// needs a management proof.

// --- GET/POST /v1/vaults ----------------------------------------------------

export const ListVaultsResponse = z.object({ vaults: z.array(VaultRecord) });
export type ListVaultsResponse = z.infer<typeof ListVaultsResponse>;

/** POST body. 201 with the record; 409 if the vault ID exists. */
export const CreateVaultRequest = VaultRecord;
export type CreateVaultRequest = VaultRecord;
export const CreateVaultResponse = VaultRecord;
export type CreateVaultResponse = VaultRecord;

// --- Chunks -----------------------------------------------------------------

const ChunkIdList = z.array(ChunkId).max(MAX_IDS_PER_REQUEST);

/** POST /v1/vaults/:v/chunks/missing */
export const MissingChunksRequest = z.object({ ids: ChunkIdList });
export type MissingChunksRequest = z.infer<typeof MissingChunksRequest>;

/** The requested IDs that are not stored yet. */
export const MissingChunksResponse = z.object({ missing: ChunkIdList });
export type MissingChunksResponse = z.infer<typeof MissingChunksResponse>;

/**
 * PUT /v1/vaults/:v/chunks/:id takes the encrypted chunk as the body. Chunks
 * are write-once: 201 with `created: true` if it was stored, 200 with
 * `created: false` if it already existed. GET returns the bytes. While GC is
 * deleting that chunk, the response is 503 with error code `chunk_busy` and
 * `Retry-After`: upload it again shortly.
 */
export const PutChunkResponse = z.object({ created: z.boolean() });
export type PutChunkResponse = z.infer<typeof PutChunkResponse>;

/**
 * POST /v1/vaults/:v/chunks/batch reads several chunks at once. Repeated IDs
 * count once. The response is binary (`encodeChunkBatch`): for each ID the
 * chunk, or that it is not stored, or that the Worker left it out because the
 * response would have passed `MAX_BATCH_BYTES` or the chunk could not be read
 * just now. Ask for those again.
 *
 * A Worker from before this route answers 405.
 */
export const ChunkBatchRequest = z.object({
  ids: z.array(ChunkId).min(1).max(MAX_BATCH_IDS),
});
export type ChunkBatchRequest = z.infer<typeof ChunkBatchRequest>;

// --- Commits ----------------------------------------------------------------

/**
 * POST /v1/vaults/:v/commits. `payload` is the encrypted {@link Commit}.
 * Accepted only if `baseSeq` equals the current head.
 *
 * `chunks` lists, in plaintext, exactly the chunks the commit references
 * (`commitChunks`). The server already sees chunk IDs as R2 keys, so this
 * reveals nothing new. It accepts the commit only if every listed chunk is
 * stored and not being deleted by GC; otherwise the response is 409
 * {@link CommitMissingChunksResponse}. Readers check the list against the
 * decrypted commit. Clients from before the list existed omit it. Their
 * commits cannot be checked, so once a cleanup has deleted chunks in the
 * vault they are refused with 400 `chunk_list_required`.
 */
export const PushCommitRequest = z.object({
  baseSeq: Seq,
  payload: NonEmptyBytes,
  chunks: z.array(ChunkId).optional(),
});
export type PushCommitRequest = z.infer<typeof PushCommitRequest>;

/** 201: the seq given to the commit (`baseSeq + 1`). */
export const PushCommitResponse = z.object({ seq: Seq.min(1) });
export type PushCommitResponse = z.infer<typeof PushCommitResponse>;

/** 409: `baseSeq` was not the head. Pull, rebase and retry. */
export const CommitConflictResponse = z.object({ head: Seq });
export type CommitConflictResponse = z.infer<typeof CommitConflictResponse>;

/**
 * 409 with error code `missing_chunks`: `baseSeq` was the head, but the
 * listed chunks in `ids` are not stored (GC deleted them after the device's
 * `chunks/missing` check, or is deleting them now). Upload them and retry.
 * Nothing was appended.
 */
export const CommitMissingChunksResponse = z.object({
  error: z.object({
    code: z.literal("missing_chunks"),
    message: z.string(),
  }),
  ids: z.array(ChunkId).min(1),
});
export type CommitMissingChunksResponse = z.infer<
  typeof CommitMissingChunksResponse
>;

/** A decimal query parameter, parsed to a number. */
const QueryInt = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,15})$/, { message: "expected a decimal integer" })
  .transform(Number);

/**
 * Query of GET /v1/vaults/:v/commits?after=&limit=. Values arrive as strings.
 * `after` defaults to 0 (from the start); `limit` to {@link MAX_COMMITS_PER_PAGE}.
 */
export const ListCommitsQuery = z.object({
  after: QueryInt.pipe(Seq).default(0),
  limit: QueryInt.pipe(z.int().min(1).max(MAX_COMMITS_PER_PAGE)).default(
    MAX_COMMITS_PER_PAGE,
  ),
});
export type ListCommitsQuery = z.output<typeof ListCommitsQuery>;

/**
 * A commit as the server stores it. It sets `deviceId` from the token.
 * `chunks` is the push's plaintext chunk list; it is absent for commits
 * pushed without one. Readers reject a commit whose list differs from the
 * chunks its decrypted changes reference.
 */
export const StoredCommit = z.object({
  seq: Seq.min(1),
  deviceId: DeviceId,
  createdAt: Timestamp,
  payload: NonEmptyBytes,
  chunks: z.array(ChunkId).optional(),
});
export type StoredCommit = z.infer<typeof StoredCommit>;

/**
 * Commits with seq greater than `after`, in order. If the last one is below
 * `head`, there are more: ask again after it. A page can hold fewer than
 * `limit` commits even when there are more, to bound its size.
 *
 * If GC has pruned commits after `after`, the response is 410 with error code
 * `commits_pruned`: start from the latest checkpoint instead.
 */
export const ListCommitsResponse = z.object({
  commits: z.array(StoredCommit).max(MAX_COMMITS_PER_PAGE),
  head: Seq,
});
export type ListCommitsResponse = z.infer<typeof ListCommitsResponse>;

// --- Checkpoints ------------------------------------------------------------

/**
 * PUT /v1/vaults/:v/checkpoints/:seq takes the encrypted {@link Checkpoint} as
 * the body; `:seq` must not be above the head. Write-once like chunks: 201,
 * or 409 if that seq already has a checkpoint. GET .../checkpoints/:seq
 * returns the bytes.
 */
export const PutCheckpointResponse = z.object({ seq: Seq });
export type PutCheckpointResponse = z.infer<typeof PutCheckpointResponse>;

export const CheckpointInfo = z.object({
  seq: Seq,
  size: ByteSize,
  createdAt: Timestamp,
});
export type CheckpointInfo = z.infer<typeof CheckpointInfo>;

/** GET /v1/vaults/:v/checkpoints: every stored checkpoint, oldest first. */
export const ListCheckpointsResponse = z.object({
  checkpoints: z.array(CheckpointInfo),
});
export type ListCheckpointsResponse = z.infer<typeof ListCheckpointsResponse>;

/** GET /v1/vaults/:v/checkpoints/latest; `null` if there is none yet. */
export const LatestCheckpointResponse = z.object({
  checkpoint: CheckpointInfo.nullable(),
});
export type LatestCheckpointResponse = z.infer<typeof LatestCheckpointResponse>;

// --- GET /v1/vaults/:v/ws ---------------------------------------------------

/** Sent on the WebSocket when the head changes, and once on connect. */
export const HeadMessage = z.object({ head: Seq });
export type HeadMessage = z.infer<typeof HeadMessage>;

/**
 * The subprotocols for `new WebSocket(url, wsProtocols(deviceToken))`. The
 * second one carries the device token, since browsers cannot set
 * `Authorization` on a WebSocket.
 */
export function wsProtocols(deviceToken: string): string[] {
  return [WS_PROTOCOL, `${WS_TOKEN_PROTOCOL_PREFIX}${deviceToken}`];
}

// --- Cleanup ------------------------------------------------------------------

/**
 * GET /v1/vaults/:v/cleanup: what a device needs to decide whether old
 * versions should be cleaned up. Times are ages on the server's clock, so a
 * device with a wrong clock decides the same.
 */
export const CleanupStatusResponse = z.object({
  head: Seq,
  /** Commits and checkpoints below this seq cannot be read any more. */
  prunedBefore: Seq,
  /** The seq of the last cleanup that finished; 0 if none has. */
  cleanedSeq: Seq,
  /**
   * True if a cleanup started deleting and has not finished: one is running,
   * was interrupted, or left the rest for later.
   */
  unfinished: z.boolean(),
  /**
   * Milliseconds since a cleanup last deleted or finished something; if none
   * has, since the oldest commit. 0 for an empty vault.
   */
  ageMs: z.int().nonnegative(),
});
export type CleanupStatusResponse = z.infer<typeof CleanupStatusResponse>;

/** A chunk in R2, as cleanup sees it. */
export const ChunkInfo = z.object({
  id: ChunkId,
  /** Milliseconds since it was uploaded. */
  ageMs: z.int().nonnegative(),
  /**
   * The newest commit that lists it. 0: none does. Its upload was never
   * committed, or not yet, or the commit is from before pushes listed chunks.
   */
  refSeq: Seq,
  /** A cleanup is deleting it, so it does not count as stored. */
  deleting: z.boolean(),
});
export type ChunkInfo = z.infer<typeof ChunkInfo>;

/**
 * GET /v1/vaults/:v/chunks?cursor=: the chunks in R2, a page at a time.
 * `cursor` is `null` on the last page. A page may be empty and not the last.
 */
export const ListChunksResponse = z.object({
  chunks: z.array(ChunkInfo),
  cursor: z.string().min(1).nullable(),
});
export type ListChunksResponse = z.infer<typeof ListChunksResponse>;

/**
 * POST /v1/vaults/:v/gc: one step of a cleanup up to `seq`, the seq of a
 * checkpoint that the client has read back and checked. This is the only
 * route that deletes anything. It needs a management proof as well as the
 * device token; the admin secret does not count.
 *
 * - `prune` deletes the commits and checkpoints below `seq`, at most
 *   `MAX_PRUNE_COMMITS` commits. Repeat it while the response says `more`.
 *   They cannot be read any more once the first of these requests succeeds.
 *   409 `no_checkpoint` if no checkpoint is stored at `seq` (another device
 *   may have cleaned up past it).
 * - `delete` deletes chunks that the checkpoint at `seq` does not use. 409
 *   `not_pruned` unless the log is pruned up to exactly `seq`: not yet, or
 *   another device has cleaned up past it. The server
 *   keeps a listed chunk if a commit after `seq` lists it, if no commit lists
 *   it and it is younger than `LEFTOVER_CHUNK_MIN_AGE_MS`, or if another
 *   request is deleting it. 409 `unlisted_chunks` if a commit after `seq` does
 *   not say which chunks it uses. Once the server starts on a chunk, commits
 *   that list it get 409 `missing_chunks` until it is uploaded again.
 * - `finish` records that the cleanup is done, or that some is `left`. 409
 *   `not_pruned` as for `delete`.
 */
export const GcRequest = z.discriminatedUnion("step", [
  z.object({ step: z.literal("prune"), seq: Seq.min(1) }),
  z.object({
    step: z.literal("delete"),
    seq: Seq.min(1),
    chunks: z.array(ChunkId).min(1).max(MAX_GC_CHUNKS),
  }),
  z.object({ step: z.literal("finish"), seq: Seq.min(1), left: z.boolean() }),
]);
export type GcRequest = z.infer<typeof GcRequest>;

/**
 * `deleted` and `kept`: how many of the listed chunks were deleted, and how
 * many the server kept. `prunedCommits` and `prunedCheckpoints`: how many this
 * request pruned. `more`: commits below `seq` are left to prune.
 */
export const GcResponse = z.object({
  deleted: z.int().nonnegative(),
  kept: z.int().nonnegative(),
  prunedCommits: z.int().nonnegative(),
  prunedCheckpoints: z.int().nonnegative(),
  more: z.boolean(),
});
export type GcResponse = z.infer<typeof GcResponse>;
