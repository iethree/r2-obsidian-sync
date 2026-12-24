import { beforeEach, describe, expect, test } from "bun:test";
import { DecryptionError, newKdfParams } from "@r2os/crypto";
import {
  EnrollRequest,
  Keyring,
  PutKeyringRequest,
  routes,
  VaultRecord,
} from "@r2os/protocol";
import {
  AccountClient,
  AccountExistsError,
  createAccount,
  createRemoteVault,
  hasAccount,
  headSocketUrl,
  listRemoteVaults,
  NoAccountError,
  normalizeServerUrl,
  openVaultKey,
  unlockAccount,
  WrongPassphraseError,
} from "./account.ts";
import { ApiError } from "./sync/api.ts";
import type { HttpRequest, HttpResponse } from "./sync/http-api.ts";

const SERVER = "https://sync.example.test";
const ADMIN = "admin-secret";
const cheap = () => newKdfParams({ m: 64, t: 1, p: 1 });

/** The account routes of the Worker, in memory, as an HttpTransport. */
class FakeAccountServer {
  tokens = new Set<string>();
  pairingCodes = new Set<string>();
  keyring: { version: number; keyring: Keyring | null } = {
    version: 0,
    keyring: null,
  };
  vaults: VaultRecord[] = [];
  requests: HttpRequest[] = [];
  private n = 0;

  transport = async (req: HttpRequest): Promise<HttpResponse> => {
    this.requests.push(req);
    expect(req.url.startsWith(SERVER)).toBe(true);
    const path = req.url.slice(SERVER.length);
    const body =
      typeof req.body === "string" ? JSON.parse(req.body) : undefined;
    const reply = (status: number, value: unknown) => ({
      status,
      body: new TextEncoder().encode(JSON.stringify(value)),
    });
    const error = (status: number, code: string) =>
      reply(status, { error: { code, message: code } });
    if (req.method === "POST" && path === routes.enroll()) {
      const r = EnrollRequest.parse(body);
      const ok =
        r.kind === "admin"
          ? r.adminSecret === ADMIN
          : this.pairingCodes.delete(r.pairingCode);
      if (!ok)
        return error(
          401,
          r.kind === "admin" ? "invalid_admin_secret" : "invalid_pairing_code",
        );
      const deviceToken = `token-${++this.n}`;
      this.tokens.add(deviceToken);
      return reply(201, {
        deviceId: `device-${String(this.n).padStart(6, "0")}`,
        deviceToken,
      });
    }
    const token = req.headers.Authorization?.replace(/^Bearer /, "");
    if (!token || !this.tokens.has(token)) return error(401, "unauthorized");
    if (path === routes.keyring() && req.method === "GET")
      return reply(200, this.keyring);
    if (path === routes.keyring() && req.method === "PUT") {
      const r = PutKeyringRequest.parse(body);
      if (r.expectedVersion !== this.keyring.version) {
        return reply(409, { version: this.keyring.version });
      }
      this.keyring = { version: this.keyring.version + 1, keyring: r.keyring };
      return reply(200, { version: this.keyring.version });
    }
    if (path === routes.vaults() && req.method === "GET")
      return reply(200, { vaults: this.vaults });
    if (path === routes.vaults() && req.method === "POST") {
      const r = VaultRecord.parse(body);
      if (this.vaults.some((v) => v.vaultId === r.vaultId))
        return error(409, "vault_exists");
      this.vaults.push(r);
      return reply(201, r);
    }
    return error(404, "not_found");
  };
}

let server: FakeAccountServer;

beforeEach(() => {
  server = new FakeAccountServer();
});

async function enrolledClient(): Promise<AccountClient> {
  const anon = new AccountClient(SERVER, server.transport);
  const { deviceToken } = await anon.enroll({
    kind: "admin",
    adminSecret: ADMIN,
  });
  return new AccountClient(SERVER, server.transport, deviceToken);
}

describe("enrolment", () => {
  test("with the admin secret, sending no token", async () => {
    const anon = new AccountClient(SERVER, server.transport);
    const res = await anon.enroll({ kind: "admin", adminSecret: ADMIN });
    expect(res.deviceToken).toBe("token-1");
    expect(server.requests[0]!.headers.Authorization).toBeUndefined();
  });

  test("a wrong secret or pairing code is an ApiError with its code", async () => {
    const anon = new AccountClient(SERVER, server.transport);
    const wrong = anon.enroll({ kind: "admin", adminSecret: "nope" });
    await expect(wrong).rejects.toBeInstanceOf(ApiError);
    await expect(wrong).rejects.toMatchObject({
      status: 401,
      code: "invalid_admin_secret",
    });
    await expect(
      anon.enroll({ kind: "pairing", pairingCode: "XXXX" }),
    ).rejects.toMatchObject({
      code: "invalid_pairing_code",
    });
  });

  test("with a pairing code", async () => {
    server.pairingCodes.add("ABCD-EFGH");
    const anon = new AccountClient(SERVER, server.transport);
    const res = await anon.enroll({
      kind: "pairing",
      pairingCode: "ABCD-EFGH",
    });
    expect(server.tokens.has(res.deviceToken)).toBe(true);
  });

  test("authenticated calls need a token", async () => {
    const anon = new AccountClient(SERVER, server.transport);
    await expect(anon.getKeyring()).rejects.toThrow("not enrolled");
  });
});

