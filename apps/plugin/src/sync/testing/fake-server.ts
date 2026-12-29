// An in-memory stand-in for the Worker's vault routes, following plan §5.1:
// write-once chunks, read one at a time or in batches, compare-and-append commits (409 with the head on a stale
// `baseSeq`, 409 `missing_chunks` if a listed chunk is not stored), paged
// commit listing, write-once checkpoints and GC (pruning, with 410
// `commits_pruned` for pruned ranges; chunks a commit after the request's
// `head` lists are kept). Requests are
// validated with the protocol schemas. `client()` gives an ApiClient for one
// device; `transport()` serves the same logic over HTTP for HttpApiClient.

import {
  ADMIN_SECRET_HEADER,
  type CheckpointInfo,
  type ChunkBatch,
  ChunkBatchRequest,
  ChunkId,
  encodeChunkBatch,
  ErrorResponse,
  GcRequest,
  type GcResponse,
  ListCommitsQuery,
  type ListCommitsResponse,
  MAX_BATCH_BYTES,
  MAX_CHUNK_OBJECT_BYTES,
  MissingChunksRequest,
  PushCommitRequest,
  Seq,
  type StoredCommit,
  VaultId,
} from "@privatesync/protocol";
import { ApiError, type GcApiClient, type PushCommitResult } from "../api.ts";
import type { HttpRequest, HttpResponse, HttpTransport } from "../http-api.ts";

interface VaultState {
  chunks: Map<string, Uint8Array>;
  /** The highest seq of a commit that lists each chunk. */
  refSeq: Map<string, number>;
  commits: StoredCommit[];
  checkpoints: Map<number, { bytes: Uint8Array; createdAt: number }>;
  /** Commits and checkpoints below this seq were pruned. */
  prunedBefore: number;
}

export interface FakeServerStats {
  missingChunks: number;
  putChunk: number;
  chunksCreated: number;
  /** Single-chunk requests. */
  getChunk: number;
  /** Batch requests, including any an old Worker refused. */
  getChunks: number;
  /** Chunks sent, by either route. */
  chunksSent: number;
  pushCommit: number;
  conflicts: number;
  /** Pushes refused with 409 `missing_chunks`. */
  missingChunkPushes: number;
  listCommits: number;
}

export class FakeServer {
  private readonly vaults = new Map<string, VaultState>();
  readonly stats: FakeServerStats = {
    missingChunks: 0,
    putChunk: 0,
    chunksCreated: 0,
    getChunk: 0,
    getChunks: 0,
    chunksSent: 0,
    pushCommit: 0,
    conflicts: 0,
    missingChunkPushes: 0,
    listCommits: 0,
  };
  /** Runs before each push is checked, so a test can make another device win the race. */
  beforePush:
    ((vaultId: string, deviceId: string) => void | Promise<void>) | undefined;
  /** Page size of `listCommits` when the client does not ask for one. */
  pageSize = 1000;
  /** Whether the `chunks/batch` route exists. Turn it off for an old Worker. */
  hasBatchRoute = true;
  /** The IDs of each batch request served, in order. */
  readonly batches: string[][] = [];
  /** What `gc` wants in its admin secret argument or header. */
  adminSecret = "admin secret";

  constructor(private readonly clock: { now(): number } = Date) {}

  head(vaultId: string): number {
    return this.vault(vaultId).commits.length;
  }

  /** The commits still stored (GC prunes the ones below `prunedBefore`). */
  commits(vaultId: string): StoredCommit[] {
    const vault = this.vault(vaultId);
    return vault.commits.filter((c) => c.seq >= vault.prunedBefore);
  }

  chunkCount(vaultId: string): number {
    return this.vault(vaultId).chunks.size;
  }

  hasChunk(vaultId: string, id: string): boolean {
    return this.vault(vaultId).chunks.has(id);
  }

  chunkIds(vaultId: string): string[] {
    return [...this.vault(vaultId).chunks.keys()];
  }

  /** Forgets every commit after `seq`, as a malicious or broken server might. */
  rollback(vaultId: string, seq: number): void {
    this.vault(vaultId).commits.length = seq;
  }

