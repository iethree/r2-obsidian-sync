// Response builders and request-body parsing shared by every route.

import type { ErrorResponse } from "@r2os/protocol";
import type { z } from "zod";

/** Largest JSON request body accepted. Account payloads are a few KiB. */
export const MAX_JSON_BODY_BYTES = 64 * 1024;

export function json(
  body: unknown,
  status = 200,
  headers?: HeadersInit,
): Response {
  return Response.json(body, { status, headers });
}

export function noContent(): Response {
  return new Response(null, { status: 204 });
}

/** A response with the protocol's {@link ErrorResponse} body. */
export function errorResponse(
  status: number,
  code: string,
  message: string,
  headers?: HeadersInit,
): Response {
  const body: ErrorResponse = { error: { code, message } };
  return json(body, status, headers);
}

/** Thrown by route code to send an error response. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers?: HeadersInit,
  ) {
    super(message);
  }

  toResponse(): Response {
    return errorResponse(this.status, this.code, this.message, this.headers);
  }
}

/**
 * Reads the request body as JSON and validates it against `schema`. Throws an
 * {@link HttpError}: 413 if the body is too large, 400 if it is not JSON or
 * does not match.
 */
export async function readJson<S extends z.ZodType>(
  request: Request,
  schema: S,
): Promise<z.output<S>> {
  const declared = Number(request.headers.get("Content-Length") ?? 0);
  if (declared > MAX_JSON_BODY_BYTES) throw tooLarge();
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_JSON_BODY_BYTES) {
    throw tooLarge();
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid_json", "request body is not JSON");
  }
  const result = schema.safeParse(value);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`)
      .join("; ");
    throw new HttpError(400, "invalid_request", issues);
  }
  return result.data;
}

function tooLarge() {
  return new HttpError(
    413,
    "body_too_large",
    `request body is over ${MAX_JSON_BODY_BYTES} bytes`,
  );
}
