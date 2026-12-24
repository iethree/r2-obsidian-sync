import { expect, test } from "bun:test";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { HttpApiClient } from "./sync/http-api.ts";
import {
  NetworkError,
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

test("toArrayBuffer copies only views that do not span their buffer", () => {
  const whole = new Uint8Array([1, 2]);
  expect(toArrayBuffer(whole)).toBe(whole.buffer);
  const view = new Uint8Array([1, 2, 3]).subarray(1);
  expect([...new Uint8Array(toArrayBuffer(view))]).toEqual([2, 3]);
});