  client(deviceId: string): GcApiClient {
    return {
      missingChunks: async (v, ids) => this.missingChunks(v, ids),
      putChunk: async (v, id, body) => this.putChunk(v, id, body),
      getChunk: async (v, id) => this.getChunk(v, id),
      getChunks: async (v, ids) => this.getChunks(v, ids),
      pushCommit: (v, req) => this.pushCommit(v, deviceId, req),
      listCommits: async (v, after, limit) => this.listCommits(v, after, limit),
      latestCheckpoint: async (v) => this.latestCheckpoint(v),
      getCheckpoint: async (v, seq) => this.getCheckpoint(v, seq),
      putCheckpoint: async (v, seq, body) => this.putCheckpoint(v, seq, body),
      listCheckpoints: async (v) => this.listCheckpoints(v),
      gc: async (v, req, secret) => this.gc(v, req, secret),
    };
  }

  // --- route logic ------------------------------------------------------

  missingChunks(vaultId: string, ids: string[]): string[] {
    this.stats.missingChunks++;
    const req = validate(MissingChunksRequest, { ids });
    const vault = this.vault(vaultId);
    return req.ids.filter((id) => !vault.chunks.has(id));
  }

  putChunk(
    vaultId: string,
    id: string,
    body: Uint8Array,
  ): { created: boolean } {
    this.stats.putChunk++;
    validate(ChunkId, id);
    if (body.length === 0 || body.length > MAX_CHUNK_OBJECT_BYTES) {
      throw new ApiError(413, "too_large", "chunk size out of range");
    }
    const vault = this.vault(vaultId);
    if (vault.chunks.has(id)) return { created: false };
    vault.chunks.set(id, body.slice());
    this.stats.chunksCreated++;
    return { created: true };
  }

  getChunk(vaultId: string, id: string): Uint8Array {
    this.stats.getChunk++;
    const chunk = this.vault(vaultId).chunks.get(validate(ChunkId, id));
    if (!chunk) throw new ApiError(404, "not_found", "no such chunk");
    this.stats.chunksSent++;
    return chunk.slice();
  }

  getChunks(vaultId: string, ids: string[]): ChunkBatch {
    this.stats.getChunks++;
    if (!this.hasBatchRoute) {
      throw new ApiError(405, "method_not_allowed", "POST is not allowed here");
    }
    const req = validate(ChunkBatchRequest, { ids });
    this.batches.push(req.ids);
    const stored = this.vault(vaultId).chunks;
    const batch: ChunkBatch = { chunks: new Map(), missing: [], leftOut: [] };
    let bytes = 0;
    let full = false;
    for (const id of new Set(req.ids)) {
      const chunk = stored.get(id);
      if (full) batch.leftOut.push(id);
      else if (!chunk) batch.missing.push(id);
      else if (bytes + chunk.length > MAX_BATCH_BYTES) {
        full = true;
        batch.leftOut.push(id);
      } else {
        bytes += chunk.length;
        batch.chunks.set(id, chunk.slice());
      }
    }
    this.stats.chunksSent += batch.chunks.size;
    return batch;
  }

  /** Replaces a stored chunk's bytes, as a broken disk might. */
  corruptChunk(vaultId: string, id: string, bytes: Uint8Array): void {
    this.vault(vaultId).chunks.set(id, bytes);
  }

  /** Deletes a stored chunk behind the devices' back. */
  loseChunk(vaultId: string, id: string): void {
    this.vault(vaultId).chunks.delete(id);
  }

  async pushCommit(
    vaultId: string,
    deviceId: string,
    request: unknown,
  ): Promise<PushCommitResult> {
    this.stats.pushCommit++;
    const req = validate(PushCommitRequest, request);
    await this.beforePush?.(vaultId, deviceId);
    const vault = this.vault(vaultId);
    if (req.baseSeq !== vault.commits.length) {
      this.stats.conflicts++;
      return { ok: false, head: vault.commits.length };
    }
    if (req.chunks) {
      const missing = [...new Set(req.chunks)].filter(
        (id) => !vault.chunks.has(id),
      );
      if (missing.length > 0) {
        this.stats.missingChunkPushes++;
        return { ok: false, missing };
      }
    }
    const seq = vault.commits.length + 1;
    const stored: StoredCommit = {
      seq,
      deviceId,
      createdAt: this.clock.now(),
      payload: req.payload,
    };
    if (req.chunks) {
      stored.chunks = [...req.chunks];
      for (const id of req.chunks) vault.refSeq.set(id, seq);
    }
    vault.commits.push(stored);
    return { ok: true, seq };
  }

