import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  CleanupStatusResponse,
  CommitConflictResponse,
  CommitMissingChunksResponse,
  ErrorResponse,
  type GcRequest,
  GcResponse,
  LEFTOVER_CHUNK_MIN_AGE_MS,
  LatestCheckpointResponse,
  ListCheckpointsResponse,
  ListChunksResponse,
  ListCommitsResponse,
  MAX_BATCH_BYTES,
  MAX_BATCH_IDS,
  MAX_CHUNK_OBJECT_BYTES,
  MANAGEMENT_PROOF_HEADER,
  MAX_COMMIT_REQUEST_BYTES,
  MAX_PRUNE_COMMITS,
  MissingChunksResponse,
  PushCommitResponse,
  PutCheckpointResponse,
  PutChunkResponse,
  WS_PROTOCOL,
  checkpointKey,
  chunkKey,
  decodeChunkBatch,
  routes,
  wsProtocols,
} from "@privatesync/protocol";
import { handleRequest } from "./app.ts";
import { STALE_DELETE_MS } from "./vault.ts";
import { MAX_R2_HEADS } from "./vault-routes.ts";
import { keyring, vaultRecord } from "./fixtures.test-helpers.ts";
import {
  MANAGEMENT_KEY,
  managementProof,
  managementRequest,
  NEXT_MANAGEMENT_KEY,
  type ProofOptions,
} from "./management.test-helpers.ts";
import { MemoryBucket } from "./memory-bucket.test-helpers.ts";
import { testServices, type TestServices } from "./services.test-helpers.ts";
import { FakeClock } from "./sqlite.test-helpers.ts";

const ADMIN_SECRET = "correct horse battery staple";
const VAULT = "vault_0123456789";
const OTHER_VAULT = "vault_9876543210";
const CHUNK_A = "a".repeat(52);
const CHUNK_B = "b".repeat(52);
const CHUNK_C = "c".repeat(52);

let clock: FakeClock;
let services: TestServices;
let deviceId: string;
let token: string;

beforeEach(async () => {
  clock = new FakeClock();
  services = testServices(clock, ADMIN_SECRET);
  ({ deviceId, deviceToken: token } =
    await services.account.enrollWithAdminSecret());
  await services.account.createVault(vaultRecord(VAULT), deviceId);
});

interface CallOptions {
  token?: string | null;
  json?: unknown;
  bytes?: Uint8Array | string;
  headers?: Record<string, string>;
}

/** Calls the API as the enrolled device unless `token` says otherwise. */
function call(method: string, path: string, options: CallOptions = {}) {
  const headers = new Headers(options.headers);
  const t = options.token === undefined ? token : options.token;
  if (t !== null) headers.set("Authorization", `Bearer ${t}`);
  let body: BodyInit | undefined;
  if (options.json !== undefined) {
    body = JSON.stringify(options.json);
    headers.set("Content-Type", "application/json");
  } else if (options.bytes !== undefined) {
    body =
      typeof options.bytes === "string"
        ? new TextEncoder().encode(options.bytes)
        : options.bytes;
    headers.set("Content-Type", "application/octet-stream");
  }
  const request = new Request(`https://sync.example.test${path}`, {
    method,
    headers,
    body,
  });
  return handleRequest(request, services);
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  const body = ErrorResponse.parse(await response.json());
  expect(body.error.code).toBe(code);
}

function push(baseSeq: number, payload = "AAAA") {
  return call("POST", routes.commits(VAULT), { json: { baseSeq, payload } });
}

/** Pushes a commit that lists `chunks`, on the current head. */
async function pushListing(chunks: string[], payload = "AAAA") {
  const baseSeq = (await services.vault(VAULT).state()).head;
  return call("POST", routes.commits(VAULT), {
    json: { baseSeq, payload, chunks },
  });
}

function putChunk(id: string, bytes = "ciphertext") {
  return call("PUT", routes.chunk(VAULT, id), { bytes });
}

async function missingChunks(ids: string[]) {
  const response = await call("POST", routes.missingChunks(VAULT), {
    json: { ids },
  });
  expect(response.status).toBe(200);
  return MissingChunksResponse.parse(await response.json()).missing;
}

/** Stores a chunk in R2 behind the routes' back, as before the registry. */
async function storeRaw(id: string) {
  await services.bucket.put(chunkKey(VAULT, id), new Uint8Array([1]).buffer, {
    onlyIf: new Headers({ "If-None-Match": "*" }),
    httpMetadata: { contentType: "application/octet-stream" },
  });
}

/** The `n`th 52-character chunk ID: base32 digits of `n` after a `z`, padded. */
function chunkIdOf(n: number): string {
  const digits = "abcdefghijklmnopqrstuvwxyz234567";
  let s = "";
  do {
    s = digits[n % 32] + s;
    n = Math.floor(n / 32);
  } while (n > 0);
  return `z${s}`.padStart(52, "a");
}

async function expectMissingChunks(response: Response, ids: string[]) {
  expect(response.status).toBe(409);
  const body = CommitMissingChunksResponse.parse(await response.json());
  expect(body.error.code).toBe("missing_chunks");
  expect(body.ids).toEqual(ids);
}

async function pushN(n: number) {
  for (let i = 0; i < n; i++) {
    const head = (await services.vault(VAULT).state()).head;
    expect((await push(head)).status).toBe(201);
  }
}

/** Gives the account a management key, as setup on a device does. */
async function setUpManagement() {
  const result = await services.account.putKeyring(
    { expectedVersion: 0, keyring: keyring(), managementKey: MANAGEMENT_KEY },
    managementRequest(clock, "PUT", "/v1/keyring"),
  );
  expect(result.ok).toBe(true);
}

/** A `POST gc` with a management proof, made as the plugin makes it. */
function gc(body: GcRequest, proof: Partial<ProofOptions> = {}) {
  return call("POST", routes.gc(VAULT), {
    json: body,
    headers: {
      [MANAGEMENT_PROOF_HEADER]: managementProof(
        "POST",
        routes.gc(VAULT),
        JSON.stringify(body),
        { timestamp: clock.now(), ...proof },
      ),
    },
  });
}

