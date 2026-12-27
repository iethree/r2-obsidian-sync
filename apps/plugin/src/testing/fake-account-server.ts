// An in-memory stand-in for the Worker's account routes (plan §5.1), as an
// HttpTransport: enrolment, pairing codes, the keyring and its rotation,
// devices and the vault registry. Requests are validated with the protocol
// schemas and the rules follow AccountService (apps/worker/src/account.ts).
// The Worker's own tests cover the real thing; this serves the plugin's
// account and device logic. Management proofs are checked as the Worker
// checks them (key, method, path, body hash, nonce), so a test can play a
// thief with only a device token. Tests play a compromised server by
// editing the fields directly.

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { managementMac } from "@privatesync/crypto";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  type DeviceInfo,
  type DeviceWrap,
  EnrollRequest,
  type Keyring,
  MANAGEMENT_PROOF_HEADER,
  managementProofMessage,
  parseManagementProof,
  PutDeviceRequest,
  PutKeyringRequest,
  RotateKeyringRequest,
  routes,
  VaultRecord,
} from "@privatesync/protocol";
import type { HttpRequest, HttpResponse } from "../sync/http-api.ts";

export const FAKE_SERVER_URL = "https://sync.example.test";
export const FAKE_ADMIN_SECRET = "admin-secret";

interface Device {
  deviceId: string;
  enrolledVia: "admin" | "pairing";
  createdAt: number;
  pairedBy: string | null;
  enrolmentKey: { xwingPublicKey: string; keyProof: string } | null;
  wrap: DeviceWrap | null;
}

const encoder = new TextEncoder();

export class FakeAccountServer {
  /** Device token to device ID. */
  tokens = new Map<string, string>();
  devices = new Map<string, Device>();
  /** Normalized server code to the ID of the device that minted it. */
  pairingCodes = new Map<string, string>();
  keyring: { version: number; keyring: Keyring | null } = {
    version: 0,
    keyring: null,
  };
  vaults: VaultRecord[] = [];
  /** The management key, base64url; `null` until the first keyring write. */
  managementKey: string | null = null;
  /** Nonces of accepted management proofs. */
  nonces = new Set<string>();
  /** False plays a Worker from before management proofs. */
  supportsManagement = true;
  requests: HttpRequest[] = [];
  /** Runs before a rotation is checked, to change state under it. */
  beforeRotate: (() => void) | undefined;
  private n = 0;

  constructor(readonly serverUrl = FAKE_SERVER_URL) {}

  /** The device ID a token belongs to. */
  deviceOf(token: string): string | undefined {
    return this.tokens.get(token);
  }

  /** Mints a pairing code for `deviceId`, as `POST /v1/pairing-codes` does. */
  mintPairingCode(deviceId: string): string {
    const n = String(++this.n).padStart(10, "0");
    const code = `${n.slice(0, 5)}-${n.slice(5)}`;
    this.pairingCodes.set(normalize(code), deviceId);
    return code;
  }

  transport = async (req: HttpRequest): Promise<HttpResponse> => {
    this.requests.push(req);
    if (!req.url.startsWith(this.serverUrl)) {
      throw new Error(`unexpected URL ${req.url}`);
    }
    const path = req.url.slice(this.serverUrl.length);
    const body =
      typeof req.body === "string" ? JSON.parse(req.body) : undefined;

    if (req.method === "POST" && path === routes.enroll()) {
      const r = EnrollRequest.parse(body);
      let pairedBy: string | null = null;
      if (r.kind === "admin") {
        if (r.adminSecret !== FAKE_ADMIN_SECRET) {
          return error(401, "invalid_admin_secret");
        }
      } else {
        const code = normalize(r.pairingCode);
        pairedBy = this.pairingCodes.get(code) ?? null;
        if (!pairedBy) return error(401, "invalid_pairing_code");
        this.pairingCodes.delete(code);
      }
      const i = ++this.n;
      const deviceToken = `token-${i}`;
      const deviceId = `device-${String(i).padStart(6, "0")}`;
      this.tokens.set(deviceToken, deviceId);
      this.devices.set(deviceId, {
        deviceId,
        enrolledVia: r.kind,
        createdAt: i,
        pairedBy,
        enrolmentKey:
          r.kind === "pairing"
            ? { xwingPublicKey: r.xwingPublicKey, keyProof: r.keyProof }
            : null,
        wrap: null,
      });
      return reply(201, { deviceId, deviceToken });
    }

    const token = req.headers.Authorization?.replace(/^Bearer /, "");
    const me = token ? this.tokens.get(token) : undefined;
    if (!me) return error(401, "invalid_token");

    if (path === routes.pairingCodes() && req.method === "POST") {
      return reply(201, {
        pairingCode: this.mintPairingCode(me),
        expiresAt: Date.now() + 600_000,
      });
    }
    if (path === routes.keyring() && req.method === "GET") {
      if (!this.supportsManagement) return reply(200, this.keyring);
      return reply(200, {
        ...this.keyring,
        managementKeySet: this.managementKey !== null,
      });
    }
    const sensitive =
      this.supportsManagement &&
      ((path === routes.keyring() && req.method === "PUT") ||
        (path === routes.rotateKeyring() && req.method === "POST") ||
        (/^\/v1\/devices\/[^/]+$/.test(path) &&
          (req.method === "PUT" || req.method === "DELETE")));
    if (sensitive) {
      const header = req.headers[MANAGEMENT_PROOF_HEADER];
      if (!header) return error(403, "management_proof_required");
      // A first keyring write sets the key, and its proof uses it.
      const key =
        this.managementKey ??
        (path === routes.keyring() ? (body?.managementKey ?? null) : null);
      if (!key) return error(403, "management_not_set_up");
      const denied = this.checkProof(key, req, path, header);
      if (denied) return error(403, denied);
    }
    if (path === routes.keyring() && req.method === "PUT") {
      const r = PutKeyringRequest.parse(body);
      if (r.expectedVersion !== this.keyring.version) {
        return reply(409, { version: this.keyring.version });
      }
      if (this.keyring.keyring?.deviceRegistry && !r.keyring.deviceRegistry) {
        return error(400, "registry_required");
      }
      this.keyring = { version: this.keyring.version + 1, keyring: r.keyring };
      if (this.supportsManagement) {
        this.managementKey ??= r.managementKey ?? null;
      }
      return reply(200, { version: this.keyring.version });
    }
    if (path === routes.rotateKeyring() && req.method === "POST") {
      this.beforeRotate?.();
      return this.rotate(RotateKeyringRequest.parse(body));
    }
    if (path === routes.devices() && req.method === "GET") {
      return reply(200, { devices: [...this.devices.values()].map(info) });
    }
    const deviceMatch = /^\/v1\/devices\/([^/]+)$/.exec(path);
    if (deviceMatch) {
      const device = this.devices.get(deviceMatch[1]!);
      if (req.method === "GET") {
        return device?.wrap ? reply(200, device.wrap) : error(404, "not_found");
      }
      if (req.method === "PUT") {
        const wrap = PutDeviceRequest.parse(body);
        if (wrap.deviceId !== deviceMatch[1]) {
          return error(400, "invalid_request");
        }
        if (!device) return error(404, "not_found");
        device.wrap = wrap;
        return { status: 204, body: new Uint8Array() };
      }
      if (req.method === "DELETE") {
        if (!device) return error(404, "not_found");
        this.devices.delete(device.deviceId);
        for (const [t, id] of this.tokens) {
          if (id === device.deviceId) this.tokens.delete(t);
        }
        for (const [c, id] of this.pairingCodes) {
          if (id === device.deviceId) this.pairingCodes.delete(c);
        }
        return { status: 204, body: new Uint8Array() };
      }
    }
    if (path === routes.vaults() && req.method === "GET") {
      return reply(200, { vaults: this.vaults });
    }
    if (path === routes.vaults() && req.method === "POST") {
      const r = VaultRecord.parse(body);
      if (this.vaults.some((v) => v.vaultId === r.vaultId)) {
        return error(409, "vault_exists");
      }
      this.vaults.push(r);
      return reply(201, r);
    }
    return error(404, "not_found");
  };

