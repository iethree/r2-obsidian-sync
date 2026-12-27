import { beforeEach, describe, expect, test } from "bun:test";
import { DecryptionError, newKdfParams } from "@privatesync/crypto";
import {
  AccountClient,
  AccountExistsError,
  checkNewPassphrase,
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
import {
  FAKE_ADMIN_SECRET,
  FAKE_SERVER_URL,
  FakeAccountServer,
} from "./testing/fake-account-server.ts";

const SERVER = FAKE_SERVER_URL;
const ADMIN = FAKE_ADMIN_SECRET;
const cheap = () => newKdfParams({ m: 64, t: 1, p: 1 });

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
      anon.enroll({
        kind: "pairing",
        pairingCode: "XXXX",
        xwingPublicKey: "AQID",
        keyProof: "BAUG",
      }),
    ).rejects.toMatchObject({
      code: "invalid_pairing_code",
    });
  });

  test("with a pairing code", async () => {
    const code = server.mintPairingCode("device-000099");
    const anon = new AccountClient(SERVER, server.transport);
    const res = await anon.enroll({
      kind: "pairing",
      pairingCode: code,
      xwingPublicKey: "AQID",
      keyProof: "BAUG",
    });
    expect(server.tokens.has(res.deviceToken)).toBe(true);
    expect(server.devices.get(res.deviceId)).toMatchObject({
      pairedBy: "device-000099",
    });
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

  test("the Argon2id cost travels with the keyring, so it can be retuned", async () => {
    // A cost other than the default: unlocking must read it from the
    // keyring, not assume DEFAULT_KDF_COST (plan §3.2).
    const a = await enrolledClient();
    const created = await createAccount(
      a,
      "pw",
      newKdfParams({ m: 128, t: 2, p: 1 }),
    );
    expect(server.keyring.keyring!.kdf).toMatchObject({
      alg: "argon2id",
      m: 128,
      t: 2,
      p: 1,
    });
    const b = await enrolledClient();
    expect(await unlockAccount(b, "pw")).toEqual(created.mk);
    // The parameters are bound into the wrap: editing them breaks it.
    server.keyring.keyring!.kdf.t = 1;
    await expect(unlockAccount(b, "pw")).rejects.toBeInstanceOf(
      WrongPassphraseError,
    );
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
    const stored = server.keyring;
    await expect(
      createAccount(a, "second passphrase", cheap()),
    ).rejects.toBeInstanceOf(AccountExistsError);
    expect(server.keyring).toEqual(stored);
    // Two devices racing: the loser's write is signed with a key the server
    // does not hold, and is refused the same way.
    server.keyring = { version: 0, keyring: null };
    await expect(
      createAccount(
        new AccountClient(
          FAKE_SERVER_URL,
          async (req) => {
            if (req.method === "GET") {
              const res = await server.transport(req);
              server.keyring = stored;
              return res;
            }
            return server.transport(req);
          },
          [...server.tokens.keys()][0]!,
        ),
        "second passphrase",
        cheap(),
      ),
    ).rejects.toBeInstanceOf(AccountExistsError);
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

describe("new passphrase", () => {
  test("must be long enough and confirmed", () => {
    expect(() => checkNewPassphrase("short", "short")).toThrow("at least 12");
    expect(() =>
      checkNewPassphrase("long enough words", "long enough wordz"),
    ).toThrow("do not match");
    expect(() =>
      checkNewPassphrase("long enough words", "long enough words"),
    ).not.toThrow();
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
