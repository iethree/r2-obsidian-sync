// The management proof of sensitive requests, as the routes see it: reading
// what it covers, and the errors for a refused one. `AccountService` checks it.

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { MANAGEMENT_PROOF_HEADER } from "@privatesync/protocol";
import type { ManagementDenial, ManagementRequest } from "./account.ts";
import { HttpError, MAX_JSON_BODY_BYTES, readText } from "./http.ts";
import type { DeviceContext } from "./router.ts";

/**
 * Error responses for refused management proofs. 403 rather than 401: the
 * device token is fine, so clients must not read these as a revocation.
 */
const DENIALS: Record<ManagementDenial, [code: string, message: string]> = {
  missing: [
    "management_proof_required",
    "This request needs proof that the device holds the account key. Update the PrivateSync plugin on this device.",
  ],
  not_set_up: [
    "management_not_set_up",
    "This account has no management key yet. Unlock on a device with an updated PrivateSync plugin and confirm the account's devices.",
  ],
  invalid: ["invalid_management_proof", "the management proof does not verify"],
  expired: [
    "management_proof_expired",
    "the management proof's time is too far from the server's clock; check this device's date and time",
  ],
  replayed: [
    "management_proof_replayed",
    "this management proof was used before",
  ],
};

/** The error response for a refused proof. */
export function denied(reason: ManagementDenial): HttpError {
  const [code, message] = DENIALS[reason];
  return new HttpError(403, code, message);
}

/**
 * Reads the body of a sensitive request and what its management proof
 * covers. A request with no proof at all is refused before its body is
 * parsed, so an old client gets `management_proof_required` rather than a
 * schema error. The proof itself is checked by `AccountApi`: in the same
 * transaction as the write, or with `authorize`.
 */
export async function managed(
  ctx: DeviceContext,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<{ text: string; auth: ManagementRequest }> {
  const proof = ctx.request.headers.get(MANAGEMENT_PROOF_HEADER);
  if (!proof) throw denied("missing");
  const text = await readText(ctx.request, maxBytes);
  return {
    text,
    auth: {
      method: ctx.request.method,
      path: ctx.url.pathname,
      bodySha256: bytesToHex(sha256(new TextEncoder().encode(text))),
      proof,
    },
  };
}
