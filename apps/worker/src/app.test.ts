import { beforeEach, describe, expect, test } from "bun:test";
import {
  ADMIN_SECRET_HEADER,
  MANAGEMENT_PROOF_HEADER,
  MANAGEMENT_PROOF_MAX_SKEW_MS,
  CreatePairingCodeResponse,
  EnrollResponse,
  ErrorResponse,
  GetDeviceResponse,
  GetKeyringResponse,
  KeyringConflictResponse,
  ListDevicesResponse,
  ListVaultsResponse,
  PutKeyringResponse,
  RotateKeyringResponse,
  routes,
} from "@privatesync/protocol";
import { PAIRING_CODE_TTL_MS } from "./account.ts";
import { handleRequest } from "./app.ts";
import {
  deviceWrap,
  enrolmentKey,
  keyring,
  vaultRecord,
} from "./fixtures.test-helpers.ts";
import { MAX_JSON_BODY_BYTES } from "./http.ts";
import {
  MANAGEMENT_KEY,
  managementProof,
  NEXT_MANAGEMENT_KEY,
  nonce,
} from "./management.test-helpers.ts";
import { testServices, type TestServices } from "./services.test-helpers.ts";
import { FakeClock } from "./sqlite.test-helpers.ts";

const ADMIN_SECRET = "correct horse battery staple";

let clock: FakeClock;
let services: TestServices;

beforeEach(() => {
  clock = new FakeClock();
  services = testServices(clock, ADMIN_SECRET);
});

interface CallOptions {
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /**
   * Adds a management proof for the request, under {@link MANAGEMENT_KEY}
   * unless another key is given. A string is sent as the header as it is.
   */
  proof?: true | { key?: string; nonce?: string; timestamp?: number } | string;
}

function call(method: string, path: string, options: CallOptions = {}) {
  const headers = new Headers(options.headers);
  if (options.token !== undefined) {
    headers.set("Authorization", `Bearer ${options.token}`);
  }
  let body: string | undefined;
  if (options.body !== undefined) {
    body =
      typeof options.body === "string"
        ? options.body
        : JSON.stringify(options.body);
    headers.set("Content-Type", "application/json");
  }
  if (options.proof !== undefined) {
    headers.set(
      MANAGEMENT_PROOF_HEADER,
      typeof options.proof === "string"
        ? options.proof
        : managementProof(method, path, body ?? "", {
            timestamp: clock.now(),
            ...(options.proof === true ? {} : options.proof),
          }),
    );
  }
  const request = new Request(`https://sync.example.test${path}`, {
    method,
    headers,
    body,
  });
  return handleRequest(request, services);
}

async function expectError(response: Response, status: number, code: string) {
  expect(response.status).toBe(status);
  const body = ErrorResponse.parse(await response.json());
  expect(body.error.code).toBe(code);
}

async function enrollAdmin(): Promise<EnrollResponse> {
  const response = await call("POST", routes.enroll(), {
    body: { kind: "admin", adminSecret: ADMIN_SECRET },
  });
  expect(response.status).toBe(201);
  return EnrollResponse.parse(await response.json());
}

async function mintPairingCode(token: string): Promise<string> {
  const response = await call("POST", routes.pairingCodes(), { token });
  expect(response.status).toBe(201);
  return CreatePairingCodeResponse.parse(await response.json()).pairingCode;
}

/** Stores the first keyring, which sets {@link MANAGEMENT_KEY}. */
async function createKeyring(token: string) {
  const response = await call("PUT", routes.keyring(), {
    token,
    body: {
      expectedVersion: 0,
      keyring: keyring(),
      managementKey: MANAGEMENT_KEY,
    },
    proof: true,
  });
  expect(response.status).toBe(200);
}

function enrollWithCode(pairingCode: string) {
  return call("POST", routes.enroll(), {
    body: { kind: "pairing", pairingCode, ...enrolmentKey },
  });
}

