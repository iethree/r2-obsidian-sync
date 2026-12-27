// Account routes of the v1 API (§5.1): enrolment, pairing codes, the keyring,
// device wraps and the vault registry. Each validates its input against the
// protocol schemas and calls `AccountApi`. Keyring writes, rotation, device
// wrap writes and revocation also need a management proof (`managed`).

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  API_PREFIX,
  MANAGEMENT_PROOF_HEADER,
  CreateVaultRequest,
  DeviceId,
  EnrollRequest,
  PutDeviceRequest,
  PutKeyringRequest,
  RotateKeyringRequest,
  routes,
  type CreatePairingCodeResponse,
  type CreateVaultResponse,
  type EnrollResponse,
  type GetDeviceResponse,
  type GetKeyringResponse,
  type KeyringConflictResponse,
  type ListDevicesResponse,
  type ListVaultsResponse,
  type PutKeyringResponse,
  type RotateKeyringResponse,
} from "@privatesync/protocol";
import type {
  DeviceWriteResult,
  ManagementDenial,
  ManagementRequest,
} from "./account.ts";
import {
  HttpError,
  json,
  MAX_JSON_BODY_BYTES,
  noContent,
  parseJson,
  readJson,
  readText,
} from "./http.ts";
import {
  deviceRoute,
  type DeviceContext,
  publicRoute,
  type Route,
} from "./router.ts";
import { secretsEqual } from "./secrets.ts";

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

function denied(reason: ManagementDenial): HttpError {
  const [code, message] = DENIALS[reason];
  return new HttpError(403, code, message);
}

/**
 * Reads the body of a sensitive request and what its management proof
 * covers. A request with no proof at all is refused before its body is
 * parsed, so an old client gets `management_proof_required` rather than a
 * schema error. The proof itself is checked by `AccountApi`, in the same
 * transaction as the write.
 */
async function managed(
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

function deviceWriteResponse(result: DeviceWriteResult, deviceId: string) {
  if (result.ok) return noContent();
  if ("denied" in result) throw denied(result.denied);
  throw deviceNotFound(deviceId);
}

function deviceIdParam(params: Record<string, string>): string {
  const result = DeviceId.safeParse(params.id);
  if (!result.success) {
    throw new HttpError(400, "invalid_request", "invalid device ID");
  }
  return result.data;
}

function deviceNotFound(deviceId: string) {
  return new HttpError(404, "not_found", `no device ${deviceId}`);
}

/** A rotation carries a ~3 KiB wrap per device, so it gets a larger limit. */
const MAX_ROTATION_BODY_BYTES = 1024 * 1024;

const ROTATION_MISMATCH = {
  version: "the keyring changed since it was read",
  devices: "the devices with a wrap are not the ones given",
  vaults: "the vaults in the registry are not the ones given",
} as const;

export const accountRoutes: Route[] = [
  publicRoute("POST", routes.enroll(), async ({ request, services }) => {
    const body = await readJson(request, EnrollRequest);
    let enrolled: EnrollResponse | null;
    if (body.kind === "admin") {
      if (!services.adminSecret) {
        throw new HttpError(500, "misconfigured", "ADMIN_SECRET is not set");
      }
      if (!(await secretsEqual(body.adminSecret, services.adminSecret))) {
        throw new HttpError(401, "invalid_admin_secret", "wrong admin secret");
      }
      enrolled = await services.account.enrollWithAdminSecret();
    } else {
      enrolled = await services.account.enrollWithPairingCode(
        body.pairingCode,
        { xwingPublicKey: body.xwingPublicKey, keyProof: body.keyProof },
      );
      if (!enrolled) {
        throw new HttpError(
          401,
          "invalid_pairing_code",
          "pairing code is unknown, used or expired",
        );
      }
    }
    return json(enrolled satisfies EnrollResponse, 201);
  }),

  deviceRoute("POST", routes.pairingCodes(), async ({ services, deviceId }) => {
    const code = await services.account.createPairingCode(deviceId);
    return json(code satisfies CreatePairingCodeResponse, 201);
  }),

  deviceRoute("GET", routes.keyring(), async ({ services }) => {
    const keyring = await services.account.getKeyring();
    return json(keyring satisfies GetKeyringResponse);
  }),

  deviceRoute("PUT", routes.keyring(), async (ctx) => {
    const { text, auth } = await managed(ctx);
    const body = parseJson(text, PutKeyringRequest);
    const result = await ctx.services.account.putKeyring(body, auth);
    if (result.ok) {
      return json({ version: result.version } satisfies PutKeyringResponse);
    }
    if ("denied" in result) throw denied(result.denied);
    if (result.error === "registry_required") {
      throw new HttpError(
        400,
        "registry_required",
        "the stored keyring has a device registry; the new one must too",
      );
    }
    return json(
      { version: result.version } satisfies KeyringConflictResponse,
      409,
    );
  }),

  deviceRoute("POST", routes.rotateKeyring(), async (ctx) => {
    const { text, auth } = await managed(ctx, MAX_ROTATION_BODY_BYTES);
    const body = parseJson(text, RotateKeyringRequest);
    const result = await ctx.services.account.rotateKeyring(body, auth);
    if (!result.ok) {
      if ("denied" in result) throw denied(result.denied);
      throw new HttpError(
        409,
        `${result.mismatch}_mismatch`,
        ROTATION_MISMATCH[result.mismatch],
      );
    }
    return json({ version: result.version } satisfies RotateKeyringResponse);
  }),

  deviceRoute("GET", routes.devices(), async ({ services }) => {
    const devices = await services.account.listDevices();
    return json({ devices } satisfies ListDevicesResponse);
  }),

  deviceRoute("GET", `${API_PREFIX}/devices/:id`, async (ctx) => {
    const id = deviceIdParam(ctx.params);
    const wrap = await ctx.services.account.getDeviceWrap(id);
    if (!wrap) throw deviceNotFound(id);
    return json(wrap satisfies GetDeviceResponse);
  }),

  deviceRoute("PUT", `${API_PREFIX}/devices/:id`, async (ctx) => {
    const id = deviceIdParam(ctx.params);
    const { text, auth } = await managed(ctx);
    const wrap = parseJson(text, PutDeviceRequest);
    if (wrap.deviceId !== id) {
      throw new HttpError(
        400,
        "invalid_request",
        "deviceId in the body does not match the path",
      );
    }
    const result = await ctx.services.account.putDeviceWrap(wrap, auth);
    return deviceWriteResponse(result, id);
  }),

  deviceRoute("DELETE", `${API_PREFIX}/devices/:id`, async (ctx) => {
    const id = deviceIdParam(ctx.params);
    const { auth } = await managed(ctx);
    const result = await ctx.services.account.deleteDevice(id, auth);
    return deviceWriteResponse(result, id);
  }),

  deviceRoute("GET", routes.vaults(), async ({ services }) => {
    const vaults = await services.account.listVaults();
    return json({ vaults } satisfies ListVaultsResponse);
  }),

  deviceRoute("POST", routes.vaults(), async (ctx) => {
    const record = await readJson(ctx.request, CreateVaultRequest);
    if (!(await ctx.services.account.createVault(record, ctx.deviceId))) {
      throw new HttpError(
        409,
        "vault_exists",
        `vault ${record.vaultId} already exists`,
      );
    }
    return json(record satisfies CreateVaultResponse, 201);
  }),
];
