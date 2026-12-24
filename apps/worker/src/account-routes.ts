// Account routes of the v1 API (§5.1): enrolment, pairing codes, the keyring,
// device wraps and the vault registry. Each validates its input against the
// protocol schemas and calls `AccountApi`.

import {
  API_PREFIX,
  CreateVaultRequest,
  DeviceId,
  EnrollRequest,
  PutDeviceRequest,
  PutKeyringRequest,
  routes,
  type CreatePairingCodeResponse,
  type CreateVaultResponse,
  type EnrollResponse,
  type GetDeviceResponse,
  type GetKeyringResponse,
  type KeyringConflictResponse,
  type ListVaultsResponse,
  type PutKeyringResponse,
} from "@r2os/protocol";
import { HttpError, json, noContent, readJson } from "./http.ts";
import { deviceRoute, publicRoute, type Route } from "./router.ts";
import { secretsEqual } from "./secrets.ts";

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
      enrolled = await services.account.enrollWithPairingCode(body.pairingCode);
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

  deviceRoute("PUT", routes.keyring(), async ({ request, services }) => {
    const body = await readJson(request, PutKeyringRequest);
    const { ok, version } = await services.account.putKeyring(body);
    if (!ok) return json({ version } satisfies KeyringConflictResponse, 409);
    return json({ version } satisfies PutKeyringResponse);
  }),

  deviceRoute("GET", `${API_PREFIX}/devices/:id`, async (ctx) => {
    const id = deviceIdParam(ctx.params);
    const wrap = await ctx.services.account.getDeviceWrap(id);
    if (!wrap) throw deviceNotFound(id);
    return json(wrap satisfies GetDeviceResponse);
  }),

  deviceRoute("PUT", `${API_PREFIX}/devices/:id`, async (ctx) => {
    const id = deviceIdParam(ctx.params);
    const wrap = await readJson(ctx.request, PutDeviceRequest);
    if (wrap.deviceId !== id) {
      throw new HttpError(
        400,
        "invalid_request",
        "deviceId in the body does not match the path",
      );
    }
    if (!(await ctx.services.account.putDeviceWrap(wrap))) {
      throw deviceNotFound(id);
    }
    return noContent();
  }),

  deviceRoute("DELETE", `${API_PREFIX}/devices/:id`, async (ctx) => {
    const id = deviceIdParam(ctx.params);
    if (!(await ctx.services.account.deleteDevice(id))) {
      throw deviceNotFound(id);
    }
    return noContent();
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
