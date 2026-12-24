import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { DeviceId, EnrollResponse } from "@r2os/protocol";
import { AccountService, PAIRING_CODE_TTL_MS } from "./account.ts";
import { deviceWrap, keyring, vaultRecord } from "./fixtures.test-helpers.ts";
import { sha256Hex } from "./secrets.ts";
import { FakeClock, sqliteExecutor } from "./sqlite.test-helpers.ts";

let db: Database;
let clock: FakeClock;
let account: AccountService;

beforeEach(() => {
  db = new Database(":memory:");
  clock = new FakeClock();
  account = new AccountService(sqliteExecutor(db), clock);
});

describe("enrolment and tokens", () => {
  test("admin enrolment returns a server-chosen device ID and a token", async () => {
    const enrolled = EnrollResponse.parse(
      await account.enrollWithAdminSecret(),
    );
    DeviceId.parse(enrolled.deviceId);
    expect(await account.authenticate(enrolled.deviceToken)).toBe(
      enrolled.deviceId,
    );
  });

  test("each enrolment is a new device", async () => {
    const a = await account.enrollWithAdminSecret();
    const b = await account.enrollWithAdminSecret();
    expect(a.deviceId).not.toBe(b.deviceId);
    expect(await account.authenticate(b.deviceToken)).toBe(b.deviceId);
  });

  test("tokens are stored hashed", async () => {
    const { deviceToken } = await account.enrollWithAdminSecret();
    const rows = db.query("SELECT * FROM devices").all();
    expect(JSON.stringify(rows)).not.toContain(deviceToken);
    expect(rows).toMatchObject([{ token_hash: await sha256Hex(deviceToken) }]);
  });

  test("unknown tokens do not authenticate", async () => {
    const { deviceToken } = await account.enrollWithAdminSecret();
    expect(await account.authenticate(deviceToken + "x")).toBeNull();
    expect(await account.authenticate("")).toBeNull();
  });

  test("state survives a restart (migrations run once)", async () => {
    const { deviceId, deviceToken } = await account.enrollWithAdminSecret();
    const again = new AccountService(sqliteExecutor(db), clock);
    expect(await again.authenticate(deviceToken)).toBe(deviceId);
  });
});

describe("pairing codes", () => {
  let first: EnrollResponse;
  beforeEach(async () => {
    first = await account.enrollWithAdminSecret();
  });

  test("enrol a new device once", async () => {
    const { pairingCode, expiresAt } = await account.createPairingCode(
      first.deviceId,
    );
    expect(expiresAt).toBe(clock.now() + PAIRING_CODE_TTL_MS);

    const second = await account.enrollWithPairingCode(pairingCode);
    expect(second).not.toBeNull();
    expect(second!.deviceId).not.toBe(first.deviceId);
    expect(await account.authenticate(second!.deviceToken)).toBe(
      second!.deviceId,
    );

    expect(await account.enrollWithPairingCode(pairingCode)).toBeNull();
  });

  test("are stored hashed", async () => {
    const { pairingCode } = await account.createPairingCode(first.deviceId);
    const rows = JSON.stringify(db.query("SELECT * FROM pairing_codes").all());
    expect(rows).not.toContain(pairingCode);
    expect(rows).not.toContain(pairingCode.replace("-", ""));
  });

  test("are accepted as typed: any case, with or without the dash", async () => {
    const a = await account.createPairingCode(first.deviceId);
    const b = await account.createPairingCode(first.deviceId);
    expect(
      await account.enrollWithPairingCode(a.pairingCode.toLowerCase()),
    ).not.toBeNull();
    expect(
      await account.enrollWithPairingCode(b.pairingCode.replace("-", " ")),
    ).not.toBeNull();
  });

  test("expire after the TTL", async () => {
    const { pairingCode } = await account.createPairingCode(first.deviceId);
    clock.advance(PAIRING_CODE_TTL_MS);
    expect(await account.enrollWithPairingCode(pairingCode)).toBeNull();
    expect(db.query("SELECT * FROM pairing_codes").all()).toEqual([]);
  });

  test("work until just before they expire", async () => {
    const { pairingCode } = await account.createPairingCode(first.deviceId);
    clock.advance(PAIRING_CODE_TTL_MS - 1);
    expect(await account.enrollWithPairingCode(pairingCode)).not.toBeNull();
  });

  test("unknown codes are rejected", async () => {
    expect(await account.enrollWithPairingCode("AAAAA-AAAAA")).toBeNull();
  });

  test("die with the device that minted them", async () => {
    const { pairingCode } = await account.createPairingCode(first.deviceId);
    await account.deleteDevice(first.deviceId);
    expect(await account.enrollWithPairingCode(pairingCode)).toBeNull();
  });
});

