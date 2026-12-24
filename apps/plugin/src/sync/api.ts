// The vault routes of the v1 API (plan §5.1) as the sync engine uses them.
// `HttpApiClient` implements this over HTTP; tests use `FakeServer`.

import type {
  CheckpointInfo,
  ListCommitsResponse,
  PushCommitRequest,
  PutChunkResponse,
} from "@r2os/protocol";

/** The result of `POST /commits`: the new seq, or the head on a 409. */
export type PushCommitResult =
  { ok: true; seq: number } | { ok: false; head: number };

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
  /** `POST /v1/vaults/:v/commits`. Accepted only if `baseSeq` is the head. */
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