  /** Appends a commit directly, as another device would. */
  appendRaw(vaultId: string, deviceId: string, payload: string): number {
    const vault = this.vault(vaultId);
    const seq = vault.commits.length + 1;
    vault.commits.push({ seq, deviceId, createdAt: this.clock.now(), payload });
    return seq;
  }

  listCommits(
    vaultId: string,
    after: number,
    limit?: number,
  ): ListCommitsResponse {
    this.stats.listCommits++;
    validate(Seq, after);
    const vault = this.vault(vaultId);
    if (after + 1 < vault.prunedBefore) {
      throw new ApiError(410, "commits_pruned", "commits were pruned");
    }
    const n = Math.min(limit ?? this.pageSize, this.pageSize);
    return {
      commits: vault.commits.filter((c) => c.seq > after).slice(0, n),
      head: vault.commits.length,
    };
  }

  latestCheckpoint(vaultId: string): CheckpointInfo | null {
    return this.listCheckpoints(vaultId).at(-1) ?? null;
  }

  listCheckpoints(vaultId: string): CheckpointInfo[] {
    const vault = this.vault(vaultId);
    return [...vault.checkpoints.entries()]
      .sort(([a], [b]) => a - b)
      .map(([seq, cp]) => ({
        seq,
        size: cp.bytes.length,
        createdAt: cp.createdAt,
      }));
  }

  getCheckpoint(vaultId: string, seq: number): Uint8Array {
    const cp = this.vault(vaultId).checkpoints.get(seq);
    if (!cp) throw new ApiError(404, "not_found", "no such checkpoint");
    return cp.bytes.slice();
  }

  putCheckpoint(vaultId: string, seq: number, body: Uint8Array): void {
    const vault = this.vault(vaultId);
    validate(Seq, seq);
    if (seq > vault.commits.length) {
      throw new ApiError(400, "bad_request", "checkpoint above head");
    }
    if (seq < vault.prunedBefore) {
      throw new ApiError(410, "seq_pruned", "seq was pruned");
    }
    if (vault.checkpoints.has(seq)) {
      throw new ApiError(409, "exists", "checkpoint exists");
    }
    vault.checkpoints.set(seq, {
      bytes: body.slice(),
      createdAt: this.clock.now(),
    });
  }

  /** The GC log, one entry per call, for tests. */
  readonly gcRequests: GcRequest[] = [];

  gc(vaultId: string, request: unknown, adminSecret: string): GcResponse {
    if (adminSecret !== this.adminSecret) {
      throw new ApiError(403, "invalid_admin_secret", "wrong admin secret");
    }
    const req = validate(GcRequest, request);
    this.gcRequests.push(req);
    const vault = this.vault(vaultId);
    let prunedCommits = 0;
    let prunedCheckpoints = 0;
    if (req.pruneBefore !== undefined) {
      if (!vault.checkpoints.has(req.pruneBefore)) {
        throw new ApiError(409, "no_checkpoint", "no checkpoint there");
      }
      prunedCommits = vault.commits.filter(
        (c) => c.seq >= vault.prunedBefore && c.seq < req.pruneBefore!,
      ).length;
      for (const seq of [...vault.checkpoints.keys()]) {
        if (seq < req.pruneBefore) {
          vault.checkpoints.delete(seq);
          prunedCheckpoints++;
        }
      }
      vault.prunedBefore = Math.max(vault.prunedBefore, req.pruneBefore);
    }
    let deleted = 0;
    let kept = 0;
    for (const id of new Set(req.chunks)) {
      if (req.head !== undefined && (vault.refSeq.get(id) ?? 0) > req.head) {
        kept++;
      } else if (vault.chunks.delete(id)) {
        deleted++;
      }
    }
    return { deleted, kept, prunedCommits, prunedCheckpoints };
  }