describe("keyring", () => {
  test("starts at version 0 with no keyring", async () => {
    expect(await account.getKeyring()).toEqual({ version: 0, keyring: null });
  });

  test("each write is conditional on the current version", async () => {
    expect(
      await account.putKeyring({ expectedVersion: 0, keyring: keyring("AA") }),
    ).toEqual({ ok: true, version: 1 });
    expect(
      await account.putKeyring({ expectedVersion: 0, keyring: keyring("AQ") }),
    ).toEqual({ ok: false, version: 1 });
    expect(
      await account.putKeyring({ expectedVersion: 2, keyring: keyring("AQ") }),
    ).toEqual({ ok: false, version: 1 });
    expect(await account.getKeyring()).toEqual({
      version: 1,
      keyring: keyring("AA"),
    });

    expect(
      await account.putKeyring({ expectedVersion: 1, keyring: keyring("Ag") }),
    ).toEqual({ ok: true, version: 2 });
    expect(await account.getKeyring()).toEqual({
      version: 2,
      keyring: keyring("Ag"),
    });
  });
});

describe("devices", () => {
  test("wraps are stored per enrolled device", async () => {
    const { deviceId } = await account.enrollWithAdminSecret();
    expect(await account.getDeviceWrap(deviceId)).toBeNull();
    expect(await account.putDeviceWrap(deviceWrap(deviceId))).toBe(true);
    expect(await account.getDeviceWrap(deviceId)).toEqual(deviceWrap(deviceId));
  });

  test("a wrap needs an enrolled device", async () => {
    expect(await account.putDeviceWrap(deviceWrap("device-unknown"))).toBe(
      false,
    );
    expect(await account.getDeviceWrap("device-unknown")).toBeNull();
  });

  test("deleting a device revokes its token and drops its wrap", async () => {
    const a = await account.enrollWithAdminSecret();
    const b = await account.enrollWithAdminSecret();
    await account.putDeviceWrap(deviceWrap(b.deviceId));

    expect(await account.deleteDevice(b.deviceId)).toBe(true);
    expect(await account.authenticate(b.deviceToken)).toBeNull();
    expect(await account.getDeviceWrap(b.deviceId)).toBeNull();
    expect(await account.putDeviceWrap(deviceWrap(b.deviceId))).toBe(false);
    expect(await account.authenticate(a.deviceToken)).toBe(a.deviceId);

    expect(await account.deleteDevice(b.deviceId)).toBe(false);
  });
});

describe("vaults", () => {
  test("are listed oldest first", async () => {
    expect(await account.listVaults()).toEqual([]);
    expect(await account.createVault(vaultRecord("vault-bbbbbbbb"), "d")).toBe(
      true,
    );
    clock.advance(1);
    expect(await account.createVault(vaultRecord("vault-aaaaaaaa"), "d")).toBe(
      true,
    );
    expect(await account.listVaults()).toEqual([
      vaultRecord("vault-bbbbbbbb"),
      vaultRecord("vault-aaaaaaaa"),
    ]);
  });

  test("hasVault reports registry membership", async () => {
    expect(await account.hasVault("vault-aaaaaaaa")).toBe(false);
    await account.createVault(vaultRecord("vault-aaaaaaaa"), "d");
    expect(await account.hasVault("vault-aaaaaaaa")).toBe(true);
    expect(await account.hasVault("vault-bbbbbbbb")).toBe(false);
  });

  test("IDs are unique and an existing record is kept", async () => {
    await account.createVault(vaultRecord("vault-aaaaaaaa"), "d");
    const other = { ...vaultRecord("vault-aaaaaaaa"), encName: "AA" };
    expect(await account.createVault(other, "d")).toBe(false);
    expect(await account.listVaults()).toEqual([vaultRecord("vault-aaaaaaaa")]);
  });
});
