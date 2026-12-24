// An in-memory stand-in for the Worker's vault routes, following plan §5.1:
// write-once chunks, compare-and-append commits (409 with the head on a stale
// `baseSeq`), paged commit listing and write-once checkpoints. Requests are
// validated with the protocol schemas. `client()` gives an ApiClient for one
// device; `transport()` serves the same logic over HTTP for HttpApiClient.

import {
  type CheckpointInfo,
  ChunkId,
  ErrorResponse,
  ListCommitsQuery,
  type ListCommitsResponse,
  MAX_CHUNK_OBJECT_BYTES,
  MissingChunksRequest,
  PushCommitRequest,
  Seq,
  type StoredCommit,
  VaultId,
} from "@r2os/protocol";
import { type ApiClient, ApiError, type PushCommitResult } from "../api.ts";
import type { HttpRequest, HttpResponse, HttpTransport } from "../http-api.ts";

interface VaultState {
  chunks: Map<string, Uint8Array>;
  commits: StoredCommit[];
  checkpoints: Map<number, { bytes: Uint8Array; createdAt: number }>;
}

export interface FakeServerStats {
  missingChunks: number;
  putChunk: number;
  chunksCreated: number;
  getChunk: number;
  pushCommit: number;
  conflicts: number;
  listCommits: number;
}

export class FakeServer {
  private readonly vaults = new Map<string, VaultState>();
  readonly stats: FakeServerStats = {
    missingChunks: 0,
    putChunk: 0,
    chunksCreated: 0,
    getChunk: 0,
    pushCommit: 0,
    conflicts: 0,
    listCommits: 0,
  };
  /** Runs before each push is checked, so a test can make another device win the race. */
  beforePush:
    ((vaultId: string, deviceId: string) => void | Promise<void>) | undefined;
  /** Page size of `listCommits` when the client does not ask for one. */
  pageSize = 1000;

  constructor(private readonly clock: { now(): number } = Date) {}

  head(vaultId: string): number {
    return this.vault(vaultId).commits.length;
  }

  commits(vaultId: string): StoredCommit[] {
    return [...this.vault(vaultId).commits];
  }

  chunkCount(vaultId: string): number {
    return this.vault(vaultId).chunks.size;
  }

  /** Forgets every commit after `seq`, as a malicious or broken server might. */
  rollback(vaultId: string, seq: number): void {
    this.vault(vaultId).commits.length = seq;
  }

  client(deviceId: string): ApiClient {
    return {
      missingChunks: async (v, ids) => this.missingChunks(v, ids),
      putChunk: async (v, id, body) => this.putChunk(v, id, body),
      getChunk: async (v, id) => this.getChunk(v, id),
      pushCommit: (v, req) => this.pushCommit(v, deviceId, req),
      listCommits: async (v, after, limit) => this.listCommits(v, after, limit),
      latestCheckpoint: async (v) => this.latestCheckpoint(v),
      getCheckpoint: async (v, seq) => this.getCheckpoint(v, seq),
      putCheckpoint: async (v, seq, body) => this.putCheckpoint(v, seq, body),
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
    return chunk.slice();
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
    const seq = vault.commits.length + 1;
    vault.commits.push({
      seq,
      deviceId,
      createdAt: this.clock.now(),
      payload: req.payload,
    });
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
    const n = Math.min(limit ?? this.pageSize, this.pageSize);
    return {
      commits: vault.commits.filter((c) => c.seq > after).slice(0, n),
      head: vault.commits.length,
    };
  }

  latestCheckpoint(vaultId: string): CheckpointInfo | null {
    const vault = this.vault(vaultId);
    const seqs = [...vault.checkpoints.keys()].sort((a, b) => a - b);
    const seq = seqs.at(-1);
    if (seq === undefined) return null;
    const cp = vault.checkpoints.get(seq)!;
    return { seq, size: cp.bytes.length, createdAt: cp.createdAt };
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
    if (vault.checkpoints.has(seq)) {
      throw new ApiError(409, "exists", "checkpoint exists");
    }
    vault.checkpoints.set(seq, {
      bytes: body.slice(),
      createdAt: this.clock.now(),
    });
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
      return res.ok
        ? json(201, { seq: res.seq })
        : json(409, { head: res.head });
    }
    if (route === "GET commits") {
      const q = validate(
        ListCommitsQuery,
        Object.fromEntries(url.searchParams),
      );
      return json(200, this.listCommits(vaultId, q.after, q.limit));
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
      v = { chunks: new Map(), commits: [], checkpoints: new Map() };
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