async function gcOk(body: GcRequest): Promise<GcResponse> {
  const response = await gc(body);
  expect(response.status).toBe(200);
  return GcResponse.parse(await response.json());
}

/** Prunes the log to its head, as cleanup does before it deletes chunks. */
async function pruneToHead(): Promise<number> {
  const { head } = await services.vault(VAULT).state();
  await putCheckpoint(head);
  await gcOk({ step: "prune", seq: head });
  return head;
}

/** Marks a chunk nothing uses `deleting`, as a GC in progress does. */
async function markDeleting(id: string) {
  const vault = services.vault(VAULT);
  await pushListing([]);
  const { head } = await vault.state();
  await vault.recordCheckpoint(head, 1);
  await vault.prune(head, 10);
  clock.advance(LEFTOVER_CHUNK_MIN_AGE_MS);
  const plan = await vault.beginChunkDelete([id], head);
  if (!plan.ok) throw new Error(plan.reason);
  expect(plan.delete).toEqual([id]);
  return plan;
}

async function putCheckpoint(seq: number, bytes = `checkpoint ${seq}`) {
  return call("PUT", routes.checkpoint(VAULT, seq), { bytes });
}

const vaultRoutes: [string, string][] = [
  ["POST", routes.missingChunks(VAULT)],
  ["POST", routes.chunkBatch(VAULT)],
  ["PUT", routes.chunk(VAULT, CHUNK_A)],
  ["GET", routes.chunk(VAULT, CHUNK_A)],
  ["POST", routes.commits(VAULT)],
  ["GET", routes.commits(VAULT)],
  ["GET", routes.checkpoints(VAULT)],
  ["GET", routes.latestCheckpoint(VAULT)],
  ["PUT", routes.checkpoint(VAULT, 0)],
  ["GET", routes.checkpoint(VAULT, 0)],
  ["GET", routes.ws(VAULT)],
  ["GET", routes.chunks(VAULT)],
  ["GET", routes.cleanup(VAULT)],
  ["POST", routes.gc(VAULT)],
];

describe("access", () => {
  test.each(vaultRoutes)("%s %s needs a device token", async (method, path) => {
    await expectError(
      await call(method, path, { token: null }),
      401,
      "unauthorized",
    );
    await expectError(
      await call(method, path, { token: "nope" }),
      401,
      "invalid_token",
    );
  });

  test.each(vaultRoutes)(
    "%s %s needs a vault in the registry",
    async (method, path) => {
      const response = await call(method, path.replace(VAULT, OTHER_VAULT));
      await expectError(response, 404, "vault_not_found");
      expect(services.vaults.has(OTHER_VAULT)).toBe(false);
    },
  );

  test("an invalid vault ID is rejected", async () => {
    await expectError(
      await call("GET", "/v1/vaults/bad!/commits"),
      400,
      "invalid_request",
    );
  });

  test("a revoked device loses access", async () => {
    await services.account.putKeyring(
      { expectedVersion: 0, keyring: keyring(), managementKey: MANAGEMENT_KEY },
      managementRequest(clock, "PUT", "/v1/keyring"),
    );
    await services.account.deleteDevice(
      deviceId,
      managementRequest(clock, "DELETE", "/v1/devices/x"),
    );
    await expectError(
      await call("GET", routes.commits(VAULT)),
      401,
      "invalid_token",
    );
  });
});

