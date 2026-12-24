import { beforeEach, describe, expect, test } from "bun:test";
import {
  formatRecoveryKey,
  generateRecoveryKey,
  newKdfParams,
  parseRecoveryKey,
  unwrapMasterKeyWithPassphrase,
  unwrapMasterKeyWithRecoveryKey,
} from "@privatesync/crypto";
import {
  AccountClient,
  createAccount,
  NoAccountError,
  unlockAccount,
  WrongPassphraseError,
} from "./account.ts";
import { prepareRotation, WrongRecoveryKeyError } from "./devices.ts";
import { decodeKeyring, encodeKeyring } from "./keyring.ts";
import {
  MasterKeyChangedError,
  resetPassphrase,
  unlockWithRecoveryKey,
} from "./recovery.ts";
import {
  FAKE_ADMIN_SECRET,
  FAKE_SERVER_URL,
  FakeAccountServer,
} from "./testing/fake-account-server.ts";

const OLD = "correct horse battery";
const NEW = "a brand new passphrase";
const cheap = () => newKdfParams({ m: 64, t: 1, p: 1 });

let server: FakeAccountServer;
let client: AccountClient;
let token: string;

beforeEach(async () => {
  server = new FakeAccountServer();
  ({ deviceToken: token } = await new AccountClient(
    FAKE_SERVER_URL,
    server.transport,
  ).enroll({ kind: "admin", adminSecret: FAKE_ADMIN_SECRET }));
  client = new AccountClient(FAKE_SERVER_URL, server.transport, token);
});

/** Changes one character of a formatted key, keeping it well formed. */
function typo(key: string): string {
  return key.replace(/^./, (c) => (c === "A" ? "B" : "A"));
}

describe("unlock with the recovery key", () => {
  test("opens MK from recoveryWrappedMK, however the key is typed", async () => {
    const { mk, recoveryKey } = await createAccount(client, OLD, cheap());
    for (const typed of [
      recoveryKey,
      recoveryKey.toLowerCase(),
      recoveryKey.replace(/-/g, " "),
      `  ${recoveryKey.replace(/-/g, "")}\n`,
    ]) {
      const unlocked = await unlockWithRecoveryKey(client, typed);
      expect(mk).toEqual(unlocked.mk);
      expect(unlocked.version).toBe(1);
      expect(unlocked.keyring).toEqual(server.keyring.keyring!);
    }
  });

  test("a typo fails the checksum before any request", async () => {
    const { recoveryKey } = await createAccount(client, OLD, cheap());
    const before = server.requests.length;
    const err = await unlockWithRecoveryKey(client, typo(recoveryKey)).catch(
      (e) => e,
    );
    expect(err).toBeInstanceOf(WrongRecoveryKeyError);
    expect(err.message).toContain("typo");
    expect(server.requests.length).toBe(before);
  });

  test("text that is not a recovery key says so", async () => {
    await createAccount(client, OLD, cheap());
    for (const typed of ["", "hello", "XXXX-XXXX", "0000-1111-8888"]) {
      const err = await unlockWithRecoveryKey(client, typed).catch((e) => e);
      expect(err).toBeInstanceOf(WrongRecoveryKeyError);
      expect(err.message).toContain("not a recovery key");
    }
  });

  test("another account's key fails to unwrap", async () => {
    await createAccount(client, OLD, cheap());
    const other = formatRecoveryKey(generateRecoveryKey());
    const err = await unlockWithRecoveryKey(client, other).catch((e) => e);
    expect(err).toBeInstanceOf(WrongRecoveryKeyError);
    expect(err.message).toContain("not this account's recovery key");
  });

  test("an account without a recovery wrap, or without a keyring", async () => {
    const key = formatRecoveryKey(generateRecoveryKey());
    await expect(unlockWithRecoveryKey(client, key)).rejects.toBeInstanceOf(
      NoAccountError,
    );
    const { mk } = await createAccount(client, OLD, cheap());
    const { passphrase } = decodeKeyring(server.keyring.keyring);
    server.keyring.keyring = encodeKeyring(passphrase);
    const err = await unlockWithRecoveryKey(client, key).catch((e) => e);
    expect(err).toBeInstanceOf(WrongRecoveryKeyError);
    expect(err.message).toContain("no recovery key");
    mk.fill(0);
  });

  test("a recovery key replaced by a rotation stops working", async () => {
    const { recoveryKey } = await createAccount(client, OLD, cheap());
    await (await prepareRotation(client, OLD, { kind: "new" })).commit();
    await expect(
      unlockWithRecoveryKey(client, recoveryKey),
    ).rejects.toBeInstanceOf(WrongRecoveryKeyError);
  });
});

