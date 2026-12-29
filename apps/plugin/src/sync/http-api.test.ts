import { expect, test } from "bun:test";
import { managementMac } from "@privatesync/crypto";
import {
  bytesToBase64Url,
  type ChunkBatch,
  encodeChunkBatch,
  MANAGEMENT_PROOF_HEADER,
  managementProofMessage,
  MAX_BATCH_BYTES,
  parseManagementProof,
  routes,
} from "@privatesync/protocol";
import { ApiError, isBatchUnsupported, isCommitsPruned } from "./api.ts";
import { sha256Hex } from "./codec.ts";
import {
  HttpApiClient,
  type HttpRequest,
  type HttpResponse,
} from "./http-api.ts";

const vaultId = "vault_0123456789";
const chunk = "a".repeat(52);
const encode = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

function client(respond: (req: HttpRequest) => HttpResponse) {
  const requests: HttpRequest[] = [];
  const api = new HttpApiClient({
    baseUrl: "https://sync.example/",
    deviceToken: "tok",
    transport: async (req) => {
      requests.push(req);
      return respond(req);
    },
  });
  return { api, requests };
}

test("sends the bearer token and JSON bodies to the route paths", async () => {
  const { api, requests } = client(() => ({
    status: 200,
    body: encode({ missing: [chunk] }),
  }));
  expect(await api.missingChunks(vaultId, [chunk])).toEqual([chunk]);
  expect(requests[0]).toEqual({
    method: "POST",
    url: `https://sync.example/v1/vaults/${vaultId}/chunks/missing`,
    headers: {
      Authorization: "Bearer tok",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ids: [chunk] }),
  });
});

test("sends chunks as octet streams", async () => {
  const { api, requests } = client(() => ({
    status: 201,
    body: encode({ created: true }),
  }));
  expect(await api.putChunk(vaultId, chunk, Uint8Array.of(1, 2))).toEqual({
    created: true,
  });
  expect(requests[0]!.headers["Content-Type"]).toBe("application/octet-stream");
  expect(requests[0]!.body).toEqual(Uint8Array.of(1, 2));
});

test("asks for a batch of chunks and decodes the binary response", async () => {
  const other = "b".repeat(52);
  const batch: ChunkBatch = {
    chunks: new Map([[chunk, Uint8Array.of(1, 2)]]),
    missing: [other],
    leftOut: [],
  };
  let body = encodeChunkBatch(batch);
  const { api, requests } = client(() => ({ status: 200, body }));
  expect(await api.getChunks(vaultId, [chunk, other])).toEqual(batch);
  expect(requests[0]).toMatchObject({
    method: "POST",
    url: `https://sync.example/v1/vaults/${vaultId}/chunks/batch`,
    body: JSON.stringify({ ids: [chunk, other] }),
    // The transport's timeout allows for a full response.
    responseBytes: MAX_BATCH_BYTES,
  });
  body = body.slice(0, -1);
  await expect(api.getChunks(vaultId, [chunk, other])).rejects.toMatchObject({
    name: "ApiError",
    code: "bad_response",
  });
});

test("tells a Worker without the batch route from other errors", () => {
  const unsupported = (status: number, code: string) =>
    isBatchUnsupported(new ApiError(status, code, ""));
  expect(unsupported(405, "method_not_allowed")).toBe(true);
  expect(unsupported(404, "not_found")).toBe(true);
  expect(unsupported(404, "http_error")).toBe(true);
  expect(unsupported(404, "vault_not_found")).toBe(false);
  expect(unsupported(401, "invalid_token")).toBe(false);
  expect(unsupported(500, "internal")).toBe(false);
  expect(isBatchUnsupported(new Error("offline"))).toBe(false);
});

test("maps a commit 409 to the head", async () => {
  const { api } = client(() => ({ status: 409, body: encode({ head: 7 }) }));
  expect(await api.pushCommit(vaultId, { baseSeq: 3, payload: "AA" })).toEqual({
    ok: false,
    head: 7,
  });
});

