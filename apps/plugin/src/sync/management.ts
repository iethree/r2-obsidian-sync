// Management proofs (plan §3.2): what a request that changes keys or devices,
// or deletes anything, sends on top of the device token.

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { managementMac, randomBytes } from "@privatesync/crypto";
import {
  bytesToBase64Url,
  formatManagementProof,
  managementProofMessage,
} from "@privatesync/protocol";

const encoder = new TextEncoder();

/**
 * The `MANAGEMENT_PROOF_HEADER` value for one request, under the management
 * key, HKDF(MK, "r2os/v1/management"). It holds for this method, path and
 * body only, once, and for a few minutes around `timestamp`.
 */
export function managementProof(
  key: Uint8Array,
  request: { method: string; path: string; body: string; timestamp: number },
): string {
  const { method, path, body, timestamp } = request;
  const nonce = bytesToBase64Url(randomBytes(16));
  const message = managementProofMessage({
    method,
    path,
    bodySha256: bytesToHex(sha256(encoder.encode(body))),
    timestamp,
    nonce,
  });
  return formatManagementProof({
    timestamp,
    nonce,
    mac: bytesToBase64Url(managementMac(key, message)),
  });
}
