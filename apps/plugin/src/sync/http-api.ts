// `ApiClient` over HTTP. The transport is injectable: the plugin passes one
// built on Obsidian's `requestUrl` (which is not subject to CORS, plan §5.2);
// `fetchTransport` works anywhere `fetch` does.

import {
  type ChunkBatch,
  CleanupStatusResponse,
  CommitConflictResponse,
  CommitMissingChunksResponse,
  decodeChunkBatch,
  ErrorResponse,
  type GcRequest,
  GcResponse,
  LatestCheckpointResponse,
  ListChunksResponse,
  ListCommitsResponse,
  MANAGEMENT_PROOF_HEADER,
  MAX_BATCH_BYTES,
  MAX_CHECKPOINT_OBJECT_BYTES,
  MAX_CHUNK_OBJECT_BYTES,
  MissingChunksResponse,
  OCTET_STREAM,
  type PushCommitRequest,
  PushCommitResponse,
  PutChunkResponse,
  routes,
} from "@privatesync/protocol";
import {
  ApiError,
  type CleanupApiClient,
  type PushCommitResult,
} from "./api.ts";
import { managementProof } from "./management.ts";

export interface HttpRequest {
  method: "GET" | "POST" | "PUT" | "DELETE";
  url: string;
  headers: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer>;
  /**
   * The largest response expected, in bytes, for downloads such as chunks. A
   * transport with timeouts waits longer for a bigger one.
   */
  responseBytes?: number;
}

export interface HttpResponse {
  status: number;
  body: Uint8Array;
}

/** Sends a request and returns the response whatever its status. */
export type HttpTransport = (request: HttpRequest) => Promise<HttpResponse>;

export function fetchTransport(
  fetchFn: (url: string, init: RequestInit) => Promise<Response> = (
    url,
    init,
  ) => globalThis.fetch(url, init),
): HttpTransport {
  return async (req) => {
    const res = await fetchFn(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
    });
    return {
      status: res.status,
      body: new Uint8Array(await res.arrayBuffer()),
    };
  };
}

export interface HttpApiClientOptions {
  /** The Worker's URL, for example `https://sync.example.com`. */
  baseUrl: string;
  deviceToken: string;
  transport?: HttpTransport;
  /** The clock management proofs carry. */
  now?: () => number;
}

const decoder = new TextDecoder();

interface Schema<T> {
  parse(value: unknown): T;
}

export class HttpApiClient implements CleanupApiClient {
  private readonly baseUrl: string;
  private readonly transport: HttpTransport;

  constructor(private readonly options: HttpApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.transport = options.transport ?? fetchTransport();
  }

  async missingChunks(vaultId: string, ids: string[]): Promise<string[]> {
    const res = await this.send("POST", routes.missingChunks(vaultId), { ids });
    return this.json(res, MissingChunksResponse).missing;
  }

  async putChunk(vaultId: string, id: string, envelope: Uint8Array) {
    const res = await this.send("PUT", routes.chunk(vaultId, id), envelope);
    return this.json(res, PutChunkResponse);
  }

  async getChunk(vaultId: string, id: string): Promise<Uint8Array> {
    return this.bytes(
      await this.send("GET", routes.chunk(vaultId, id), undefined, {
        responseBytes: MAX_CHUNK_OBJECT_BYTES,
      }),
    );
  }

  async getChunks(vaultId: string, ids: string[]): Promise<ChunkBatch> {
    const res = await this.send(
      "POST",
      routes.chunkBatch(vaultId),
      { ids },
      { responseBytes: MAX_BATCH_BYTES },
    );
    const body = this.bytes(res);
    try {
      return decodeChunkBatch(body, ids);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      throw new ApiError(res.status, "bad_response", why);
    }
  }

  async pushCommit(
    vaultId: string,
    request: PushCommitRequest,
  ): Promise<PushCommitResult> {
    const res = await this.send("POST", routes.commits(vaultId), request);
    if (res.status === 409) {
      const missing = safeParse(res, CommitMissingChunksResponse);
      if (missing) return { ok: false, missing: missing.ids };
      return { ok: false, head: parse(res, CommitConflictResponse).head };
    }
    return { ok: true, seq: this.json(res, PushCommitResponse).seq };
  }

