// The vault routes of the v1 API (plan §5.1) as the sync engine uses them.
// `HttpApiClient` implements this over HTTP; tests use `FakeServer`.

import type {
  CheckpointInfo,
  ChunkBatch,
  CleanupStatusResponse,
  GcRequest,
  GcResponse,
  ListChunksResponse,
  ListCommitsResponse,
  PushCommitRequest,
  PutChunkResponse,
} from "@privatesync/protocol";

/**
 * The result of `POST /commits`: the new seq; the head on a 409 for a stale
 * `baseSeq`; or, on a 409 `missing_chunks`, the listed chunks the server does
 * not have (GC deleted them after the missing-chunk check).
 */
export type PushCommitResult =
  | { ok: true; seq: number }
  | { ok: false; head: number }
  | { ok: false; missing: string[] };

export interface ApiClient {
  /** `POST /v1/vaults/:v/chunks/missing`. At most `MAX_IDS_PER_REQUEST` IDs. */
  missingChunks(vaultId: string, ids: string[]): Promise<string[]>;
  /** `PUT /v1/vaults/:v/chunks/:id`. Write-once: a second PUT changes nothing. */
  putChunk(
    vaultId: string,
    id: string,
    envelope: Uint8Array,
  ): Promise<PutChunkResponse>;
  /** `GET /v1/vaults/:v/chunks/:id`. */
  getChunk(vaultId: string, id: string): Promise<Uint8Array>;
  /**
   * `POST /v1/vaults/:v/chunks/batch`. At most `MAX_BATCH_IDS` different IDs.
   * Every ID is in exactly one part of the result. Rejects with an error for
   * which {@link isBatchUnsupported} is true if the Worker is too old.
   */
  getChunks(vaultId: string, ids: string[]): Promise<ChunkBatch>;
  /**
   * `POST /v1/vaults/:v/commits`. Accepted only if `baseSeq` is the head and
   * every chunk in `chunks` is stored.
   */
  pushCommit(
    vaultId: string,
    request: PushCommitRequest,
  ): Promise<PushCommitResult>;
  /** `GET /v1/vaults/:v/commits?after=&limit=`. */
  listCommits(
    vaultId: string,
    after: number,
    limit?: number,
  ): Promise<ListCommitsResponse>;
  /** `GET /v1/vaults/:v/checkpoints/latest`. */
  latestCheckpoint(vaultId: string): Promise<CheckpointInfo | null>;
  /** `GET /v1/vaults/:v/checkpoints/:seq`. */
  getCheckpoint(vaultId: string, seq: number): Promise<Uint8Array>;
  /** `PUT /v1/vaults/:v/checkpoints/:seq`. Write-once. */
  putCheckpoint(
    vaultId: string,
    seq: number,
    envelope: Uint8Array,
  ): Promise<void>;
}

/**
 * The routes cleanup needs on top of {@link ApiClient} (plan §4.4). Only
 * `cleanup.ts` and `auto-cleanup.ts` use them.
 */
export interface CleanupApiClient extends ApiClient {
  /** `GET /v1/vaults/:v/cleanup`. */
  cleanupStatus(vaultId: string): Promise<CleanupStatusResponse>;
  /** `GET /v1/vaults/:v/chunks`: a page of the stored chunks. */
  listChunks(vaultId: string, cursor?: string): Promise<ListChunksResponse>;
  /** `POST /v1/vaults/:v/gc`, with a proof under the management key. */
  gc(
    vaultId: string,
    request: GcRequest,
    managementKey: Uint8Array,
  ): Promise<GcResponse>;
}

/** A non-2xx response other than the commit 409. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(`${status} ${code}: ${message}`);
    this.name = "ApiError";
  }
}

/**
 * True for the 410 `commits_pruned` that `GET /commits` returns once GC has
 * pruned commits the caller still needs. The fix is to start again from the
 * latest checkpoint.
 */
export function isCommitsPruned(e: unknown): boolean {
  return (
    e instanceof ApiError && e.status === 410 && e.code === "commits_pruned"
  );
}

/**
 * True if `e` means that the Worker does not have the `chunks/batch` route
 * yet. It answers 405, since `chunks/:id` matches the path. A 404 other than
 * for an unknown vault can only come from routing too: the route itself never
 * answers 404 for a chunk.
 */
export function isBatchUnsupported(e: unknown): boolean {
  if (!(e instanceof ApiError)) return false;
  return e.status === 405 || (e.status === 404 && e.code !== "vault_not_found");
}

/** True for the 404 of a chunk or checkpoint the server does not have. */
export function isNotFound(e: unknown): boolean {
  return e instanceof ApiError && e.status === 404 && e.code === "not_found";
}

/**
 * The content of a file's version is not on the server. Usually the version
 * was replaced and cleaned up while a pull was downloading it.
 */
export class MissingContentError extends ApiError {
  constructor(path: string, seq: number) {
    super(
      404,
      "not_found",
      `the server lost the content of ${path} (the version from change ${seq})`,
    );
    this.name = "MissingContentError";
  }
}
