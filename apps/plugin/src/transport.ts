// The sync engine's HttpTransport over Obsidian's `requestUrl`, which works on
// desktop and mobile and is not subject to CORS (plan §5.2). `requestUrl` is
// passed in, so this module only imports types from `obsidian` and is tested
// without it.

import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import type {
  HttpRequest,
  HttpResponse,
  HttpTransport,
} from "./sync/http-api.ts";
import { type Clock, systemClock } from "./sync/types.ts";

export type RequestUrlFn = (
  request: RequestUrlParam,
) => Promise<RequestUrlResponse>;

/**
 * The request never got an HTTP response: no network, DNS, TLS, refused,
 * timed out, or abandoned.
 */
export class NetworkError extends Error {
  constructor(override readonly cause: unknown) {
    super(
      `network error: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    this.name = "NetworkError";
  }
}

export interface RequestTimeouts {
  /** What every request gets, before its size is counted. Default 30 s. */
  baseMs?: number;
  /**
   * The slowest link to wait for, in bytes per second. Each request also gets
   * the time to move its body and its `responseBytes` at this rate. Default
   * 32 KiB/s, which gives a 4 MiB chunk about 2.5 minutes.
   */
  minBytesPerSecond?: number;
}

export interface RequestUrlTransportOptions extends RequestTimeouts {
  clock?: Clock;
}

/** An HttpTransport whose pending requests can be given up on. */
export interface AbandonableTransport extends HttpTransport {
  /**
   * Rejects every pending request with a {@link NetworkError} and ignores its
   * late result. Returns how many requests were abandoned.
   */
  abandonPending(): number;
}

const DEFAULT_BASE_MS = 30_000;
const DEFAULT_MIN_BYTES_PER_SECOND = 32 * 1024;

/** How long `req` may take before it is abandoned. */
export function requestTimeoutMs(
  req: HttpRequest,
  o: RequestTimeouts = {},
): number {
  const base = o.baseMs ?? DEFAULT_BASE_MS;
  const rate = o.minBytesPerSecond ?? DEFAULT_MIN_BYTES_PER_SECOND;
  const sent =
    req.body === undefined
      ? 0
      : typeof req.body === "string"
        ? req.body.length
        : req.body.byteLength;
  const bytes = sent + (req.responseBytes ?? 0);
  return base + Math.ceil((bytes / rate) * 1000);
}

/**
 * Network failures reject with {@link NetworkError} (the plugin reports them
 * as offline); every HTTP status resolves, since `throw: false` is set.
 *
 * A request that takes longer than {@link requestTimeoutMs} also rejects with
 * a NetworkError, so a hung request (for example one a phone suspended in the
 * background) cannot block the sync engine. `requestUrl` cannot be cancelled,
 * so a timed-out or abandoned request keeps running and its result is
 * ignored.
 */
export function requestUrlTransport(
  requestUrl: RequestUrlFn,
  options: RequestUrlTransportOptions = {},
): AbandonableTransport {
  const clock = options.clock ?? systemClock;
  const pending = new Set<(error: NetworkError) => void>();

  const transport = (req: HttpRequest) =>
    new Promise<HttpResponse>((resolve, reject) => {
      const headers = { ...req.headers };
      const contentType = headers["Content-Type"];
      delete headers["Content-Type"];
      const body =
        req.body instanceof Uint8Array ? toArrayBuffer(req.body) : req.body;
      const ms = requestTimeoutMs(req, options);

      let settled = false;
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clock.clearTimeout(timer);
        pending.delete(abandon);
        fn();
      };
      const abandon = (error: NetworkError) => settle(() => reject(error));
      const timer = clock.setTimeout(
        () =>
          abandon(
            new NetworkError(
              new Error(`request timed out after ${Math.round(ms / 1000)} s`),
            ),
          ),
        ms,
      );
      pending.add(abandon);

      let sent: Promise<RequestUrlResponse>;
      try {
        sent = requestUrl({
          url: req.url,
          method: req.method,
          headers,
          ...(contentType ? { contentType } : {}),
          ...(body !== undefined ? { body } : {}),
          throw: false,
        });
      } catch (e) {
        abandon(new NetworkError(e));
        return;
      }
      sent.then(
        (res) =>
          settle(() => {
            try {
              resolve({
                status: res.status,
                body: new Uint8Array(res.arrayBuffer),
              });
            } catch (e) {
              reject(new NetworkError(e));
            }
          }),
        (e: unknown) => abandon(new NetworkError(e)),
      );
    });

  const abandonPending = () => {
    const all = [...pending];
    const error = new NetworkError(
      new Error("request abandoned when the app resumed"),
    );
    for (const abandon of all) abandon(error);
    return all.length;
  };

  return Object.assign(transport, { abandonPending });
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
