import { expect, test } from "bun:test";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { MAX_CHUNK_OBJECT_BYTES } from "@privatesync/protocol";
import { HttpApiClient } from "./sync/http-api.ts";
import { ManualClock } from "./sync/testing/manual-clock.ts";
import {
  NetworkError,
  requestTimeoutMs,
  requestUrlTransport,
  toArrayBuffer,
} from "./transport.ts";

function response(
  status: number,
  body: string | Uint8Array,
): RequestUrlResponse {
  const bytes =
    typeof body === "string" ? new TextEncoder().encode(body) : body;
  return {
    status,
    headers: {},
    arrayBuffer: toArrayBuffer(bytes),
    json: null,
    text: "",
  };
}

test("maps requests onto requestUrl with throw: false", async () => {
  const seen: RequestUrlParam[] = [];
  const transport = requestUrlTransport(async (req) => {
    seen.push(req);
    return response(201, '{"created":true}');
  });
  const api = new HttpApiClient({
    baseUrl: "https://s.test",
    deviceToken: "tok",
    transport,
  });
  const chunk = new Uint8Array([1, 2, 3, 4]).subarray(1, 3);
  const id = "a".repeat(52);
  expect(await api.putChunk("vault_0123456789", id, chunk)).toEqual({
    created: true,
  });
  const req = seen[0]!;
  expect(req.url).toBe(
    `https://s.test/v1/vaults/vault_0123456789/chunks/${id}`,
  );
  expect(req.method).toBe("PUT");
  expect(req.throw).toBe(false);
  expect(req.contentType).toBe("application/octet-stream");
  expect(req.headers).toEqual({ Authorization: "Bearer tok" });
  expect(new Uint8Array(req.body as ArrayBuffer)).toEqual(
    new Uint8Array([2, 3]),
  );
});

test("passes JSON bodies as strings and returns any status", async () => {
  const transport = requestUrlTransport(async (req) => {
    expect(req.body).toBe('{"a":1}');
    expect(req.contentType).toBe("application/json");
    return response(409, '{"head":3}');
  });
  const res = await transport({
    method: "POST",
    url: "https://s.test/x",
    headers: { "Content-Type": "application/json" },
    body: '{"a":1}',
  });
  expect(res.status).toBe(409);
  expect(new TextDecoder().decode(res.body)).toBe('{"head":3}');
});

test("a rejected request becomes a NetworkError", async () => {
  const transport = requestUrlTransport(async () => {
    throw new Error("net::ERR_INTERNET_DISCONNECTED");
  });
  const p = transport({ method: "GET", url: "https://s.test/x", headers: {} });
  await expect(p).rejects.toBeInstanceOf(NetworkError);
  await expect(p).rejects.toThrow("ERR_INTERNET_DISCONNECTED");
});

/** A requestUrl whose calls only finish when the test says so. */
function controlledRequestUrl() {
  const calls: {
    req: RequestUrlParam;
    resolve: (res: RequestUrlResponse) => void;
    reject: (e: unknown) => void;
  }[] = [];
  const requestUrl = (req: RequestUrlParam) =>
    new Promise<RequestUrlResponse>((resolve, reject) => {
      calls.push({ req, resolve, reject });
    });
  return { calls, requestUrl };
}

const get = { method: "GET", url: "https://s.test/x", headers: {} } as const;

test("a request that takes too long becomes a NetworkError, and its late result is ignored", async () => {
  const clock = new ManualClock();
  const { calls, requestUrl } = controlledRequestUrl();
  const transport = requestUrlTransport(requestUrl, { clock });
  let outcome: unknown = "pending";
  const p = transport(get).then(
    (res) => (outcome = res),
    (e: unknown) => (outcome = e),
  );
  await clock.advance(29_999);
  expect(outcome).toBe("pending");
  await clock.advance(1);
  await p;
  expect(outcome).toBeInstanceOf(NetworkError);
  expect(String(outcome)).toContain("timed out after 30 s");
  // requestUrl cannot be cancelled; when it finally answers, nothing happens.
  calls[0]!.resolve(response(200, "late"));
  await Promise.resolve();
  expect(outcome).toBeInstanceOf(NetworkError);
});

test("a request that answers in time clears its timer", async () => {
  const clock = new ManualClock();
  const { calls, requestUrl } = controlledRequestUrl();
  const transport = requestUrlTransport(requestUrl, { clock });
  const p = transport(get);
  expect(clock.pendingTimers).toBe(1);
  calls[0]!.resolve(response(200, "ok"));
  expect((await p).status).toBe(200);
  expect(clock.pendingTimers).toBe(0);
  expect(transport.abandonPending()).toBe(0);
});

test("abandonPending rejects every pending request with a NetworkError", async () => {
  const clock = new ManualClock();
  const { calls, requestUrl } = controlledRequestUrl();
  const transport = requestUrlTransport(requestUrl, { clock });
  const a = transport(get);
  const b = transport({ ...get, method: "POST", body: "{}" });
  const done = transport(get);
  calls[2]!.resolve(response(204, ""));
  await done;
  expect(transport.abandonPending()).toBe(2);
  await expect(a).rejects.toBeInstanceOf(NetworkError);
  await expect(b).rejects.toThrow("abandoned");
  expect(clock.pendingTimers).toBe(0);
  // Requests made afterwards work as usual.
  const c = transport(get);
  calls[3]!.resolve(response(200, "ok"));
  expect((await c).status).toBe(200);
});

test("the timeout grows with the bytes sent and the response expected", () => {
  expect(requestTimeoutMs(get)).toBe(30_000);
  expect(requestTimeoutMs({ ...get, body: "x".repeat(32 * 1024) })).toBe(
    31_000,
  );
  const chunk = new Uint8Array(4 * 1024 * 1024);
  expect(requestTimeoutMs({ ...get, method: "PUT", body: chunk })).toBe(
    30_000 + 128_000,
  );
  expect(requestTimeoutMs({ ...get, responseBytes: 4 * 1024 * 1024 })).toBe(
    30_000 + 128_000,
  );
  expect(requestTimeoutMs(get, { baseMs: 1000, minBytesPerSecond: 1 })).toBe(
    1000,
  );
});

test("chunk downloads ask for the longer timeout of a full chunk", async () => {
  const clock = new ManualClock();
  const { calls, requestUrl } = controlledRequestUrl();
  const api = new HttpApiClient({
    baseUrl: "https://s.test",
    deviceToken: "tok",
    transport: requestUrlTransport(requestUrl, { clock }),
  });
  let failed = false;
  const p = api.getChunk("vault_0123456789", "a".repeat(52)).catch(() => {
    failed = true;
  });
  await clock.advance(60_000);
  expect(failed).toBe(false);
  const expected = requestTimeoutMs({
    ...get,
    responseBytes: MAX_CHUNK_OBJECT_BYTES,
  });
  await clock.advance(expected - 60_000);
  await p;
  expect(failed).toBe(true);
  expect(calls).toHaveLength(1);
});

test("toArrayBuffer copies only views that do not span their buffer", () => {
  const whole = new Uint8Array([1, 2]);
  expect(toArrayBuffer(whole)).toBe(whole.buffer);
  const view = new Uint8Array([1, 2, 3]).subarray(1);
  expect([...new Uint8Array(toArrayBuffer(view))]).toEqual([2, 3]);
});
