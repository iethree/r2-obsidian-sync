// Management proofs for tests, made the way clients make them: an HMAC under
// the management key over `managementProofMessage`.

import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  formatManagementProof,
  managementProofMessage,
} from "@privatesync/protocol";
import type { ManagementRequest } from "./account.ts";
import type { Clock } from "./sql.ts";

/** A management key, as base64url. */
export const MANAGEMENT_KEY = bytesToBase64Url(
  Uint8Array.from({ length: 32 }, (_, i) => i + 1),
);
/** Another one, for a rotation to switch to. */
export const NEXT_MANAGEMENT_KEY = bytesToBase64Url(
  Uint8Array.from({ length: 32 }, (_, i) => 100 + i),
);

let counter = 0;

/** A fresh nonce: 16 bytes as base64url. */
export function nonce(): string {
  const bytes = new Uint8Array(16);
  new DataView(bytes.buffer).setUint32(0, ++counter);
  return bytesToBase64Url(bytes);
}

export interface ProofOptions {
  key?: string;
  timestamp: number;
  nonce?: string;
}

/** The `MANAGEMENT_PROOF_HEADER` value for a request. */
export function managementProof(
  method: string,
  path: string,
  body: string,
  options: ProofOptions,
): string {
  const n = options.nonce ?? nonce();
  const message = managementProofMessage({
    method,
    path,
    bodySha256: bytesToHex(sha256(new TextEncoder().encode(body))),
    timestamp: options.timestamp,
    nonce: n,
  });
  const mac = hmac(
    sha256,
    base64UrlToBytes(options.key ?? MANAGEMENT_KEY),
    new TextEncoder().encode(message),
  );
  return formatManagementProof({
    timestamp: options.timestamp,
    nonce: n,
    mac: bytesToBase64Url(mac),
  });
}

/** What `AccountApi`'s sensitive methods take, with a valid proof. */
export function managementRequest(
  clock: Clock,
  method: string,
  path: string,
  body = "",
  options: Partial<ProofOptions> = {},
): ManagementRequest {
  return {
    method,
    path,
    bodySha256: bytesToHex(sha256(new TextEncoder().encode(body))),
    proof: managementProof(method, path, body, {
      timestamp: clock.now(),
      ...options,
    }),
  };
}
