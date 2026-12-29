// Vault routes of the v1 API (§5.1): chunks and checkpoints in R2, the commit
// log and WebSocket in VaultDO, and GC. Every route needs a device token and a
// vault that is in AccountDO's registry. Only `POST gc` deletes anything.
//
// VaultDO's chunk registry (see vault.ts) tracks which chunks are stored, so
// commits are checked against it without R2 calls. R2 is asked only about
// chunk IDs the registry has never seen: chunks stored before it existed.

import {
  ADMIN_SECRET_HEADER,
  API_PREFIX,
  ChunkBatchRequest,
  ChunkId,
  GcRequest,
  ListCommitsQuery,
  MAX_BATCH_BYTES,
  MAX_CHECKPOINT_OBJECT_BYTES,
  MAX_CHUNK_OBJECT_BYTES,
  MAX_COMMIT_REQUEST_BYTES,
  MissingChunksRequest,
  OCTET_STREAM,
  PushCommitRequest,
  Seq,
  VaultId,
  checkpointKey,
  checkpointsPrefix,
  chunkKey,
  encodeChunkBatch,
  type CommitConflictResponse,
  type CommitMissingChunksResponse,
  type GcResponse,
  type LatestCheckpointResponse,
  type ListCheckpointsResponse,
  type ListCommitsResponse,
  type MissingChunksResponse,
  type PushCommitResponse,
  type PutCheckpointResponse,
  type PutChunkResponse,
} from "@privatesync/protocol";
import { ifAbsent, mapLimit, type BlobBody, type BlobStore } from "./blobs.ts";
import { HttpError, json, readBytes, readJson } from "./http.ts";
import {
  deviceRoute,
  isWebSocketUpgrade,
  type DeviceContext,
  type Method,
  type Route,
  type VaultStub,
} from "./router.ts";
import { secretsEqual } from "./secrets.ts";
import type { RecordCheckpointResult } from "./vault.ts";

/** Most R2 calls one request has in flight at once. */
const R2_CONCURRENCY = 32;

/**
 * Most R2 heads one request makes for chunk IDs the registry has never seen.
 * With the few Durable Object calls a route makes, this stays under the
 * Workers limit of 1000 subrequests per request. IDs past it count as
 * missing, so the client uploads them; the write-once PUT keeps what exists.
 */
export const MAX_R2_HEADS = 990;

/**
 * Chunks of a batch read from R2 at once: as many connections as Workers lets
 * one request have waiting for a response.
 */
const BATCH_R2_CONCURRENCY = 6;

/** How many times a chunk PUT writes before giving up on a tombstone. */
const MAX_CHUNK_WRITES = 3;

/** Context of a vault route: the device is authenticated, the vault known. */
interface VaultContext extends DeviceContext {
  vaultId: string;
  vault: VaultStub;
}

/**
 * A route under `/v1/vaults/:vault`. Checks the vault ID and that the vault
 * is in the registry before `handler` runs; `beforeVault` runs first, after
 * the device-token check.
 */
function vaultRoute(
  method: Method,
  suffix: string,
  handler: (ctx: VaultContext) => Promise<Response>,
  beforeVault?: (ctx: DeviceContext) => Promise<void>,
): Route {
  return deviceRoute(
    method,
    `${API_PREFIX}/vaults/:vault${suffix}`,
    async (ctx) => {
      await beforeVault?.(ctx);
      const vaultId = parseParam(VaultId, ctx.params.vault, "vault ID");
      if (!(await ctx.services.account.hasVault(vaultId))) {
        throw new HttpError(404, "vault_not_found", `no vault ${vaultId}`);
      }
      return handler({ ...ctx, vaultId, vault: ctx.services.vault(vaultId) });
    },
  );
}

function parseParam<T>(
  schema: {
    safeParse(v: unknown): { success: true; data: T } | { success: false };
  },
  value: unknown,
  what: string,
): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new HttpError(400, "invalid_request", `invalid ${what}`);
  }
  return result.data;
}

/** `:seq` as a number. Only plain decimal is accepted. */
function seqParam(value: string | undefined): number {
  if (!value || !/^(0|[1-9][0-9]{0,15})$/.test(value)) {
    throw new HttpError(400, "invalid_request", "invalid seq");
  }
  return parseParam(Seq, Number(value), "seq");
}

function blobResponse(blob: BlobBody): Response {
  return new Response(blob.body, {
    headers: {
      "Content-Type": OCTET_STREAM,
      "Content-Length": String(blob.size),
    },
  });
}

