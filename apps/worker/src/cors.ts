// CORS for the origins Obsidian's web views use (§5.2). Obsidian's
// `requestUrl` is not subject to CORS, but `fetch` and the WebSocket are.

import {
  ADMIN_SECRET_HEADER,
  MANAGEMENT_PROOF_HEADER,
} from "@privatesync/protocol";
import { errorResponse } from "./http.ts";

/** Desktop (Electron), iOS (Capacitor) and Android (Capacitor). */
export const ALLOWED_ORIGINS: ReadonlySet<string> = new Set([
  "app://obsidian.md",
  "capacitor://localhost",
  "http://localhost",
]);

const ALLOW_METHODS = "GET, POST, PUT, DELETE, OPTIONS";
const ALLOW_HEADERS = `Authorization, Content-Type, ${ADMIN_SECRET_HEADER}, ${MANAGEMENT_PROOF_HEADER}`;
const MAX_AGE_SECONDS = "86400";

/** True if `request` is a CORS preflight. */
export function isPreflight(request: Request): boolean {
  return (
    request.method === "OPTIONS" &&
    request.headers.has("Origin") &&
    request.headers.has("Access-Control-Request-Method")
  );
}

/** Answers a preflight: 204 for an allowed origin, 403 for any other. */
export function preflight(request: Request): Response {
  const origin = request.headers.get("Origin") ?? "";
  if (!ALLOWED_ORIGINS.has(origin)) {
    return errorResponse(403, "origin_not_allowed", "origin not allowed", {
      Vary: "Origin",
    });
  }
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": ALLOW_METHODS,
      "Access-Control-Allow-Headers": ALLOW_HEADERS,
      "Access-Control-Max-Age": MAX_AGE_SECONDS,
      Vary: "Origin",
    },
  });
}

/**
 * Adds `Access-Control-Allow-Origin` to `response` if the request came from
 * an allowed origin. WebSocket upgrades (101) are returned unchanged, since
 * copying the response would drop its socket.
 */
export function withCors(request: Request, response: Response): Response {
  if (response.status === 101) return response;
  const origin = request.headers.get("Origin");
  const out = new Response(response.body, response);
  out.headers.append("Vary", "Origin");
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    out.headers.set("Access-Control-Allow-Origin", origin);
  }
  return out;
}
