// A small plain-fetch router. Routes declare a method, a path pattern with
// `:name` segments and whether they need a device token. The router matches
// the request, runs the bearer-token check for device routes and turns thrown
// `HttpError`s into error responses.

import { WS_TOKEN_PROTOCOL_PREFIX } from "@privatesync/protocol";
import type { AccountApi } from "./account.ts";
import type { BlobStore } from "./blobs.ts";
import { errorResponse, HttpError } from "./http.ts";
import type { VaultApi } from "./vault.ts";

/**
 * A vault's Durable Object as the routes see it: {@link VaultApi} over RPC,
 * plus `fetch`, which takes WebSocket upgrades.
 */
export interface VaultStub extends VaultApi {
  fetch(request: Request): Promise<Response>;
}

/** What route handlers can reach. Tests pass fakes. */
export interface Services {
  account: AccountApi;
  /** `ADMIN_SECRET`; `undefined` if the secret is not set. */
  adminSecret: string | undefined;
  /** The vault's Durable Object. The ID is valid and in the registry. */
  vault(vaultId: string): VaultStub;
  /** The R2 bucket of chunks and checkpoints. */
  bucket: BlobStore;
  /** The time in ms since the epoch. */
  now(): number;
}

export interface RouteContext {
  request: Request;
  url: URL;
  /** Decoded values of the pattern's `:name` segments. */
  params: Record<string, string>;
  services: Services;
}

/** Context of a route that needs a device token. */
export interface DeviceContext extends RouteContext {
  /** The device the bearer token belongs to. */
  deviceId: string;
}

export type Method = "GET" | "POST" | "PUT" | "DELETE";

export type Route =
  | {
      method: Method;
      pattern: string;
      auth: "none";
      handler: (ctx: RouteContext) => Promise<Response>;
    }
  | {
      method: Method;
      pattern: string;
      auth: "device";
      handler: (ctx: DeviceContext) => Promise<Response>;
    };

/** A route anyone can call. */
export function publicRoute(
  method: Method,
  pattern: string,
  handler: (ctx: RouteContext) => Promise<Response>,
): Route {
  return { method, pattern, auth: "none", handler };
}

/** A route that needs `Authorization: Bearer <deviceToken>`. */
export function deviceRoute(
  method: Method,
  pattern: string,
  handler: (ctx: DeviceContext) => Promise<Response>,
): Route {
  return { method, pattern, auth: "device", handler };
}

/** Matches `path` against `pattern`; returns the params, or `null`. */
export function matchPath(
  pattern: string,
  path: string,
): Record<string, string> | null {
  const want = pattern.split("/");
  const got = path.split("/");
  if (want.length !== got.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < want.length; i++) {
    const w = want[i]!;
    const g = got[i]!;
    if (w.startsWith(":")) {
      if (g === "") return null;
      try {
        params[w.slice(1)] = decodeURIComponent(g);
      } catch {
        return null;
      }
    } else if (w !== g) {
      return null;
    }
  }
  return params;
}

/** The token of an `Authorization: Bearer <token>` header, or `null`. */
export function bearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization");
  const match = header?.match(/^Bearer +([^\s]+) *$/i);
  return match?.[1] ?? null;
}

/** True if `request` asks for a WebSocket upgrade. */
export function isWebSocketUpgrade(request: Request): boolean {
  return request.headers.get("Upgrade")?.toLowerCase() === "websocket";
}

/** The subprotocols a WebSocket upgrade offers, in order. */
export function webSocketProtocols(request: Request): string[] {
  const header = request.headers.get("Sec-WebSocket-Protocol") ?? "";
  return header
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
}

/**
 * The request's device token: the bearer token, or, on a WebSocket upgrade,
 * the token in an `r2os.token.<token>` subprotocol, since browsers cannot set
 * `Authorization` on a WebSocket.
 */
export function deviceToken(request: Request): string | null {
  const bearer = bearerToken(request);
  if (bearer || !isWebSocketUpgrade(request)) return bearer;
  const offered = webSocketProtocols(request).find((p) =>
    p.startsWith(WS_TOKEN_PROTOCOL_PREFIX),
  );
  return offered?.slice(WS_TOKEN_PROTOCOL_PREFIX.length) || null;
}

function unauthorized(code: string, message: string) {
  return new HttpError(401, code, message, { "WWW-Authenticate": "Bearer" });
}

/** Builds a fetch handler that serves `routes`. */
export function createRouter(routes: readonly Route[]) {
  return async function route(
    request: Request,
    services: Services,
  ): Promise<Response> {
    const url = new URL(request.url);
    try {
      const allowed: Method[] = [];
      for (const r of routes) {
        const params = matchPath(r.pattern, url.pathname);
        if (!params) continue;
        if (r.method !== request.method) {
          allowed.push(r.method);
          continue;
        }
        const ctx: RouteContext = { request, url, params, services };
        if (r.auth === "none") return await r.handler(ctx);
        const token = deviceToken(request);
        if (!token) {
          throw unauthorized("unauthorized", "missing bearer device token");
        }
        const deviceId = await services.account.authenticate(token);
        if (!deviceId) {
          throw unauthorized(
            "invalid_token",
            "unknown or revoked device token",
          );
        }
        return await r.handler({ ...ctx, deviceId });
      }
      if (allowed.length > 0) {
        throw new HttpError(
          405,
          "method_not_allowed",
          `${request.method} is not allowed here`,
          { Allow: allowed.join(", ") },
        );
      }
      throw new HttpError(404, "not_found", `no route for ${url.pathname}`);
    } catch (e) {
      if (e instanceof HttpError) return e.toResponse();
      console.error("unhandled error", e);
      return errorResponse(500, "internal", "internal error");
    }
  };
}