describe("passphrase reset after a recovery unlock", () => {
  test("re-wraps MK under the new passphrase and keeps the recovery wrap", async () => {
    const { mk, recoveryKey } = await createAccount(client, OLD, cheap());
    const before = server.keyring.keyring!;
    const unlocked = await unlockWithRecoveryKey(client, recoveryKey);
    const version = await resetPassphrase(client, unlocked, NEW, cheap());
    expect(version).toBe(2);
    expect(server.keyring.version).toBe(2);

    const after = server.keyring.keyring!;
    expect(after.recoveryWrappedMK).toBe(before.recoveryWrappedMK!);
    expect(after.kdf.salt).not.toBe(before.kdf.salt);
    expect(await unlockAccount(client, NEW)).toEqual(mk);
    await expect(unlockAccount(client, OLD)).rejects.toBeInstanceOf(
      WrongPassphraseError,
    );
    // The same recovery key still works.
    expect(mk).toEqual((await unlockWithRecoveryKey(client, recoveryKey)).mk);
  });

  test("keeps the keyring's KDF cost, with a fresh salt", async () => {
    const kdf = newKdfParams({ m: 128, t: 2, p: 1 });
    const { recoveryKey } = await createAccount(client, OLD, kdf);
    const unlocked = await unlockWithRecoveryKey(client, recoveryKey);
    await resetPassphrase(client, unlocked, NEW);
    const { passphrase } = decodeKeyring(server.keyring.keyring);
    expect(passphrase.kdf).toMatchObject({ m: 128, t: 2, p: 1 });
    expect(passphrase.kdf.salt).not.toEqual(kdf.salt);
    expect(await unwrapMasterKeyWithPassphrase(passphrase, NEW)).toEqual(
      unlocked.mk,
    );
  });

  test("the PUT is conditional on the version that was read", async () => {
    const { recoveryKey } = await createAccount(client, OLD, cheap());
    const unlocked = await unlockWithRecoveryKey(client, recoveryKey);
    await resetPassphrase(client, unlocked, NEW, cheap());
    const put = server.requests.findLast((r) => r.method === "PUT");
    expect(JSON.parse(put!.body as string).expectedVersion).toBe(1);
  });

  test("a passphrase change elsewhere meanwhile: refetches and retries", async () => {
    const { mk, recoveryKey } = await createAccount(client, OLD, cheap());
    const unlocked = await unlockWithRecoveryKey(client, recoveryKey);
    // Another device resets the passphrase first (same MK, same recovery wrap).
    const elsewhere = await unlockWithRecoveryKey(client, recoveryKey);
    await resetPassphrase(client, elsewhere, "someone else's choice", cheap());
    expect(server.keyring.version).toBe(2);

    const version = await resetPassphrase(client, unlocked, NEW, cheap());
    expect(version).toBe(3);
    expect(await unlockAccount(client, NEW)).toEqual(mk);
    const puts = server.requests.filter((r) => r.method === "PUT");
    expect(
      puts.slice(-2).map((r) => JSON.parse(r.body as string).expectedVersion),
    ).toEqual([1, 2]);
  });

  test("a rotation elsewhere meanwhile stops it, leaving the keyring alone", async () => {
    const { recoveryKey } = await createAccount(client, OLD, cheap());
    const unlocked = await unlockWithRecoveryKey(client, recoveryKey);
    await (
      await prepareRotation(client, OLD, { kind: "keep", recoveryKey })
    ).commit();
    const rotated = server.keyring;
    await expect(
      resetPassphrase(client, unlocked, NEW, cheap()),
    ).rejects.toBeInstanceOf(MasterKeyChangedError);
    expect(server.keyring).toEqual(rotated);
    // The old passphrase still opens the rotated MK; the recovery key too.
    const mk = await unlockAccount(client, OLD);
    expect(mk).toEqual(
      unwrapMasterKeyWithRecoveryKey(
        decodeKeyring(server.keyring.keyring).recoveryWrappedMK!,
        parseRecoveryKey(recoveryKey),
      ),
    );
  });

  test("a network failure can be retried", async () => {
    const { mk, recoveryKey } = await createAccount(client, OLD, cheap());
    const unlocked = await unlockWithRecoveryKey(client, recoveryKey);
    let fail = true;
    const flaky = new AccountClient(
      FAKE_SERVER_URL,
      async (req) => {
        if (fail && req.method === "PUT") {
          fail = false;
          throw new Error("offline");
        }
        return server.transport(req);
      },
      token,
    );
    await expect(
      resetPassphrase(flaky, unlocked, NEW, cheap()),
    ).rejects.toThrow("offline");
    expect(server.keyring.version).toBe(1);
    expect(await resetPassphrase(flaky, unlocked, NEW, cheap())).toBe(2);
    expect(await unlockAccount(client, NEW)).toEqual(mk);
  });
});