describe("POST /v1/enroll", () => {
  test("the admin secret enrols a device", async () => {
    const { deviceToken } = await enrollAdmin();
    const response = await call("GET", routes.keyring(), {
      token: deviceToken,
    });
    expect(response.status).toBe(200);
  });

  test("a wrong admin secret is rejected", async () => {
    const response = await call("POST", routes.enroll(), {
      body: { kind: "admin", adminSecret: ADMIN_SECRET + "!" },
    });
    await expectError(response, 401, "invalid_admin_secret");
  });

  test("admin enrolment fails closed when ADMIN_SECRET is unset", async () => {
    services.adminSecret = undefined;
    const response = await call("POST", routes.enroll(), {
      body: { kind: "admin", adminSecret: "anything" },
    });
    await expectError(response, 500, "misconfigured");
  });

  test("bad bodies are rejected", async () => {
    await expectError(
      await call("POST", routes.enroll(), { body: "{not json" }),
      400,
      "invalid_json",
    );
    await expectError(
      await call("POST", routes.enroll(), { body: { kind: "magic" } }),
      400,
      "invalid_request",
    );
    await expectError(
      await call("POST", routes.enroll(), {
        body: { kind: "admin", adminSecret: "x".repeat(MAX_JSON_BODY_BYTES) },
      }),
      413,
      "body_too_large",
    );
  });

  test("a pairing code enrols one device, once", async () => {
    const first = await enrollAdmin();
    const code = await mintPairingCode(first.deviceToken);

    const response = await enrollWithCode(code);
    expect(response.status).toBe(201);
    const second = EnrollResponse.parse(await response.json());
    expect(second.deviceId).not.toBe(first.deviceId);
    expect(
      (await call("GET", routes.vaults(), { token: second.deviceToken }))
        .status,
    ).toBe(200);

    await expectError(await enrollWithCode(code), 401, "invalid_pairing_code");
  });

  test("an expired pairing code is rejected", async () => {
    const { deviceToken } = await enrollAdmin();
    const code = await mintPairingCode(deviceToken);
    clock.advance(PAIRING_CODE_TTL_MS);
    await expectError(await enrollWithCode(code), 401, "invalid_pairing_code");
  });

  test("an unknown pairing code is rejected", async () => {
    await expectError(
      await enrollWithCode("ZZZZZ-ZZZZZ"),
      401,
      "invalid_pairing_code",
    );
  });
});

describe("device-token auth", () => {
  const deviceRoutes: [string, string][] = [
    ["POST", routes.pairingCodes()],
    ["GET", routes.keyring()],
    ["PUT", routes.keyring()],
    ["GET", routes.device("device-ABCDEFGH")],
    ["PUT", routes.device("device-ABCDEFGH")],
    ["DELETE", routes.device("device-ABCDEFGH")],
    ["GET", routes.vaults()],
    ["POST", routes.vaults()],
  ];

  test.each(deviceRoutes)("%s %s needs a token", async (method, path) => {
    const response = await call(method, path);
    await expectError(response, 401, "unauthorized");
    expect(response.headers.get("WWW-Authenticate")).toBe("Bearer");
  });

  test.each(deviceRoutes)(
    "%s %s rejects an unknown token",
    async (method, path) => {
      await enrollAdmin();
      await expectError(
        await call(method, path, { token: "not-a-real-token" }),
        401,
        "invalid_token",
      );
    },
  );

  test("only the Bearer scheme is accepted", async () => {
    const { deviceToken } = await enrollAdmin();
    const response = await call("GET", routes.keyring(), {
      headers: { Authorization: `Basic ${deviceToken}` },
    });
    await expectError(response, 401, "unauthorized");
    const lower = await call("GET", routes.keyring(), {
      headers: { Authorization: `bearer ${deviceToken}` },
    });
    expect(lower.status).toBe(200);
  });

  test("the auth check runs before the body is read", async () => {
    await expectError(
      await call("PUT", routes.keyring(), { body: "{not json" }),
      401,
      "unauthorized",
    );
  });
});