describe("commits", () => {
  test("are sequenced from the head", async () => {
    let response = await push(0, "AAAA");
    expect(response.status).toBe(201);
    expect(PushCommitResponse.parse(await response.json())).toEqual({ seq: 1 });
    response = await push(1, "BBBB");
    expect(PushCommitResponse.parse(await response.json())).toEqual({ seq: 2 });

    response = await call("GET", routes.commits(VAULT));
    expect(response.status).toBe(200);
    expect(ListCommitsResponse.parse(await response.json())).toEqual({
      commits: [
        { seq: 1, deviceId, createdAt: clock.now(), payload: "AAAA" },
        { seq: 2, deviceId, createdAt: clock.now(), payload: "BBBB" },
      ],
      head: 2,
    });
  });

  test("a stale baseSeq gets 409 with the head and stores nothing", async () => {
    await pushN(2);
    for (const baseSeq of [0, 1, 5]) {
      const response = await push(baseSeq, "CCCC");
      expect(response.status).toBe(409);
      expect(CommitConflictResponse.parse(await response.json())).toEqual({
        head: 2,
      });
    }
    const page = ListCommitsResponse.parse(
      await (await call("GET", routes.commits(VAULT))).json(),
    );
    expect(page.commits.map((c) => c.payload)).toEqual(["AAAA", "AAAA"]);
  });

  test("deviceId comes from the token, not the body", async () => {
    await call("POST", routes.commits(VAULT), {
      json: { baseSeq: 0, payload: "AAAA", deviceId: "device-FORGED00" },
    });
    const page = ListCommitsResponse.parse(
      await (await call("GET", routes.commits(VAULT))).json(),
    );
    expect(page.commits[0]!.deviceId).toBe(deviceId);
  });

  test("each accepted commit is broadcast", async () => {
    await pushN(2);
    await push(0);
    expect(services.vaults.get(VAULT)!.heads).toEqual([1, 2]);
  });

  test("after and limit page through the log", async () => {
    await pushN(4);
    const response = await call(
      "GET",
      `${routes.commits(VAULT)}?after=1&limit=2`,
    );
    const page = ListCommitsResponse.parse(await response.json());
    expect(page.commits.map((c) => c.seq)).toEqual([2, 3]);
    expect(page.head).toBe(4);
  });

  test("bad bodies and queries are rejected", async () => {
    await expectError(
      await call("POST", routes.commits(VAULT), {
        json: { baseSeq: -1, payload: "AAAA" },
      }),
      400,
      "invalid_request",
    );
    await expectError(
      await call("POST", routes.commits(VAULT), {
        json: { baseSeq: 0, payload: "" },
      }),
      400,
      "invalid_request",
    );
    await expectError(
      await call("POST", routes.commits(VAULT), {
        json: { baseSeq: 0, payload: "A".repeat(MAX_COMMIT_REQUEST_BYTES) },
      }),
      413,
      "body_too_large",
    );
    for (const query of ["after=-1", "after=x", "limit=0", "limit=1001"]) {
      await expectError(
        await call("GET", `${routes.commits(VAULT)}?${query}`),
        400,
        "invalid_request",
      );
    }
  });

  test("commits bigger than account payloads are accepted", async () => {
    const response = await push(0, "A".repeat(200 * 1024));
    expect(response.status).toBe(201);
  });

  test("listed chunks are checked in the registry, with no R2 calls", async () => {
    await putChunk(CHUNK_A);
    await putChunk(CHUNK_B);
    const heads = services.bucket.headKeys.length;
    const response = await pushListing([CHUNK_A, CHUNK_B]);
    expect(response.status).toBe(201);
    expect(services.bucket.headKeys.length).toBe(heads);
    const page = ListCommitsResponse.parse(
      await (await call("GET", routes.commits(VAULT))).json(),
    );
    expect(page.commits[0]!.chunks).toEqual([CHUNK_A, CHUNK_B]);
  });

  test("a listed chunk that is not stored gets 409 missing_chunks and stores nothing", async () => {
    await putChunk(CHUNK_A);
    await expectMissingChunks(await pushListing([CHUNK_A, CHUNK_C]), [CHUNK_C]);
    expect((await services.vault(VAULT).state()).head).toBe(0);
    expect(services.vaults.get(VAULT)!.heads).toEqual([]);
    await putChunk(CHUNK_C);
    expect((await pushListing([CHUNK_A, CHUNK_C])).status).toBe(201);
  });

  test("a stale baseSeq gets the head 409 even if chunks are missing", async () => {
    await pushN(1);
    const response = await call("POST", routes.commits(VAULT), {
      json: { baseSeq: 0, payload: "AAAA", chunks: [CHUNK_A] },
    });
    expect(response.status).toBe(409);
    expect(CommitConflictResponse.parse(await response.json())).toEqual({
      head: 1,
    });
  });

  test("chunks stored before the registry are checked in R2 once", async () => {
    await storeRaw(CHUNK_A);
    services.bucket.headKeys.length = 0;
    await expectMissingChunks(await pushListing([CHUNK_A, CHUNK_C]), [CHUNK_C]);
    expect(services.bucket.headKeys).toEqual([
      chunkKey(VAULT, CHUNK_A),
      chunkKey(VAULT, CHUNK_C),
    ]);
    services.bucket.headKeys.length = 0;
    expect((await pushListing([CHUNK_A])).status).toBe(201);
    expect(services.bucket.headKeys).toEqual([]);
  });

  test("a commit with an invalid chunk list is rejected", async () => {
    for (const chunks of [["nope"], [CHUNK_A.toUpperCase()], CHUNK_A]) {
      const response = await call("POST", routes.commits(VAULT), {
        json: { baseSeq: 0, payload: "AAAA", chunks },
      });
      await expectError(response, 400, "invalid_request");
    }
  });

  test("each vault has its own log", async () => {
    await services.account.createVault(vaultRecord(OTHER_VAULT), deviceId);
    await pushN(2);
    const response = await call("POST", routes.commits(OTHER_VAULT), {
      json: { baseSeq: 0, payload: "AAAA" },
    });
    expect(PushCommitResponse.parse(await response.json())).toEqual({ seq: 1 });
  });
});