  // --- HTTP -------------------------------------------------------------

  /** Serves the routes over HTTP. The bearer token is taken as the device ID. */
  transport(): HttpTransport {
    return async (req) => {
      try {
        return await this.route(req);
      } catch (e) {
        const status = e instanceof ApiError ? e.status : 500;
        const code = e instanceof ApiError ? e.code : "internal";
        const body: ErrorResponse = {
          error: { code, message: String(e) },
        };
        return json(status, body);
      }
    };
  }

  private async route(req: HttpRequest): Promise<HttpResponse> {
    const auth = req.headers.Authorization ?? "";
    if (!auth.startsWith("Bearer ")) {
      throw new ApiError(401, "unauthorized", "missing token");
    }
    const deviceId = auth.slice("Bearer ".length);
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/v1\/vaults\/([^/]+)\/(.+)$/);
    if (!m) throw new ApiError(404, "not_found", "no such route");
    const vaultId = m[1]!;
    const rest = m[2]!;
    const route = `${req.method} ${rest}`;
    const bytes = () => {
      if (!(req.body instanceof Uint8Array)) {
        throw new ApiError(400, "bad_request", "expected bytes");
      }
      return req.body;
    };
    const body = () => JSON.parse(String(req.body)) as unknown;

    if (route === "POST chunks/missing") {
      const { ids } = validate(MissingChunksRequest, body());
      return json(200, { missing: this.missingChunks(vaultId, ids) });
    }
    if (route === "POST chunks/batch") {
      const { ids } = body() as { ids: string[] };
      const batch = this.getChunks(vaultId, ids);
      return { status: 200, body: encodeChunkBatch(batch) };
    }
    let p = rest.match(/^chunks\/([^/]+)$/);
    if (p && req.method === "PUT") {
      const res = this.putChunk(vaultId, p[1]!, bytes());
      return json(res.created ? 201 : 200, res);
    }
    if (p && req.method === "GET") {
      return { status: 200, body: this.getChunk(vaultId, p[1]!) };
    }
    if (route === "POST commits") {
      const res = await this.pushCommit(vaultId, deviceId, body());
      if (res.ok) return json(201, { seq: res.seq });
      if ("head" in res) return json(409, { head: res.head });
      return json(409, {
        error: { code: "missing_chunks", message: "chunks are missing" },
        ids: res.missing,
      });
    }
    if (route === "GET commits") {
      const q = validate(
        ListCommitsQuery,
        Object.fromEntries(url.searchParams),
      );
      return json(200, this.listCommits(vaultId, q.after, q.limit));
    }
    if (route === "GET checkpoints") {
      return json(200, { checkpoints: this.listCheckpoints(vaultId) });
    }
    if (route === "POST gc") {
      const secret = req.headers[ADMIN_SECRET_HEADER] ?? "";
      return json(200, this.gc(vaultId, body(), secret));
    }
    if (route === "GET checkpoints/latest") {
      return json(200, { checkpoint: this.latestCheckpoint(vaultId) });
    }
    p = rest.match(/^checkpoints\/(\d+)$/);
    if (p && req.method === "GET") {
      return { status: 200, body: this.getCheckpoint(vaultId, Number(p[1])) };
    }
    if (p && req.method === "PUT") {
      this.putCheckpoint(vaultId, Number(p[1]), bytes());
      return json(201, { seq: Number(p[1]) });
    }
    throw new ApiError(404, "not_found", "no such route");
  }

  private vault(vaultId: string): VaultState {
    validate(VaultId, vaultId);
    let v = this.vaults.get(vaultId);
    if (!v) {
      v = {
        chunks: new Map(),
        refSeq: new Map(),
        commits: [],
        checkpoints: new Map(),
        prunedBefore: 0,
      };
      this.vaults.set(vaultId, v);
    }
    return v;
  }
}

function validate<T>(
  schema: {
    safeParse(v: unknown): { success: true; data: T } | { success: false };
  },
  value: unknown,
): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw new ApiError(400, "bad_request", "invalid request");
  return result.data;
}

function json(status: number, value: unknown): HttpResponse {
  return { status, body: new TextEncoder().encode(JSON.stringify(value)) };
}