describe("keyring", () => {
  test("GET and conditional PUT", async () => {
    const { deviceToken: token } = await enrollAdmin();
    let response = await call("GET", routes.keyring(), { token });
    expect(GetKeyringResponse.parse(await response.json())).toEqual({
      version: 0,
      keyring: null,
      managementKeySet: false,
    });

    response = await call("PUT", routes.keyring(), {
      token,
      body: {
        expectedVersion: 0,
        keyring: keyring(),
        managementKey: MANAGEMENT_KEY,
      },
      proof: true,
    });
    expect(response.status).toBe(200);
    expect(PutKeyringResponse.parse(await response.json())).toEqual({
      version: 1,
    });

    response = await call("GET", routes.keyring(), { token });
    expect(GetKeyringResponse.parse(await response.json())).toEqual({
      version: 1,
      keyring: keyring(),
      managementKeySet: true,
    });
  });

  test("a stale version gets 409 with the stored version", async () => {
    const { deviceToken: token } = await enrollAdmin();
    await createKeyring(token);
    const response = await call("PUT", routes.keyring(), {
      token,
      body: { expectedVersion: 0, keyring: keyring("AA") },
      proof: true,
    });
    expect(response.status).toBe(409);
    expect(KeyringConflictResponse.parse(await response.json())).toEqual({
      version: 1,
    });
    const stored = await call("GET", routes.keyring(), { token });
    expect(GetKeyringResponse.parse(await stored.json()).keyring).toEqual(
      keyring(),
    );
  });

  test("an invalid keyring is rejected", async () => {
    const { deviceToken: token } = await enrollAdmin();
    await expectError(
      await call("PUT", routes.keyring(), {
        token,
        body: { expectedVersion: 0, keyring: { v: 1 } },
        proof: true,
      }),
      400,
      "invalid_request",
    );
  });

  test("a keyring without its device registry is refused", async () => {
    const { deviceToken: token } = await enrollAdmin();
    await createKeyring(token);
    const put = (expectedVersion: number, k: unknown) =>
      call("PUT", routes.keyring(), {
        token,
        body: { expectedVersion, keyring: k },
        proof: true,
      });
    expect((await put(1, { ...keyring(), deviceRegistry: "Rg" })).status).toBe(
      200,
    );
    await expectError(await put(2, keyring()), 400, "registry_required");
  });
});

describe("devices", () => {
  test("PUT then GET a wrap", async () => {
    const { deviceId, deviceToken: token } = await enrollAdmin();
    await createKeyring(token);
    await expectError(
      await call("GET", routes.device(deviceId), { token }),
      404,
      "not_found",
    );
    const put = await call("PUT", routes.device(deviceId), {
      token,
      body: deviceWrap(deviceId),
      proof: true,
    });
    expect(put.status).toBe(204);
    const get = await call("GET", routes.device(deviceId), { token });
    expect(get.status).toBe(200);
    expect(GetDeviceResponse.parse(await get.json())).toEqual(
      deviceWrap(deviceId),
    );
  });

  test("one device can store another's wrap, with a management proof", async () => {
    const first = await enrollAdmin();
    await createKeyring(first.deviceToken);
    const second = EnrollResponse.parse(
      await (
        await enrollWithCode(await mintPairingCode(first.deviceToken))
      ).json(),
    );
    const put = await call("PUT", routes.device(second.deviceId), {
      token: first.deviceToken,
      body: deviceWrap(second.deviceId),
      proof: true,
    });
    expect(put.status).toBe(204);
  });

  test("PUT rejects a body for another device, and unknown devices", async () => {
    const { deviceId, deviceToken: token } = await enrollAdmin();
    await createKeyring(token);
    await expectError(
      await call("PUT", routes.device(deviceId), {
        token,
        body: deviceWrap("device-OTHER123"),
        proof: true,
      }),
      400,
      "invalid_request",
    );
    await expectError(
      await call("PUT", routes.device("device-OTHER123"), {
        token,
        body: deviceWrap("device-OTHER123"),
        proof: true,
      }),
      404,
      "not_found",
    );
  });

  test("an invalid device ID in the path is rejected", async () => {
    const { deviceToken: token } = await enrollAdmin();
    await expectError(
      await call("GET", "/v1/devices/short", { token }),
      400,
      "invalid_request",
    );
  });

  test("DELETE revokes the device's token", async () => {
    const first = await enrollAdmin();
    const second = await enrollAdmin();
    await createKeyring(first.deviceToken);
    await call("PUT", routes.device(second.deviceId), {
      token: second.deviceToken,
      body: deviceWrap(second.deviceId),
      proof: true,
    });

    const response = await call("DELETE", routes.device(second.deviceId), {
      token: first.deviceToken,
      proof: true,
    });
    expect(response.status).toBe(204);

    await expectError(
      await call("GET", routes.keyring(), { token: second.deviceToken }),
      401,
      "invalid_token",
    );
    await expectError(
      await call("GET", routes.device(second.deviceId), {
        token: first.deviceToken,
      }),
      404,
      "not_found",
    );
    await expectError(
      await call("DELETE", routes.device(second.deviceId), {
        token: first.deviceToken,
        proof: true,
      }),
      404,
      "not_found",
    );
    expect(
      (await call("GET", routes.keyring(), { token: first.deviceToken }))
        .status,
    ).toBe(200);
  });

  test("a device can revoke itself", async () => {
    const { deviceId, deviceToken: token } = await enrollAdmin();
    await createKeyring(token);
    expect(
      (await call("DELETE", routes.device(deviceId), { token, proof: true }))
        .status,
    ).toBe(204);
    await expectError(
      await call("GET", routes.keyring(), { token }),
      401,
      "invalid_token",
    );
  });

  test("a revoked device's pairing codes stop working", async () => {
    const first = await enrollAdmin();
    await createKeyring(first.deviceToken);
    const code = await mintPairingCode(first.deviceToken);
    await call("DELETE", routes.device(first.deviceId), {
      token: first.deviceToken,
      proof: true,
    });
    await expectError(await enrollWithCode(code), 401, "invalid_pairing_code");
  });
});

