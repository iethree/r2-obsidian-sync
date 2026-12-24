// The sync engine's HttpTransport over Obsidian's `requestUrl`, which works on
// desktop and mobile and is not subject to CORS (plan §5.2). `requestUrl` is
// passed in, so this module only imports types from `obsidian` and is tested
// without it.

import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import type { HttpTransport } from "./sync/http-api.ts";

export type RequestUrlFn = (
  request: RequestUrlParam,
) => Promise<RequestUrlResponse>;

/** The request never got an HTTP response: no network, DNS, TLS, refused. */
export class NetworkError extends Error {
  constructor(override readonly cause: unknown) {
    super(
      `network error: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "NetworkError";
  }
}

/**
 * Network failures reject with {@link NetworkError} (the plugin reports them
 * as offline); every HTTP status resolves, since `throw: false` is set.
 */
export function requestUrlTransport(requestUrl: RequestUrlFn): HttpTransport {
  return async (req) => {
    const headers = { ...req.headers };
    const contentType = headers["Content-Type"];
    delete headers["Content-Type"];
    const body =
      req.body instanceof Uint8Array ? toArrayBuffer(req.body) : req.body;
    let res: RequestUrlResponse;
    try {
      res = await requestUrl({
        url: req.url,
        method: req.method,
        headers,
        ...(contentType ? { contentType } : {}),
        ...(body !== undefined ? { body } : {}),
        throw: false,
      });
    } catch (e) {
      throw new NetworkError(e);
    }
    return { status: res.status, body: new Uint8Array(res.arrayBuffer) };
  };
}

/** The bytes as an ArrayBuffer of exactly their length. */
export function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  if (
    data.byteOffset === 0 &&
    data.byteLength === data.buffer.byteLength &&
    data.buffer instanceof ArrayBuffer
  ) {
    return data.buffer;
  }
  return data.slice().buffer as ArrayBuffer;
}