describe("chunks", () => {
  test("missing lists the IDs not stored yet", async () => {
    await call("PUT", routes.chunk(VAULT, CHUNK_B), { bytes: "b" });
    const response = await call("POST", routes.missingChunks(VAULT), {
      json: { ids: [CHUNK_A, CHUNK_B, CHUNK_C, CHUNK_A] },
    });
    expect(response.status).toBe(200);
    expect(MissingChunksResponse.parse(await response.json())).toEqual({
      missing: [CHUNK_A, CHUNK_C],
    });
  });

  test("missing adopts chunks stored before the registry, heading each once", async () => {
    await storeRaw(CHUNK_A);
    await putChunk(CHUNK_B);
    services.bucket.headKeys.length = 0;
    expect(await missingChunks([CHUNK_A, CHUNK_B, CHUNK_C])).toEqual([CHUNK_C]);
    expect(services.bucket.headKeys).toEqual([
      chunkKey(VAULT, CHUNK_A),
      chunkKey(VAULT, CHUNK_C),
    ]);
    services.bucket.headKeys.length = 0;
    expect(await missingChunks([CHUNK_A, CHUNK_B])).toEqual([]);
    expect(services.bucket.headKeys).toEqual([]);
  });

  test("missing heads at most MAX_R2_HEADS unknown IDs per request", async () => {
    const ids = Array.from({ length: 1000 }, (_, i) => chunkIdOf(i));
    for (const id of ids) await storeRaw(id);
    services.bucket.headKeys.length = 0;
    // The rest count as missing; a PUT of them finds the object and records it.
    expect(await missingChunks(ids)).toEqual(ids.slice(MAX_R2_HEADS));
    expect(services.bucket.headKeys).toHaveLength(MAX_R2_HEADS);
    expect((await putChunk(ids[999]!)).status).toBe(200);
    // The next request heads only what is still unknown.
    services.bucket.headKeys.length = 0;
    expect(await missingChunks(ids)).toEqual([]);
    expect(services.bucket.headKeys).toHaveLength(999 - MAX_R2_HEADS);
  });

  test("missing counts chunks GC is deleting or deleted", async () => {
    await putChunk(CHUNK_A);
    await putChunk(CHUNK_B);
    const { generation } = await markDeleting(CHUNK_A);
    expect(await missingChunks([CHUNK_A, CHUNK_B])).toEqual([CHUNK_A]);
    await services.vault(VAULT).finishChunkDelete([CHUNK_A], generation);
    // Its object is still in R2 here, yet it counts as missing.
    expect(await missingChunks([CHUNK_A, CHUNK_B])).toEqual([CHUNK_A]);
  });

  test("a PUT while GC deletes the chunk gets 503 chunk_busy", async () => {
    await putChunk(CHUNK_A);
    await markDeleting(CHUNK_A);
    const response = await putChunk(CHUNK_A);
    await expectError(response, 503, "chunk_busy");
    expect(response.headers.get("Retry-After")).toBe("1");
  });

  test("a PUT that raced a GC's delete writes the chunk again", async () => {
    await setUpManagement();
    await putChunk(CHUNK_A);
    await pushListing([CHUNK_A]);
    await pushListing([]);
    const seq = await pruneToHead();
    // The PUT's write finds the object, then GC deletes it before the PUT
    // records the chunk.
    let raced = false;
    services.bucket.afterPut = async () => {
      if (raced) return;
      raced = true;
      expect(
        await gcOk({ step: "delete", seq, chunks: [CHUNK_A] }),
      ).toMatchObject({ deleted: 1 });
    };
    const response = await putChunk(CHUNK_A);
    expect(response.status).toBe(201);
    expect(PutChunkResponse.parse(await response.json())).toEqual({
      created: true,
    });
    expect(services.bucket.objects.has(chunkKey(VAULT, CHUNK_A))).toBe(true);
    expect((await pushListing([CHUNK_A])).status).toBe(201);
  });

  test("PUT stores under the vault's chunk key, GET returns the bytes", async () => {
    const put = await call("PUT", routes.chunk(VAULT, CHUNK_A), {
      bytes: "ciphertext",
    });
    expect(put.status).toBe(201);
    expect(PutChunkResponse.parse(await put.json())).toEqual({ created: true });
    expect(services.bucket.objects.has(chunkKey(VAULT, CHUNK_A))).toBe(true);

    const get = await call("GET", routes.chunk(VAULT, CHUNK_A));
    expect(get.status).toBe(200);
    expect(get.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(await get.text()).toBe("ciphertext");
  });

  test("are write-once: a repeat PUT succeeds and changes nothing", async () => {
    await call("PUT", routes.chunk(VAULT, CHUNK_A), { bytes: "first" });
    const again = await call("PUT", routes.chunk(VAULT, CHUNK_A), {
      bytes: "second",
    });
    expect(again.status).toBe(200);
    expect(PutChunkResponse.parse(await again.json())).toEqual({
      created: false,
    });
    const get = await call("GET", routes.chunk(VAULT, CHUNK_A));
    expect(await get.text()).toBe("first");
  });

  describe("in a batch", () => {
    const decoder = new TextDecoder();

    async function batch(ids: string[], vault = VAULT) {
      const response = await call("POST", routes.chunkBatch(vault), {
        json: { ids },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe(
        "application/octet-stream",
      );
      return decodeChunkBatch(
        new Uint8Array(await response.arrayBuffer()),
        ids,
      );
    }

    /** Stores `n` chunks of `size` bytes and returns their IDs. */
    async function store(n: number, size: number) {
      const ids = Array.from({ length: n }, (_, i) => chunkIdOf(i));
      for (const id of ids) {
        const bytes = new Uint8Array(size);
        await call("PUT", routes.chunk(VAULT, id), { bytes });
      }
      return ids;
    }

    test("returns the stored ones and names the missing ones", async () => {
      await putChunk(CHUNK_A, "first");
      await putChunk(CHUNK_C, "third");
      const { chunks, missing, leftOut } = await batch([
        CHUNK_A,
        CHUNK_B,
        CHUNK_C,
      ]);
      expect(
        [...chunks].map(([id, data]) => [id, decoder.decode(data)]).sort(),
      ).toEqual([
        [CHUNK_A, "first"],
        [CHUNK_C, "third"],
      ]);
      expect(missing).toEqual([CHUNK_B]);
      expect(leftOut).toEqual([]);
    });

    test("reads a repeated ID once, and only from its own vault", async () => {
      await putChunk(CHUNK_A, "a");
      expect((await batch([CHUNK_A, CHUNK_A])).chunks.size).toBe(1);
      expect(services.bucket.getKeys).toEqual([chunkKey(VAULT, CHUNK_A)]);
      await services.account.createVault(vaultRecord(OTHER_VAULT), deviceId);
      expect((await batch([CHUNK_A], OTHER_VAULT)).missing).toEqual([CHUNK_A]);
    });

    test("makes at most 6 R2 reads at once, one per ID", async () => {
      const ids = await store(MAX_BATCH_IDS, 10);
      let reading = 0;
      let most = 0;
      services.bucket.beforeGet = async () => {
        most = Math.max(most, ++reading);
        await new Promise((r) => setTimeout(r, 0));
        reading--;
      };
      expect((await batch(ids)).chunks.size).toBe(MAX_BATCH_IDS);
      expect(most).toBe(6);
      expect(services.bucket.getKeys).toHaveLength(MAX_BATCH_IDS);
      expect(services.bucket.headKeys).toEqual([]);
    });

    test("stops before the byte limit and names what it left out", async () => {
      const ids = await store(20, MAX_BATCH_BYTES / 4);
      const first = await batch(ids);
      expect(first.chunks.size).toBe(4);
      expect(first.leftOut).toHaveLength(16);
      expect(first.missing).toEqual([]);
      // It gave up soon after the limit instead of reading every ID.
      expect(services.bucket.getKeys.length).toBeLessThanOrEqual(10);
      // Asking for the rest again gets there.
      const second = await batch(first.leftOut);
      expect(second.chunks.size).toBe(4);
    });

    test("leaves out a chunk that is over the limit on its own", async () => {
      await store(1, MAX_BATCH_BYTES + 1);
      const { chunks, leftOut } = await batch([chunkIdOf(0)]);
      expect(chunks.size).toBe(0);
      expect(leftOut).toEqual([chunkIdOf(0)]);
    });

    test("an R2 read that fails leaves out that chunk only", async () => {
      await putChunk(CHUNK_A);
      await putChunk(CHUNK_B);
      services.bucket.beforeGet = async (key) => {
        if (key === chunkKey(VAULT, CHUNK_A)) throw new Error("R2 is down");
      };
      const log = spyOn(console, "error").mockImplementation(() => {});
      try {
        const { chunks, missing, leftOut } = await batch([CHUNK_A, CHUNK_B]);
        expect([...chunks.keys()]).toEqual([CHUNK_B]);
        expect(missing).toEqual([]);
        expect(leftOut).toEqual([CHUNK_A]);
        expect(log).toHaveBeenCalledTimes(1);
      } finally {
        log.mockRestore();
      }
    });

    test("bad requests are rejected", async () => {
      const tooMany = Array.from({ length: MAX_BATCH_IDS + 1 }, (_, i) =>
        chunkIdOf(i),
      );
      for (const ids of [[], ["nope"], tooMany, undefined]) {
        await expectError(
          await call("POST", routes.chunkBatch(VAULT), { json: { ids } }),
          400,
          "invalid_request",
        );
      }
      expect(services.bucket.getKeys).toEqual([]);
    });
  });

  test("are kept per vault", async () => {
    await services.account.createVault(vaultRecord(OTHER_VAULT), deviceId);
    await call("PUT", routes.chunk(VAULT, CHUNK_A), { bytes: "a" });
    await expectError(
      await call("GET", routes.chunk(OTHER_VAULT, CHUNK_A)),
      404,
      "not_found",
    );
  });

  test("bad IDs and bodies are rejected", async () => {
    await expectError(
      await call("PUT", `/v1/vaults/${VAULT}/chunks/${"A".repeat(52)}`, {
        bytes: "x",
      }),
      400,
      "invalid_request",
    );
    await expectError(
      await call("PUT", routes.chunk(VAULT, CHUNK_A), { bytes: "" }),
      400,
      "empty_body",
    );
    await expectError(
      await call("PUT", routes.chunk(VAULT, CHUNK_A), {
        bytes: new Uint8Array(MAX_CHUNK_OBJECT_BYTES + 1),
      }),
      413,
      "body_too_large",
    );
    await expectError(
      await call("POST", routes.missingChunks(VAULT), {
        json: { ids: ["nope"] },
      }),
      400,
      "invalid_request",
    );
    expect(services.bucket.objects.size).toBe(0);
  });

  test("GET of an unknown chunk is 404", async () => {
    await expectError(
      await call("GET", routes.chunk(VAULT, CHUNK_A)),
      404,
      "not_found",
    );
  });
});

describe("checkpoints", () => {
  test("PUT, list, latest and GET", async () => {
    await pushN(3);
    let response = await call("GET", routes.latestCheckpoint(VAULT));
    expect(LatestCheckpointResponse.parse(await response.json())).toEqual({
      checkpoint: null,
    });

    response = await putCheckpoint(2, "snapshot two");
    expect(response.status).toBe(201);
    expect(PutCheckpointResponse.parse(await response.json())).toEqual({
      seq: 2,
    });
    expect(services.bucket.objects.has(checkpointKey(VAULT, 2))).toBe(true);
    clock.advance(1);
    expect((await putCheckpoint(3, "snapshot 3")).status).toBe(201);

    response = await call("GET", routes.latestCheckpoint(VAULT));
    expect(LatestCheckpointResponse.parse(await response.json())).toEqual({
      checkpoint: { seq: 3, size: 10, createdAt: clock.now() },
    });
    response = await call("GET", routes.checkpoints(VAULT));
    expect(ListCheckpointsResponse.parse(await response.json())).toEqual({
      checkpoints: [
        { seq: 2, size: 12, createdAt: clock.now() - 1 },
        { seq: 3, size: 10, createdAt: clock.now() },
      ],
    });
    response = await call("GET", routes.checkpoint(VAULT, 2));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("snapshot two");
  });

  test("are write-once: a second PUT at the seq gets 409", async () => {
    await pushN(1);
    await putCheckpoint(1, "first");
    await expectError(
      await putCheckpoint(1, "second"),
      409,
      "checkpoint_exists",
    );
    const response = await call("GET", routes.checkpoint(VAULT, 1));
    expect(await response.text()).toBe("first");
  });

  test("a seq above the head is refused before any upload", async () => {
    await pushN(1);
    await expectError(await putCheckpoint(2), 400, "seq_above_head");
    expect(services.bucket.objects.size).toBe(0);
  });

  test("an object stored by a failed PUT is recorded on retry", async () => {
    await pushN(1);
    // As if an earlier PUT stored the object and died before recording it.
    await services.bucket.put(
      checkpointKey(VAULT, 1),
      new TextEncoder().encode("orphan").buffer,
      {
        onlyIf: new Headers({ "If-None-Match": "*" }),
        httpMetadata: { contentType: "application/octet-stream" },
      },
    );
    await expectError(await putCheckpoint(1), 409, "checkpoint_exists");
    const response = await call("GET", routes.latestCheckpoint(VAULT));
    expect(
      LatestCheckpointResponse.parse(await response.json()).checkpoint,
    ).toMatchObject({ seq: 1, size: 6 });
  });

  test("bad seqs are rejected, unknown ones are 404", async () => {
    for (const seq of ["-1", "01", "1.5", "x"]) {
      await expectError(
        await call("PUT", `${routes.checkpoints(VAULT)}/${seq}`, {
          bytes: "x",
        }),
        400,
        "invalid_request",
      );
    }
    await expectError(
      await call("GET", routes.checkpoint(VAULT, 7)),
      404,
      "not_found",
    );
  });
});

describe("WebSocket", () => {
  const upgrade = { Upgrade: "websocket" };

  test("an upgrade with a bearer token goes to the vault", async () => {
    const response = await call("GET", routes.ws(VAULT), { headers: upgrade });
    expect(response.status).toBe(101);
    expect(services.vaults.get(VAULT)!.upgrades).toHaveLength(1);
  });

  test("browsers can send the token as a subprotocol", async () => {
    const response = await call("GET", routes.ws(VAULT), {
      token: null,
      headers: {
        ...upgrade,
        "Sec-WebSocket-Protocol": wsProtocols(token).join(", "),
      },
    });
    expect(response.status).toBe(101);
    const forwarded = services.vaults.get(VAULT)!.upgrades[0]!;
    expect(forwarded.headers.get("Sec-WebSocket-Protocol")).toContain(
      WS_PROTOCOL,
    );
  });

  test("a bad subprotocol token is refused", async () => {
    await expectError(
      await call("GET", routes.ws(VAULT), {
        token: null,
        headers: {
          ...upgrade,
          "Sec-WebSocket-Protocol": wsProtocols("nope").join(", "),
        },
      }),
      401,
      "invalid_token",
    );
  });

  test("the subprotocol token only counts on an upgrade", async () => {
    await expectError(
      await call("GET", routes.commits(VAULT), {
        token: null,
        headers: { "Sec-WebSocket-Protocol": wsProtocols(token).join(", ") },
      }),
      401,
      "unauthorized",
    );
  });

  test("a plain GET gets 426", async () => {
    await expectError(
      await call("GET", routes.ws(VAULT)),
      426,
      "upgrade_required",
    );
  });
});

describe("chunk listing", () => {
  async function list(cursor?: string) {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    const response = await call("GET", routes.chunks(VAULT) + query);
    expect(response.status).toBe(200);
    return ListChunksResponse.parse(await response.json());
  }

  test("gives each chunk's age, last use and state", async () => {
    expect(await list()).toEqual({ chunks: [], cursor: null });
    await setUpManagement();
    await putChunk(CHUNK_A);
    clock.advance(1000);
    await putChunk(CHUNK_B);
    await pushListing([CHUNK_B]);
    await storeRaw(CHUNK_C);
    clock.advance(10);
    expect(await list()).toEqual({
      chunks: [
        { id: CHUNK_A, ageMs: 1010, refSeq: 0, deleting: false },
        { id: CHUNK_B, ageMs: 10, refSeq: 1, deleting: false },
        { id: CHUNK_C, ageMs: 10, refSeq: 0, deleting: false },
      ],
      cursor: null,
    });

    // A chunk whose delete failed half way is still there, but not usable.
    await pushListing([]);
    const seq = await pruneToHead();
    await services.vault(VAULT).beginChunkDelete([CHUNK_B], seq);
    expect((await list()).chunks[1]).toMatchObject({
      id: CHUNK_B,
      deleting: true,
    });
  });

  test("pages, and lists only this vault's chunks", async () => {
    services.bucket = new MemoryBucket(2);
    await services.account.createVault(vaultRecord(OTHER_VAULT), deviceId);
    await call("PUT", routes.chunk(OTHER_VAULT, CHUNK_A), { bytes: "x" });
    const ids = Array.from({ length: 5 }, (_, i) => chunkIdOf(i));
    for (const id of ids) await putChunk(id);
    await pushN(1);
    await putCheckpoint(1);
    const got: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = await list(cursor);
      got.push(...page.chunks.map((c) => c.id));
      cursor = page.cursor ?? undefined;
      pages++;
    } while (cursor);
    expect(got.sort()).toEqual(ids.sort());
    expect(pages).toBe(3);
  });
});

describe("GC", () => {
  beforeEach(setUpManagement);

  const prune1: GcRequest = { step: "prune", seq: 1 };

  test("a device token alone deletes nothing, nor does the admin secret", async () => {
    await pushN(2);
    await putCheckpoint(1);
    await expectError(
      await call("POST", routes.gc(VAULT), { json: prune1 }),
      403,
      "management_proof_required",
    );
    // What an old plugin sends: refused with words that say what to do.
    const old = await call("POST", routes.gc(VAULT), {
      json: { chunks: [CHUNK_A], pruneBefore: 1, head: 2 },
      headers: { "X-R2OS-Admin-Secret": ADMIN_SECRET },
    });
    expect(old.status).toBe(403);
    const { error } = ErrorResponse.parse(await old.json());
    expect(error.code).toBe("management_proof_required");
    expect(error.message).toContain("Update the PrivateSync plugin");
    expect((await services.vault(VAULT).state()).prunedBefore).toBe(0);
  });

  test("a proof without a device token is refused", async () => {
    const body = JSON.stringify(prune1);
    const response = await call("POST", routes.gc(VAULT), {
      token: null,
      json: prune1,
      headers: {
        [MANAGEMENT_PROOF_HEADER]: managementProof(
          "POST",
          routes.gc(VAULT),
          body,
          { timestamp: clock.now() },
        ),
      },
    });
    await expectError(response, 401, "unauthorized");
  });

  test("the proof must fit the key, the time and the request, once", async () => {
    await pushN(2);
    await putCheckpoint(1);
    await putCheckpoint(2);
    await expectError(
      await gc(prune1, { key: NEXT_MANAGEMENT_KEY }),
      403,
      "invalid_management_proof",
    );
    await expectError(
      await gc(prune1, { timestamp: clock.now() - 60 * 60 * 1000 }),
      403,
      "management_proof_expired",
    );
    // A proof for another body, another path or another vault.
    const others: [string, string][] = [
      [routes.gc(VAULT), JSON.stringify({ step: "prune", seq: 2 })],
      [routes.keyring(), JSON.stringify(prune1)],
      [routes.gc(OTHER_VAULT), JSON.stringify(prune1)],
    ];
    for (const [path, body] of others) {
      const response = await call("POST", routes.gc(VAULT), {
        json: prune1,
        headers: {
          [MANAGEMENT_PROOF_HEADER]: managementProof("POST", path, body, {
            timestamp: clock.now(),
          }),
        },
      });
      await expectError(response, 403, "invalid_management_proof");
    }
    expect((await services.vault(VAULT).state()).prunedBefore).toBe(0);

    const nonce = "A".repeat(22);
    expect((await gc(prune1, { nonce })).status).toBe(200);
    await expectError(
      await gc(prune1, { nonce }),
      403,
      "management_proof_replayed",
    );
  });

  test("an account with no management key is told to set one up", async () => {
    services = testServices(clock, ADMIN_SECRET);
    ({ deviceId, deviceToken: token } =
      await services.account.enrollWithAdminSecret());
    await services.account.createVault(vaultRecord(VAULT), deviceId);
    await expectError(await gc(prune1), 403, "management_not_set_up");
  });

  test("the proof is checked before the body is parsed", async () => {
    const response = await call("POST", routes.gc(VAULT), {
      bytes: "{not json",
      headers: { [MANAGEMENT_PROOF_HEADER]: "1.a.b" },
    });
    await expectError(response, 403, "invalid_management_proof");
  });

  test("deletes chunks nothing uses, with one R2 call and no heads", async () => {
    for (const id of [CHUNK_A, CHUNK_B, CHUNK_C]) await putChunk(id);
    await pushListing([CHUNK_A, CHUNK_B]);
    await pushListing([CHUNK_B]);
    const seq = await pruneToHead();
    services.bucket.headKeys.length = 0;
    // C is an upload no commit lists yet.
    expect(
      await gcOk({ step: "delete", seq, chunks: [CHUNK_A, CHUNK_C, CHUNK_A] }),
    ).toEqual({
      deleted: 1,
      kept: 1,
      prunedCommits: 0,
      prunedCheckpoints: 0,
      more: false,
    });
    expect(services.bucket.headKeys).toEqual([]);
    expect(await missingChunks([CHUNK_A, CHUNK_B, CHUNK_C])).toEqual([CHUNK_A]);

    clock.advance(LEFTOVER_CHUNK_MIN_AGE_MS);
    expect(
      await gcOk({ step: "delete", seq, chunks: [CHUNK_C] }),
    ).toMatchObject({ deleted: 1, kept: 0 });
  });

  test("keeps chunks that a commit after the seq lists", async () => {
    await putChunk(CHUNK_A);
    await pushListing([CHUNK_A]);
    await pushListing([]);
    const seq = await pruneToHead();
    // Another device uses A again before the delete.
    await pushListing([CHUNK_A]);
    expect(
      await gcOk({ step: "delete", seq, chunks: [CHUNK_A] }),
    ).toMatchObject({ deleted: 0, kept: 1 });
    expect(services.bucket.objects.has(chunkKey(VAULT, CHUNK_A))).toBe(true);
  });

  test("a GC between a device's missing check and its commit gets the chunk re-uploaded", async () => {
    await putChunk(CHUNK_A);
    expect((await pushListing([CHUNK_A])).status).toBe(201);
    await pushListing([]);
    const seq = await pruneToHead();
    // Another device reuses A: the server has it, so it skips the upload...
    expect(await missingChunks([CHUNK_A])).toEqual([]);
    // ...GC deletes A meanwhile...
    await gcOk({ step: "delete", seq, chunks: [CHUNK_A] });
    // ...and the commit is refused instead of pointing at nothing.
    await expectMissingChunks(await pushListing([CHUNK_A], "BBBB"), [CHUNK_A]);
    expect(await putChunk(CHUNK_A)).toHaveProperty("status", 201);
    expect((await pushListing([CHUNK_A], "BBBB")).status).toBe(201);
    expect(services.bucket.objects.has(chunkKey(VAULT, CHUNK_A))).toBe(true);
  });

  test("chunks wait until the log is pruned to exactly the seq", async () => {
    await putChunk(CHUNK_A);
    await pushListing([CHUNK_A]);
    await pushListing([]);
    await putCheckpoint(2);
    const request: GcRequest = { step: "delete", seq: 2, chunks: [CHUNK_A] };
    await expectError(await gc(request), 409, "not_pruned");
    await expectError(
      await gc({ step: "finish", seq: 2, left: false }),
      409,
      "not_pruned",
    );
    await pushN(1);
    await pruneToHead();
    // Another device has gone further.
    await expectError(await gc(request), 409, "not_pruned");
    expect(services.bucket.objects.has(chunkKey(VAULT, CHUNK_A))).toBe(true);
  });

  test("a later commit without a chunk list stops the deletes", async () => {
    await putChunk(CHUNK_A);
    await pushListing([CHUNK_A]);
    await pushListing([]);
    const seq = await pruneToHead();
    await pushN(1); // from a plugin too old to list its chunks
    await expectError(
      await gc({ step: "delete", seq, chunks: [CHUNK_A] }),
      409,
      "unlisted_chunks",
    );
    expect(services.bucket.deletedKeys).toEqual([]);

    // Once chunks have been deleted, such a commit is refused instead.
    const next = await pruneToHead();
    await gcOk({ step: "delete", seq: next, chunks: [CHUNK_A] });
    await expectError(await push(next), 400, "chunk_list_required");
    expect((await pushListing([])).status).toBe(201);
  });

  test("a failed R2 delete leaves the chunks marked, and can be repeated", async () => {
    await putChunk(CHUNK_A);
    await pushListing([CHUNK_A]);
    await pushListing([]);
    const seq = await pruneToHead();
    const request: GcRequest = { step: "delete", seq, chunks: [CHUNK_A] };
    services.bucket.beforeDelete = async () => {
      throw new Error("R2 is down");
    };
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      await expectError(await gc(request), 500, "internal");
    } finally {
      log.mockRestore();
    }
    services.bucket.beforeDelete = undefined;
    // R2 may still act on it: no commit may use the chunk, and no PUT may
    // take it for stored.
    await expectMissingChunks(await pushListing([CHUNK_A]), [CHUNK_A]);
    await expectError(await putChunk(CHUNK_A), 503, "chunk_busy");
    expect(await gcOk(request)).toMatchObject({ deleted: 0, kept: 1 });
    clock.advance(STALE_DELETE_MS + 1);
    expect(await gcOk(request)).toMatchObject({ deleted: 1, kept: 0 });
    expect(services.bucket.objects.has(chunkKey(VAULT, CHUNK_A))).toBe(false);
  });

  test("two GCs at once: a chunk uploaded again after one is not lost to the other", async () => {
    await putChunk(CHUNK_A);
    await pushListing([CHUNK_A]);
    await pushListing([]);
    const seq = await pruneToHead();
    const request: GcRequest = { step: "delete", seq, chunks: [CHUNK_A] };
    const gate = Promise.withResolvers<void>();
    const reached = Promise.withResolvers<void>();
    services.bucket.beforeDelete = async () => {
      reached.resolve();
      await gate.promise;
    };
    const slow = gc(request);
    await reached.promise;
    services.bucket.beforeDelete = undefined;
    // The second one leaves the chunk to the first, so a PUT still waits.
    expect(await gcOk(request)).toMatchObject({ deleted: 0, kept: 1 });
    await expectError(await putChunk(CHUNK_A), 503, "chunk_busy");
    gate.resolve();
    expect((await slow).status).toBe(200);
    expect((await putChunk(CHUNK_A)).status).toBe(201);
    expect((await pushListing([CHUNK_A])).status).toBe(201);
    expect(services.bucket.objects.has(chunkKey(VAULT, CHUNK_A))).toBe(true);
  });

  test("prunes commits and checkpoints before a checkpoint's seq", async () => {
    await pushN(6);
    await putCheckpoint(2);
    await putCheckpoint(4);
    await putCheckpoint(6);
    // An object a failed PUT left behind, with no record.
    await services.bucket.put(
      checkpointKey(VAULT, 1),
      new Uint8Array([1]).buffer,
      {
        onlyIf: new Headers({ "If-None-Match": "*" }),
        httpMetadata: { contentType: "application/octet-stream" },
      },
    );

    expect(await gcOk({ step: "prune", seq: 4 })).toEqual({
      deleted: 0,
      kept: 0,
      prunedCommits: 3,
      prunedCheckpoints: 1,
      more: false,
    });
    expect([...services.bucket.objects.keys()].sort()).toEqual([
      checkpointKey(VAULT, 4),
      checkpointKey(VAULT, 6),
    ]);

    const list = await call("GET", routes.checkpoints(VAULT));
    expect(
      ListCheckpointsResponse.parse(await list.json()).checkpoints.map(
        (c) => c.seq,
      ),
    ).toEqual([4, 6]);
    const page = await call("GET", `${routes.commits(VAULT)}?after=3`);
    expect(
      ListCommitsResponse.parse(await page.json()).commits.map((c) => c.seq),
    ).toEqual([4, 5, 6]);
    await expectError(
      await call("GET", routes.commits(VAULT)),
      410,
      "commits_pruned",
    );
    await expectError(await putCheckpoint(3), 410, "seq_pruned");
  });

  test("prunes a long log in batches", async () => {
    const vault = services.vault(VAULT);
    for (let seq = 0; seq < MAX_PRUNE_COMMITS + 5; seq++) {
      await vault.pushCommit(deviceId, { baseSeq: seq, payload: "AAAA" });
    }
    const seq = MAX_PRUNE_COMMITS + 5;
    await putCheckpoint(seq);
    expect(await gcOk({ step: "prune", seq })).toMatchObject({
      prunedCommits: MAX_PRUNE_COMMITS,
      more: true,
    });
    expect(await gcOk({ step: "prune", seq })).toMatchObject({
      prunedCommits: 4,
      more: false,
    });
  });

  test("pruning pages through many checkpoint objects", async () => {
    services.bucket = new MemoryBucket(2);
    await pushN(7);
    for (let seq = 1; seq <= 7; seq++) await putCheckpoint(seq);
    await gcOk({ step: "prune", seq: 6 });
    expect([...services.bucket.objects.keys()].sort()).toEqual([
      checkpointKey(VAULT, 6),
      checkpointKey(VAULT, 7),
    ]);
  });

  test("refuses to prune without a stored checkpoint at the seq", async () => {
    await pushN(3);
    await expectError(
      await gc({ step: "prune", seq: 2 }),
      409,
      "no_checkpoint",
    );
    // A record whose object is gone is not enough.
    await putCheckpoint(2);
    services.bucket.objects.delete(checkpointKey(VAULT, 2));
    await expectError(
      await gc({ step: "prune", seq: 2 }),
      409,
      "no_checkpoint",
    );
    expect(services.bucket.deletedKeys).toEqual([]);
    const page = await call("GET", routes.commits(VAULT));
    expect(ListCommitsResponse.parse(await page.json()).commits).toHaveLength(
      3,
    );
  });

  test("the status tells every device what cleanup has done", async () => {
    const status = async () => {
      const response = await call("GET", routes.cleanup(VAULT));
      expect(response.status).toBe(200);
      return CleanupStatusResponse.parse(await response.json());
    };
    await pushN(3);
    clock.advance(100);
    expect(await status()).toEqual({
      head: 3,
      prunedBefore: 0,
      cleanedSeq: 0,
      unfinished: false,
      ageMs: 100,
    });
    await pruneToHead();
    expect(await status()).toMatchObject({ prunedBefore: 3, unfinished: true });
    await gcOk({ step: "finish", seq: 3, left: false });
    clock.advance(7);
    expect(await status()).toEqual({
      head: 3,
      prunedBefore: 3,
      cleanedSeq: 3,
      unfinished: false,
      ageMs: 7,
    });
  });
});

test("no route but GC deletes anything", async () => {
  await pushN(2);
  await putCheckpoint(2);
  await call("PUT", routes.chunk(VAULT, CHUNK_A), { bytes: "a" });
  for (const [method, path] of vaultRoutes) {
    if (path === routes.gc(VAULT)) continue;
    await call(method, path, { bytes: "x" });
    await call(method, path, { json: { baseSeq: 0, payload: "AAAA" } });
    await call("DELETE", path);
  }
  expect(services.bucket.deletedKeys).toEqual([]);
  expect(services.bucket.objects.has(chunkKey(VAULT, CHUNK_A))).toBe(true);
  const page = await call("GET", routes.commits(VAULT));
  expect(ListCommitsResponse.parse(await page.json()).commits).toHaveLength(2);
  // The loop's PUT added checkpoint 0; checkpoint 2 is still there.
  expect(
    (await services.vault(VAULT).listCheckpoints()).map((c) => c.seq),
  ).toEqual([0, 2]);
});

test("vault routes refuse DELETE with 405", async () => {
  const response = await call("DELETE", routes.chunk(VAULT, CHUNK_A));
  await expectError(response, 405, "method_not_allowed");
  expect(response.headers.get("Allow")).toBe("PUT, GET");
});