  private rotate(r: RotateKeyringRequest): HttpResponse {
    if (
      this.keyring.version === 0 ||
      r.expectedVersion !== this.keyring.version
    ) {
      return error(409, "version_mismatch");
    }
    const wrapped = [...this.devices.values()].filter((d) => d.wrap);
    const ids = new Set(r.devices.map((w) => w.deviceId));
    if (
      ids.size !== r.devices.length ||
      ids.size !== wrapped.length ||
      r.devices.some(
        (w) =>
          this.devices.get(w.deviceId)?.wrap?.xwingPublicKey !==
          w.xwingPublicKey,
      )
    ) {
      return error(409, "devices_mismatch");
    }
    const vaultIds = new Set(r.vaults.map((v) => v.vaultId));
    if (
      vaultIds.size !== r.vaults.length ||
      vaultIds.size !== this.vaults.length ||
      this.vaults.some((v) => !vaultIds.has(v.vaultId))
    ) {
      return error(409, "vaults_mismatch");
    }
    this.keyring = { version: this.keyring.version + 1, keyring: r.keyring };
    if (this.supportsManagement) this.managementKey = r.managementKey;
    for (const w of r.devices) this.devices.get(w.deviceId)!.wrap = w;
    this.vaults = this.vaults.map((v) => ({
      ...v,
      wrappedVK: r.vaults.find((n) => n.vaultId === v.vaultId)!.wrappedVK,
    }));
    return reply(200, { version: this.keyring.version });
  }

  private checkProof(
    key: string,
    req: HttpRequest,
    path: string,
    header: string,
  ): string | null {
    const proof = parseManagementProof(header);
    if (!proof) return "invalid_management_proof";
    const body = typeof req.body === "string" ? req.body : "";
    const message = managementProofMessage({
      method: req.method,
      path,
      bodySha256: bytesToHex(sha256(encoder.encode(body))),
      timestamp: proof.timestamp,
      nonce: proof.nonce,
    });
    const mac = bytesToBase64Url(managementMac(base64UrlToBytes(key), message));
    if (mac !== proof.mac) return "invalid_management_proof";
    if (this.nonces.has(proof.nonce)) return "management_proof_replayed";
    this.nonces.add(proof.nonce);
    return null;
  }
}

function info(d: Device): DeviceInfo {
  return {
    deviceId: d.deviceId,
    enrolledVia: d.enrolledVia,
    createdAt: d.createdAt,
    pairedBy: d.pairedBy,
    xwingPublicKey:
      d.wrap?.xwingPublicKey ?? d.enrolmentKey?.xwingPublicKey ?? null,
    keyProof: d.enrolmentKey?.keyProof ?? null,
    hasWrap: d.wrap !== null,
  };
}

function normalize(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "");
}

function reply(status: number, value: unknown): HttpResponse {
  return { status, body: encoder.encode(JSON.stringify(value)) };
}

function error(status: number, code: string): HttpResponse {
  return reply(status, { error: { code, message: code } });
}