/** Checks `ADMIN_SECRET_HEADER` against `ADMIN_SECRET`. */
async function requireAdminSecret({ request, services }: DeviceContext) {
  if (!services.adminSecret) {
    throw new HttpError(500, "misconfigured", "ADMIN_SECRET is not set");
  }
  const given = request.headers.get(ADMIN_SECRET_HEADER) ?? "";
  if (!given || !(await secretsEqual(given, services.adminSecret))) {
    throw new HttpError(
      403,
      "invalid_admin_secret",
      `${ADMIN_SECRET_HEADER} is missing or wrong`,
    );
  }
}

function checkpointError(
  seq: number,
  result: Exclude<RecordCheckpointResult, "recorded">,
): HttpError {
  switch (result) {
    case "exists":
      return new HttpError(
        409,
        "checkpoint_exists",
        `seq ${seq} already has a checkpoint`,
      );
    case "pruned":
      return new HttpError(410, "seq_pruned", `seq ${seq} was pruned`);
    case "above_head":
      return new HttpError(
        400,
        "seq_above_head",
        `seq ${seq} is above the head`,
      );
  }
}

/**
 * Heads up to {@link MAX_R2_HEADS} of `ids` in R2 and records the ones that
 * exist in the registry. Returns the IDs now `stored`.
 */
async function adoptFromR2(
  ctx: VaultContext,
  ids: string[],
): Promise<Set<string>> {
  const checked = ids.slice(0, MAX_R2_HEADS);
  const found = await mapLimit(checked, R2_CONCURRENCY, (id) =>
    ctx.services.bucket.head(chunkKey(ctx.vaultId, id)),
  );
  const present = checked.filter((_, i) => found[i] !== null);
  if (present.length === 0) return new Set();
  return new Set(await ctx.vault.adoptChunks(present));
}

/** Deletes every R2 checkpoint of the vault below seq `before`. */
async function deleteCheckpointsBefore(
  bucket: BlobStore,
  vaultId: string,
  before: number,
) {
  const prefix = checkpointsPrefix(vaultId);
  const end = checkpointKey(vaultId, before);
  let cursor: string | undefined;
  for (;;) {
    const page = await bucket.list({ prefix, cursor });
    const keys = page.objects.map((o) => o.key).filter((k) => k < end);
    if (keys.length > 0) await bucket.delete(keys);
    // Keys list in seq order, so once one is at or past `end` we are done.
    if (keys.length < page.objects.length || !page.truncated) return;
    cursor = page.cursor;
  }
}