  async listCommits(vaultId: string, after: number, limit?: number) {
    const query = new URLSearchParams({ after: String(after) });
    if (limit !== undefined) query.set("limit", String(limit));
    const res = await this.send("GET", `${routes.commits(vaultId)}?${query}`);
    return this.json(res, ListCommitsResponse);
  }

  async latestCheckpoint(vaultId: string) {
    const res = await this.send("GET", routes.latestCheckpoint(vaultId));
    return this.json(res, LatestCheckpointResponse).checkpoint;
  }

  async getCheckpoint(vaultId: string, seq: number): Promise<Uint8Array> {
    return this.bytes(
      await this.send("GET", routes.checkpoint(vaultId, seq), undefined, {
        responseBytes: MAX_CHECKPOINT_OBJECT_BYTES,
      }),
    );
  }

  async putCheckpoint(
    vaultId: string,
    seq: number,
    envelope: Uint8Array,
  ): Promise<void> {
    this.ok(await this.send("PUT", routes.checkpoint(vaultId, seq), envelope));
  }

  async cleanupStatus(vaultId: string) {
    const res = await this.send("GET", routes.cleanup(vaultId));
    return this.json(res, CleanupStatusResponse);
  }

  async listChunks(vaultId: string, cursor?: string) {
    const query = cursor ? `?${new URLSearchParams({ cursor })}` : "";
    const res = await this.send("GET", routes.chunks(vaultId) + query);
    return this.json(res, ListChunksResponse);
  }

  async gc(vaultId: string, request: GcRequest, managementKey: Uint8Array) {
    const path = routes.gc(vaultId);
    const proof = managementProof(managementKey, {
      method: "POST",
      path,
      body: JSON.stringify(request),
      timestamp: (this.options.now ?? Date.now)(),
    });
    const res = await this.send("POST", path, request, {
      headers: { [MANAGEMENT_PROOF_HEADER]: proof },
    });
    return this.json(res, GcResponse);
  }

  private send(
    method: HttpRequest["method"],
    path: string,
    body?: unknown,
    extra: {
      headers?: Record<string, string>;
      responseBytes?: number;
    } = {},
  ): Promise<HttpResponse> {
    const headers: Record<string, string> = {
      ...extra.headers,
      Authorization: `Bearer ${this.options.deviceToken}`,
    };
    let encoded: HttpRequest["body"];
    if (body instanceof Uint8Array) {
      headers["Content-Type"] = OCTET_STREAM;
      encoded = new Uint8Array(body);
    } else if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      encoded = JSON.stringify(body);
    }
    return this.transport({
      method,
      url: this.baseUrl + path,
      headers,
      body: encoded,
      ...(extra.responseBytes !== undefined
        ? { responseBytes: extra.responseBytes }
        : {}),
    });
  }

  private ok(res: HttpResponse): void {
    if (res.status >= 200 && res.status < 300) return;
    let code = "http_error";
    let message = "";
    try {
      const err = ErrorResponse.parse(JSON.parse(decoder.decode(res.body)));
      code = err.error.code;
      message = err.error.message;
    } catch {
      // Not an ErrorResponse body; report the status alone.
    }
    throw new ApiError(res.status, code, message);
  }

  private json<T>(res: HttpResponse, schema: Schema<T>): T {
    this.ok(res);
    return parse(res, schema);
  }

  private bytes(res: HttpResponse): Uint8Array {
    this.ok(res);
    return res.body;
  }
}

function safeParse<T>(
  res: HttpResponse,
  schema: {
    safeParse(v: unknown): { success: true; data: T } | { success: false };
  },
): T | null {
  try {
    const result = schema.safeParse(JSON.parse(decoder.decode(res.body)));
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

function parse<T>(res: HttpResponse, schema: Schema<T>): T {
  try {
    return schema.parse(JSON.parse(decoder.decode(res.body)));
  } catch {
    throw new ApiError(res.status, "bad_response", "malformed response body");
  }
}