describe("account", () => {
  test("create, then unlock on another device", async () => {
    const a = await enrolledClient();
    expect(await hasAccount(a)).toBe(false);
    const created = await createAccount(a, "correct horse battery", cheap());
    expect(created.recoveryKey).toMatch(/^([A-Z2-7]{4}-){13}[A-Z2-7]{4}$/);
    expect(server.keyring.version).toBe(1);
    expect(server.keyring.keyring!.recoveryWrappedMK).toBeDefined();

    const b = await enrolledClient();
    expect(await hasAccount(b)).toBe(true);
    expect(await unlockAccount(b, "correct horse battery")).toEqual(created.mk);
  });

  test("a wrong passphrase is WrongPassphraseError", async () => {
    const a = await enrolledClient();
    await createAccount(a, "correct horse battery", cheap());
    await expect(unlockAccount(a, "wrong")).rejects.toBeInstanceOf(
      WrongPassphraseError,
    );
  });

  test("creating over an existing account fails", async () => {
    const a = await enrolledClient();
    await createAccount(a, "first passphrase", cheap());
    await expect(
      createAccount(a, "second passphrase", cheap()),
    ).rejects.toBeInstanceOf(AccountExistsError);
    expect(server.keyring.version).toBe(1);
  });

  test("unlocking with no account is NoAccountError", async () => {
    const a = await enrolledClient();
    await expect(unlockAccount(a, "x")).rejects.toBeInstanceOf(NoAccountError);
  });
});

describe("vaults", () => {
  test("create a vault, then list it with its name on another device", async () => {
    const a = await enrolledClient();
    const { mk } = await createAccount(a, "correct horse battery", cheap());
    const created = await createRemoteVault(a, mk, "Work notes ✓");
    expect(created.vaultId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(server.vaults).toHaveLength(1);
    expect(JSON.stringify(server.vaults)).not.toContain("Work notes");

    const b = await enrolledClient();
    const mkB = await unlockAccount(b, "correct horse battery");
    const listed = await listRemoteVaults(b, mkB);
    expect(listed.map((v) => [v.vaultId, v.name])).toEqual([
      [created.vaultId, "Work notes ✓"],
    ]);
    expect(openVaultKey(mkB, listed[0]!.record)).toHaveLength(32);
  });

  test("leaves out vaults this MK cannot open", async () => {
    const a = await enrolledClient();
    const { mk } = await createAccount(a, "correct horse battery", cheap());
    await createRemoteVault(a, mk, "mine");
    await createRemoteVault(a, new Uint8Array(32).fill(7), "foreign");
    expect((await listRemoteVaults(a, mk)).map((v) => v.name)).toEqual([
      "mine",
    ]);
  });

  test("a vault name cannot be moved to another vault's record", async () => {
    const a = await enrolledClient();
    const { mk } = await createAccount(a, "correct horse battery", cheap());
    const one = await createRemoteVault(a, mk, "one");
    const two = await createRemoteVault(a, mk, "two");
    server.vaults[1] = { ...server.vaults[1]!, encName: one.record.encName };
    expect((await listRemoteVaults(a, mk)).map((v) => v.vaultId)).toEqual([
      one.vaultId,
    ]);
    expect(() =>
      openVaultKey(mk, {
        vaultId: two.vaultId,
        wrappedVK: one.record.wrappedVK,
      }),
    ).toThrow(DecryptionError);
  });
});

describe("URLs", () => {
  test("normalizeServerUrl", () => {
    expect(normalizeServerUrl("  https://x.workers.dev/// ")).toBe(
      "https://x.workers.dev",
    );
    expect(normalizeServerUrl("http://localhost:8787")).toBe(
      "http://localhost:8787",
    );
    expect(() => normalizeServerUrl("http://x.workers.dev")).toThrow(
      "https://",
    );
    expect(() => normalizeServerUrl("x.workers.dev")).toThrow();
  });

  test("headSocketUrl", () => {
    expect(headSocketUrl("https://x.dev", "vault_0123456789")).toBe(
      "wss://x.dev/v1/vaults/vault_0123456789/ws",
    );
    expect(headSocketUrl("http://localhost:8787", "vault_0123456789")).toBe(
      "ws://localhost:8787/v1/vaults/vault_0123456789/ws",
    );
  });
});