describe("GET /v1/devices", () => {
  test("lists every device, with the key a paired device enrolled with", async () => {
    const first = await enrollAdmin();
    const response = await enrollWithCode(
      await mintPairingCode(first.deviceToken),
    );
    const second = EnrollResponse.parse(await response.json());
    const list = await call("GET", routes.devices(), {
      token: first.deviceToken,
    });
    expect(list.status).toBe(200);
    const { devices } = ListDevicesResponse.parse(await list.json());
    expect(devices).toMatchObject([
      { deviceId: first.deviceId, enrolledVia: "admin", pairedBy: null },
      {
        deviceId: second.deviceId,
        enrolledVia: "pairing",
        pairedBy: first.deviceId,
        ...enrolmentKey,
        hasWrap: false,
      },
    ]);
  });

  test("needs a token", async () => {
    await expectError(await call("GET", routes.devices()), 401, "unauthorized");
  });

  test("a pairing enrolment without a key is rejected", async () => {
    const first = await enrollAdmin();
    const pairingCode = await mintPairingCode(first.deviceToken);
    await expectError(
      await call("POST", routes.enroll(), {
        body: { kind: "pairing", pairingCode },
      }),
      400,
      "invalid_request",
    );
  });
});

describe("POST /v1/keyring/rotate", () => {
  test("applies, then 409s with the reason when anything is stale", async () => {
    const { deviceId, deviceToken: token } = await enrollAdmin();
    await createKeyring(token);
    await call("PUT", routes.device(deviceId), {
      token,
      body: deviceWrap(deviceId),
      proof: true,
    });
    await call("POST", routes.vaults(), {
      token,
      body: vaultRecord("vault_0123456789"),
    });
    const request = {
      expectedVersion: 1,
      keyring: keyring("Ag"),
      managementKey: NEXT_MANAGEMENT_KEY,
      devices: [{ ...deviceWrap(deviceId), wrappedMK: "Aw" }],
      vaults: [{ vaultId: "vault_0123456789", wrappedVK: "BA" }],
    };

    await expectError(
      await call("POST", routes.rotateKeyring(), {
        token,
        body: { ...request, expectedVersion: 0 },
        proof: true,
      }),
      409,
      "version_mismatch",
    );
    await expectError(
      await call("POST", routes.rotateKeyring(), {
        token,
        body: { ...request, devices: [] },
        proof: true,
      }),
      409,
      "devices_mismatch",
    );
    await expectError(
      await call("POST", routes.rotateKeyring(), {
        token,
        body: { ...request, vaults: [] },
        proof: true,
      }),
      409,
      "vaults_mismatch",
    );

    const ok = await call("POST", routes.rotateKeyring(), {
      token,
      body: request,
      proof: true,
    });
    expect(ok.status).toBe(200);
    expect(RotateKeyringResponse.parse(await ok.json())).toEqual({
      version: 2,
    });
    const vaults = ListVaultsResponse.parse(
      await (await call("GET", routes.vaults(), { token })).json(),
    );
    expect(vaults.vaults[0]!.wrappedVK).toBe("BA");
    expect(
      GetDeviceResponse.parse(
        await (await call("GET", routes.device(deviceId), { token })).json(),
      ).wrappedMK,
    ).toBe("Aw");
  });

  test("rejects a malformed request", async () => {
    const { deviceToken: token } = await enrollAdmin();
    await createKeyring(token);
    await expectError(
      await call("POST", routes.rotateKeyring(), {
        token,
        body: { expectedVersion: 1, keyring: keyring() },
        proof: true,
      }),
      400,
      "invalid_request",
    );
  });

  test("a rotation replaces the management key", async () => {
    const { deviceId, deviceToken: token } = await enrollAdmin();
    await createKeyring(token);
    const rotated = await call("POST", routes.rotateKeyring(), {
      token,
      body: {
        expectedVersion: 1,
        keyring: keyring("Ag"),
        managementKey: NEXT_MANAGEMENT_KEY,
        devices: [],
        vaults: [],
      },
      proof: true,
    });
    expect(rotated.status).toBe(200);
    const put = (key: string) =>
      call("PUT", routes.device(deviceId), {
        token,
        body: deviceWrap(deviceId),
        proof: { key },
      });
    await expectError(
      await put(MANAGEMENT_KEY),
      403,
      "invalid_management_proof",
    );
    expect((await put(NEXT_MANAGEMENT_KEY)).status).toBe(204);
  });
});