export const vaultRoutes: Route[] = [
  // --- Chunks ---------------------------------------------------------------

  vaultRoute("POST", "/chunks/missing", async (ctx) => {
    const { ids } = await readJson(ctx.request, MissingChunksRequest);
    const unique = [...new Set(ids)];
    if (unique.length === 0) return json({ missing: [] });
    // Chunks GC is deleting or has deleted count as missing.
    const { stored, unknown } = await ctx.vault.classifyChunks(unique);
    const have = new Set(stored);
    if (unknown.length > 0) {
      for (const id of await adoptFromR2(ctx, unknown)) have.add(id);
    }
    const missing = unique.filter((id) => !have.has(id));
    return json({ missing } satisfies MissingChunksResponse);
  }),

  vaultRoute("PUT", "/chunks/:id", async (ctx) => {
    const id = parseParam(ChunkId, ctx.params.id, "chunk ID");
    const body = await readBytes(ctx.request, MAX_CHUNK_OBJECT_BYTES);
    const key = chunkKey(ctx.vaultId, id);
    let created = false;
    let generation: number | undefined;
    for (let write = 1; ; write++) {
      // Write-once: R2 stores the chunk only if the key is free. A repeat PUT
      // gets `created: false` and the stored chunk is left as it is.
      const stored = await ctx.services.bucket.put(key, body, {
        onlyIf: ifAbsent(),
        httpMetadata: { contentType: OCTET_STREAM },
      });
      created ||= stored !== null;
      const recorded = await ctx.vault.recordChunk(id, generation);
      if (recorded.status === "ok") break;
      // `retry`: GC deleted the chunk, perhaps after the write above found it
      // still there. Write again, now that the delete is over.
      if (recorded.status === "busy" || write >= MAX_CHUNK_WRITES) {
        throw new HttpError(
          503,
          "chunk_busy",
          "GC is deleting this chunk; upload it again shortly",
          { "Retry-After": "1" },
        );
      }
      generation = recorded.generation;
    }
    return json({ created } satisfies PutChunkResponse, created ? 201 : 200);
  }),

  vaultRoute("GET", "/chunks/:id", async (ctx) => {
    const id = parseParam(ChunkId, ctx.params.id, "chunk ID");
    const blob = await ctx.services.bucket.get(chunkKey(ctx.vaultId, id));
    if (!blob) throw new HttpError(404, "not_found", `no chunk ${id}`);
    return blobResponse(blob);
  }),

  // Reads up to MAX_BATCH_IDS chunks in one request. Like the single GET, it
  // asks only R2, not the registry.
  vaultRoute("POST", "/chunks/batch", async (ctx) => {
    const { ids } = await readJson(ctx.request, ChunkBatchRequest);
    const chunks = new Map<string, Uint8Array>();
    const missing: string[] = [];
    const leftOut: string[] = [];
    let bytes = 0;
    let full = false;
    await mapLimit([...new Set(ids)], BATCH_R2_CONCURRENCY, async (id) => {
      if (full) {
        leftOut.push(id);
        return;
      }
      try {
        const blob = await ctx.services.bucket.get(chunkKey(ctx.vaultId, id));
        if (!blob) {
          missing.push(id);
          return;
        }
        // R2 reports the size before the body is read, so a chunk that does
        // not fit never takes memory.
        if (bytes + blob.size > MAX_BATCH_BYTES) {
          full = true;
          leftOut.push(id);
          await blob.body.cancel();
          return;
        }
        bytes += blob.size;
        chunks.set(id, new Uint8Array(await blob.arrayBuffer()));
      } catch (e) {
        // One unreadable object must not fail the others. The client asks for
        // it again, on its own if need be, and then sees the error.
        console.error(`batch: could not read chunk ${id}`, e);
        if (!leftOut.includes(id)) leftOut.push(id);
      }
    });
    return new Response(encodeChunkBatch({ chunks, missing, leftOut }), {
      headers: { "Content-Type": OCTET_STREAM },
    });
  }),

  // --- Commits --------------------------------------------------------------

  vaultRoute("POST", "/commits", async (ctx) => {
    const body = await readJson(
      ctx.request,
      PushCommitRequest,
      MAX_COMMIT_REQUEST_BYTES,
    );
    let result = await ctx.vault.pushCommit(ctx.deviceId, body);
    let missing: string[] = [];
    if (!result.ok && "missing" in result) {
      // Chunks the registry has never seen may predate it: ask R2 once.
      const adopted = await adoptFromR2(ctx, result.unknown);
      missing = [
        ...result.missing,
        ...result.unknown.filter((id) => !adopted.has(id)),
      ];
      if (missing.length === 0) {
        result = await ctx.vault.pushCommit(ctx.deviceId, body);
        // Only a GC that started in between leaves chunks missing now.
        if (!result.ok && "missing" in result) {
          missing = [...result.missing, ...result.unknown];
        }
      }
    }
    if (result.ok) {
      return json({ seq: result.seq } satisfies PushCommitResponse, 201);
    }
    if ("head" in result) {
      return json({ head: result.head } satisfies CommitConflictResponse, 409);
    }
    return json(
      {
        error: {
          code: "missing_chunks",
          message: `${missing.length} listed chunk(s) are not stored; upload them and retry`,
        },
        ids: missing,
      } satisfies CommitMissingChunksResponse,
      409,
    );
  }),

  vaultRoute("GET", "/commits", async (ctx) => {
    const query = ListCommitsQuery.safeParse(
      Object.fromEntries(ctx.url.searchParams),
    );
    if (!query.success) {
      throw new HttpError(400, "invalid_request", "invalid after or limit");
    }
    const page = await ctx.vault.listCommits(query.data);
    if (!page) {
      throw new HttpError(
        410,
        "commits_pruned",
        "commits after this seq were pruned; start from the latest checkpoint",
      );
    }
    return json(page satisfies ListCommitsResponse);
  }),

  // --- Checkpoints ----------------------------------------------------------

  vaultRoute("GET", "/checkpoints", async (ctx) => {
    const checkpoints = await ctx.vault.listCheckpoints();
    return json({ checkpoints } satisfies ListCheckpointsResponse);
  }),

  vaultRoute("GET", "/checkpoints/latest", async (ctx) => {
    const checkpoint = await ctx.vault.latestCheckpoint();
    return json({ checkpoint } satisfies LatestCheckpointResponse);
  }),

  vaultRoute("PUT", "/checkpoints/:seq", async (ctx) => {
    const seq = seqParam(ctx.params.seq);
    const { head, prunedBefore } = await ctx.vault.state();
    // Checked before the upload too, so a bad seq costs no R2 write.
    if (seq > head) throw checkpointError(seq, "above_head");
    if (seq < prunedBefore) throw checkpointError(seq, "pruned");
    const body = await readBytes(ctx.request, MAX_CHECKPOINT_OBJECT_BYTES);
    const key = checkpointKey(ctx.vaultId, seq);
    const { bucket } = ctx.services;
    const stored = await bucket.put(key, body, {
      onlyIf: ifAbsent(),
      httpMetadata: { contentType: OCTET_STREAM },
    });
    if (stored) {
      const recorded = await ctx.vault.recordCheckpoint(seq, stored.size);
      if (recorded === "recorded") {
        return json({ seq } satisfies PutCheckpointResponse, 201);
      }
      throw checkpointError(seq, recorded);
    }
    // The object exists. Record it in case an earlier PUT stored it and then
    // failed before recording it; the record keeps the first size it got.
    const existing = await bucket.head(key);
    if (existing) await ctx.vault.recordCheckpoint(seq, existing.size);
    throw checkpointError(seq, "exists");
  }),

  vaultRoute("GET", "/checkpoints/:seq", async (ctx) => {
    const seq = seqParam(ctx.params.seq);
    if (!(await ctx.vault.getCheckpoint(seq))) {
      throw new HttpError(404, "not_found", `no checkpoint at seq ${seq}`);
    }
    const blob = await ctx.services.bucket.get(checkpointKey(ctx.vaultId, seq));
    if (!blob) {
      throw new HttpError(404, "not_found", `no checkpoint at seq ${seq}`);
    }
    return blobResponse(blob);
  }),

  // --- WebSocket ------------------------------------------------------------

  vaultRoute("GET", "/ws", async (ctx) => {
    if (!isWebSocketUpgrade(ctx.request)) {
      throw new HttpError(426, "upgrade_required", "expected a WebSocket", {
        Upgrade: "websocket",
      });
    }
    return ctx.vault.fetch(ctx.request);
  }),

  // --- GC -------------------------------------------------------------------

  vaultRoute(
    "POST",
    "/gc",
    async (ctx) => {
      const { chunks, pruneBefore, head } = await readJson(
        ctx.request,
        GcRequest,
      );
      const { bucket } = ctx.services;

      let pruned = { commits: 0, checkpoints: 0 };
      if (pruneBefore !== undefined) {
        const result = await ctx.vault.prune(pruneBefore);
        if (!result) {
          throw new HttpError(
            409,
            "no_checkpoint",
            `pruneBefore must be the seq of a checkpoint; ${pruneBefore} is not`,
          );
        }
        pruned = result;
        // Listing R2, not just the pruned records, also removes objects left
        // by an earlier GC or checkpoint PUT that failed half way.
        await deleteCheckpointsBefore(bucket, ctx.vaultId, pruneBefore);
      }

      // Mark the chunks first: from here on, commits that list them get 409
      // `missing_chunks` and PUTs of them wait until the delete is over.
      let deleted = 0;
      let kept = 0;
      if (chunks.length > 0) {
        const plan = await ctx.vault.beginChunkDelete(chunks, head);
        kept = plan.kept.length;
        try {
          // Registry-`stored` chunks exist for sure; ask R2 about the rest.
          const known = new Set(plan.stored);
          const others = plan.delete.filter((id) => !known.has(id));
          const found = await mapLimit(others, R2_CONCURRENCY, (id) =>
            bucket.head(chunkKey(ctx.vaultId, id)),
          );
          const existing = [
            ...plan.stored,
            ...others.filter((_, i) => found[i] !== null),
          ];
          if (existing.length > 0) {
            await bucket.delete(
              existing.map((id) => chunkKey(ctx.vaultId, id)),
            );
          }
          deleted = existing.length;
        } finally {
          await ctx.vault.finishChunkDelete(plan.delete);
        }
      }

      return json({
        deleted,
        kept,
        prunedCommits: pruned.commits,
        prunedCheckpoints: pruned.checkpoints,
      } satisfies GcResponse);
    },
    requireAdminSecret,
  ),
];