test("maps a commit 409 missing_chunks to the missing IDs", async () => {
  const { api, requests } = client(() => ({
    status: 409,
    body: encode({
      error: { code: "missing_chunks", message: "upload them" },
      ids: [chunk],
    }),
  }));
  const request = { baseSeq: 3, payload: "AA", chunks: [chunk] };
  expect(await api.pushCommit(vaultId, request)).toEqual({
    ok: false,
    missing: [chunk],
  });
  expect(JSON.parse(String(requests[0]!.body))).toEqual(request);
});

test("puts the commit query in the URL", async () => {
  const { api, requests } = client(() => ({
    status: 200,
    body: encode({ commits: [], head: 0 }),
  }));
  await api.listCommits(vaultId, 12, 50);
  expect(requests[0]!.url).toBe(
    `https://sync.example/v1/vaults/${vaultId}/commits?after=12&limit=50`,
  );
});

test("turns error responses into ApiError", async () => {
  const { api } = client(() => ({
    status: 404,
    body: encode({ error: { code: "not_found", message: "no such chunk" } }),
  }));
  const err = await api.getChunk(vaultId, chunk).catch((e) => e);
  expect(err).toBeInstanceOf(ApiError);
  expect(err).toMatchObject({ status: 404, code: "not_found" });
});

test("rejects malformed responses", async () => {
  const { api } = client(() => ({ status: 200, body: encode({ nope: 1 }) }));
  await expect(api.latestCheckpoint(vaultId)).rejects.toMatchObject({
    code: "bad_response",
  });
});

test("cleanup requests: status, chunk pages, and gc with a proof", async () => {
  const status = {
    head: 3,
    prunedBefore: 2,
    cleanedSeq: 2,
    unfinished: false,
    ageMs: 5,
  };
  const page = { chunks: [], cursor: "next page" };
  const done = {
    deleted: 1,
    kept: 0,
    prunedCommits: 0,
    prunedCheckpoints: 0,
    more: false,
  };
  const { api, requests } = client((req) => ({
    status: 200,
    body: encode(
      req.url.endsWith("/gc")
        ? done
        : req.url.endsWith("/cleanup")
          ? status
          : page,
    ),
  }));
  expect(await api.cleanupStatus(vaultId)).toEqual(status);
  expect(await api.listChunks(vaultId)).toEqual(page);
  await api.listChunks(vaultId, "next page");
  const base = `https://sync.example/v1/vaults/${vaultId}`;
  expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
    `GET ${base}/cleanup`,
    `GET ${base}/chunks`,
    `GET ${base}/chunks?cursor=next+page`,
  ]);

  const key = new Uint8Array(32).fill(3);
  const request = { step: "delete", seq: 5, chunks: [chunk] } as const;
  expect(await api.gc(vaultId, { ...request, chunks: [chunk] }, key)).toEqual(
    done,
  );
  const sent = requests[3]!;
  expect(sent.body).toBe(JSON.stringify(request));
  expect(sent.headers.Authorization).toBe("Bearer tok");
  const proof = parseManagementProof(sent.headers[MANAGEMENT_PROOF_HEADER]!)!;
  expect(Math.abs(Date.now() - proof.timestamp)).toBeLessThan(60_000);
  const message = managementProofMessage({
    method: "POST",
    path: routes.gc(vaultId),
    bodySha256: sha256Hex(new TextEncoder().encode(String(sent.body))),
    timestamp: proof.timestamp,
    nonce: proof.nonce,
  });
  expect(proof.mac).toBe(bytesToBase64Url(managementMac(key, message)));
});

test("a 410 commits_pruned is recognisable", async () => {
  const { api } = client(() => ({
    status: 410,
    body: encode({ error: { code: "commits_pruned", message: "pruned" } }),
  }));
  const error = await api.listCommits(vaultId, 0).catch((e) => e);
  expect(isCommitsPruned(error)).toBe(true);
  expect(isCommitsPruned(new ApiError(410, "seq_pruned", ""))).toBe(false);
});