describe("management proofs", () => {
  let first: EnrollResponse;
  let second: EnrollResponse;
  beforeEach(async () => {
    first = await enrollAdmin();
    second = EnrollResponse.parse(
      await (
        await enrollWithCode(await mintPairingCode(first.deviceToken))
      ).json(),
    );
    await createKeyring(first.deviceToken);
  });

  /** Each sensitive route, with a body that would succeed. */
  const sensitive = (): [string, string, () => unknown][] => [
    [
      "PUT",
      routes.keyring(),
      () => ({ expectedVersion: 1, keyring: keyring("Ag") }),
    ],
    [
      "POST",
      routes.rotateKeyring(),
      () => ({
        expectedVersion: 1,
        keyring: keyring("Ag"),
        managementKey: NEXT_MANAGEMENT_KEY,
        devices: [],
        vaults: [],
      }),
    ],
    ["PUT", routes.device(second.deviceId), () => deviceWrap(second.deviceId)],
    ["DELETE", routes.device(second.deviceId), () => undefined],
  ];
  const names = ["PUT keyring", "POST rotate", "PUT device", "DELETE device"];

  test.each(names)("%s refuses a bare device token", async (name) => {
    const [method, path, body] = sensitive()[names.indexOf(name)]!;
    await expectError(
      await call(method, path, { token: first.deviceToken, body: body() }),
      403,
      "management_proof_required",
    );
    // Nothing changed.
    expect((await services.account.getKeyring()).version).toBe(1);
    expect(await services.account.getDeviceWrap(second.deviceId)).toBeNull();
    expect(await services.account.authenticate(second.deviceToken)).toBe(
      second.deviceId,
    );
  });

  test.each(names)("%s refuses a replayed proof", async (name) => {
    const [method, path, body] = sensitive()[names.indexOf(name)]!;
    const fixed = { nonce: nonce() };
    const first_ = await call(method, path, {
      token: first.deviceToken,
      body: body(),
      proof: fixed,
    });
    expect(first_.status).toBeLessThan(300);
    await expectError(
      await call(method, path, {
        token: first.deviceToken,
        body: body(),
        proof: fixed,
      }),
      403,
      // The rotation replaced the key, so its replay no longer verifies.
      name === "POST rotate"
        ? "invalid_management_proof"
        : "management_proof_replayed",
    );
  });

  test.each(names)(
    "%s refuses a forged, stale or mismatched proof and accepts a valid one",
    async (name) => {
      const [method, path, body] = sensitive()[names.indexOf(name)]!;
      const token = first.deviceToken;
      for (const [proof, code] of [
        [{ key: NEXT_MANAGEMENT_KEY }, "invalid_management_proof"],
        ["1.not-a-proof", "invalid_management_proof"],
        [
          { timestamp: clock.now() - MANAGEMENT_PROOF_MAX_SKEW_MS - 1 },
          "management_proof_expired",
        ],
      ] as const) {
        await expectError(
          await call(method, path, { token, body: body(), proof }),
          403,
          code,
        );
      }
      // A proof made for another request does not carry over.
      const other = managementProof("GET", path, "", {
        timestamp: clock.now(),
      });
      await expectError(
        await call(method, path, { token, body: body(), proof: other }),
        403,
        "invalid_management_proof",
      );
      const ok = await call(method, path, { token, body: body(), proof: true });
      expect(ok.status).toBeLessThan(300);
    },
  );

  test("an account with no management key says so", async () => {
    const fresh = testServices(clock, ADMIN_SECRET);
    services = fresh;
    const { deviceId, deviceToken: token } = await enrollAdmin();
    await expectError(
      await call("PUT", routes.device(deviceId), {
        token,
        body: deviceWrap(deviceId),
        proof: true,
      }),
      403,
      "management_not_set_up",
    );
  });

  test("the proof header is allowed by CORS", async () => {
    const response = await call("OPTIONS", routes.keyring(), {
      headers: {
        Origin: "app://obsidian.md",
        "Access-Control-Request-Method": "PUT",
      },
    });
    expect(response.headers.get("Access-Control-Allow-Headers")).toContain(
      MANAGEMENT_PROOF_HEADER,
    );
  });
});

describe("vaults", () => {
  test("POST then GET", async () => {
    const { deviceToken: token } = await enrollAdmin();
    let response = await call("GET", routes.vaults(), { token });
    expect(ListVaultsResponse.parse(await response.json())).toEqual({
      vaults: [],
    });

    const record = vaultRecord("vault_0123456789");
    response = await call("POST", routes.vaults(), {
      token,
      body: { ...record, extra: "dropped" },
    });
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual(record);

    response = await call("GET", routes.vaults(), { token });
    expect(ListVaultsResponse.parse(await response.json())).toEqual({
      vaults: [record],
    });
  });

  test("a taken vault ID gets 409", async () => {
    const { deviceToken: token } = await enrollAdmin();
    const record = vaultRecord("vault_0123456789");
    await call("POST", routes.vaults(), { token, body: record });
    await expectError(
      await call("POST", routes.vaults(), { token, body: record }),
      409,
      "vault_exists",
    );
  });

  test("an invalid record is rejected", async () => {
    const { deviceToken: token } = await enrollAdmin();
    await expectError(
      await call("POST", routes.vaults(), {
        token,
        body: { ...vaultRecord("vault_0123456789"), vaultId: "../x" },
      }),
      400,
      "invalid_request",
    );
  });
});

describe("routing", () => {
  test("unknown paths get 404", async () => {
    await expectError(await call("GET", "/"), 404, "not_found");
    await expectError(await call("GET", "/v1/nope"), 404, "not_found");
    await expectError(await call("GET", "/v1/devices/"), 404, "not_found");
  });

  test("known paths with the wrong method get 405 and Allow", async () => {
    const response = await call("DELETE", routes.keyring());
    await expectError(response, 405, "method_not_allowed");
    expect(response.headers.get("Allow")).toBe("GET, PUT");
  });

  test("unexpected errors become a 500 without details", async () => {
    services.account.getKeyring = () => Promise.reject(new Error("secret"));
    const { deviceToken: token } = await enrollAdmin();
    const original = console.error;
    console.error = () => {};
    try {
      const response = await call("GET", routes.keyring(), { token });
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain("secret");
    } finally {
      console.error = original;
    }
  });
});

describe("CORS", () => {
  const origins = [
    "app://obsidian.md",
    "capacitor://localhost",
    "http://localhost",
  ];

  test.each(origins)("preflight from %s is allowed", async (origin) => {
    const response = await call("OPTIONS", routes.keyring(), {
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": "PUT",
        "Access-Control-Request-Headers": "authorization, content-type",
      },
    });
    expect(response.status).toBe(204);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe(origin);
    expect(response.headers.get("Access-Control-Allow-Methods")).toContain(
      "PUT",
    );
    const allowHeaders = response.headers.get("Access-Control-Allow-Headers");
    expect(allowHeaders).toContain("Authorization");
    expect(allowHeaders).toContain("Content-Type");
    expect(allowHeaders).toContain(ADMIN_SECRET_HEADER);
  });

  test("preflight from another origin is refused", async () => {
    const response = await call("OPTIONS", routes.keyring(), {
      headers: {
        Origin: "https://evil.example",
        "Access-Control-Request-Method": "PUT",
      },
    });
    expect(response.status).toBe(403);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  test("responses carry the allowed origin, errors included", async () => {
    const ok = await call("POST", routes.enroll(), {
      body: { kind: "admin", adminSecret: ADMIN_SECRET },
      headers: { Origin: "app://obsidian.md" },
    });
    expect(ok.status).toBe(201);
    expect(ok.headers.get("Access-Control-Allow-Origin")).toBe(
      "app://obsidian.md",
    );
    expect(ok.headers.get("Vary")).toContain("Origin");

    const denied = await call("GET", routes.keyring(), {
      headers: { Origin: "capacitor://localhost" },
    });
    expect(denied.status).toBe(401);
    expect(denied.headers.get("Access-Control-Allow-Origin")).toBe(
      "capacitor://localhost",
    );
  });

  test("other origins get no CORS headers", async () => {
    const response = await call("GET", routes.keyring(), {
      headers: { Origin: "https://evil.example" },
    });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });
});
