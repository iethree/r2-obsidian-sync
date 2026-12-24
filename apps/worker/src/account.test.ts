import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { DeviceId, EnrollResponse } from "@privatesync/protocol";
import { AccountService, PAIRING_CODE_TTL_MS } from "./account.ts";
import {
  deviceWrap,
  enrolmentKey,
  keyring,
  vaultRecord,
} from "./fixtures.test-helpers.ts";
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

    const second = await account.enrollWithPairingCode(
      pairingCode,
      enrolmentKey,
    );
    expect(second).not.toBeNull();
    expect(second!.deviceId).not.toBe(first.deviceId);
    expect(await account.authenticate(second!.deviceToken)).toBe(
      second!.deviceId,
    );

    expect(
      await account.enrollWithPairingCode(pairingCode, enrolmentKey),
    ).toBeNull();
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
      await account.enrollWithPairingCode(
        a.pairingCode.toLowerCase(),
        enrolmentKey,
      ),
    ).not.toBeNull();
    expect(
      await account.enrollWithPairingCode(
        b.pairingCode.replace("-", " "),
        enrolmentKey,
      ),
    ).not.toBeNull();
  });

  test("expire after the TTL", async () => {
    const { pairingCode } = await account.createPairingCode(first.deviceId);
    clock.advance(PAIRING_CODE_TTL_MS);
    expect(
      await account.enrollWithPairingCode(pairingCode, enrolmentKey),
    ).toBeNull();
    expect(db.query("SELECT * FROM pairing_codes").all()).toEqual([]);
  });

  test("work until just before they expire", async () => {
    const { pairingCode } = await account.createPairingCode(first.deviceId);
    clock.advance(PAIRING_CODE_TTL_MS - 1);
    expect(
      await account.enrollWithPairingCode(pairingCode, enrolmentKey),
    ).not.toBeNull();
  });

  test("unknown codes are rejected", async () => {
    expect(
      await account.enrollWithPairingCode("AAAAA-AAAAA", enrolmentKey),
    ).toBeNull();
  });

  test("die with the device that minted them", async () => {
    const { pairingCode } = await account.createPairingCode(first.deviceId);
    await account.deleteDevice(first.deviceId);
    expect(
      await account.enrollWithPairingCode(pairingCode, enrolmentKey),
    ).toBeNull();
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

describe("device list", () => {
  test("lists devices oldest first, with how they enrolled", async () => {
    const a = await account.enrollWithAdminSecret();
    clock.advance(1);
    const { pairingCode } = await account.createPairingCode(a.deviceId);
    const b = (await account.enrollWithPairingCode(pairingCode, enrolmentKey))!;
    expect(await account.listDevices()).toEqual([
      {
        deviceId: a.deviceId,
        enrolledVia: "admin",
        createdAt: clock.now() - 1,
        pairedBy: null,
        xwingPublicKey: null,
        keyProof: null,
        hasWrap: false,
      },
      {
        deviceId: b.deviceId,
        enrolledVia: "pairing",
        createdAt: clock.now(),
        pairedBy: a.deviceId,
        xwingPublicKey: enrolmentKey.xwingPublicKey,
        keyProof: enrolmentKey.keyProof,
        hasWrap: false,
      },
    ]);
  });

  test("reports the wrap's public key once there is a wrap", async () => {
    const a = await account.enrollWithAdminSecret();
    const { pairingCode } = await account.createPairingCode(a.deviceId);
    const b = (await account.enrollWithPairingCode(pairingCode, enrolmentKey))!;
    await account.putDeviceWrap(deviceWrap(b.deviceId));
    await account.putDeviceWrap(deviceWrap(a.deviceId));
    const devices = await account.listDevices();
    expect(devices.map((d) => [d.hasWrap, d.xwingPublicKey])).toEqual([
      [true, deviceWrap(a.deviceId).xwingPublicKey],
      [true, deviceWrap(b.deviceId).xwingPublicKey],
    ]);
  });

  test("revoked devices are gone", async () => {
    const a = await account.enrollWithAdminSecret();
    const b = await account.enrollWithAdminSecret();
    await account.deleteDevice(b.deviceId);
    expect((await account.listDevices()).map((d) => d.deviceId)).toEqual([
      a.deviceId,
    ]);
  });
});

describe("keyring rotation", () => {
  let a: EnrollResponse;
  let b: EnrollResponse;
  let unwrapped: EnrollResponse;

  beforeEach(async () => {
    a = await account.enrollWithAdminSecret();
    b = await account.enrollWithAdminSecret();
    unwrapped = await account.enrollWithAdminSecret();
    await account.putKeyring({ expectedVersion: 0, keyring: keyring() });
    await account.putDeviceWrap(deviceWrap(a.deviceId));
    await account.putDeviceWrap(deviceWrap(b.deviceId));
    await account.createVault(vaultRecord("vault-aaaaaaaa"), a.deviceId);
    await account.createVault(vaultRecord("vault-bbbbbbbb"), a.deviceId);
  });

  const rotated = (deviceId: string) => ({
    ...deviceWrap(deviceId),
    kemCiphertext: "Ag",
    wrappedMK: "Aw",
  });
  const request = () => ({
    expectedVersion: 1,
    keyring: keyring("BA"),
    devices: [rotated(a.deviceId), rotated(b.deviceId)],
    vaults: [
      { vaultId: "vault-bbbbbbbb", wrappedVK: "BQ" },
      { vaultId: "vault-aaaaaaaa", wrappedVK: "Bg" },
    ],
  });

  test("replaces the keyring, the wraps and the wrapped VKs at once", async () => {
    expect(await account.rotateKeyring(request())).toEqual({
      ok: true,
      version: 2,
    });
    expect(await account.getKeyring()).toEqual({
      version: 2,
      keyring: keyring("BA"),
    });
    expect(await account.getDeviceWrap(a.deviceId)).toEqual(
      rotated(a.deviceId),
    );
    expect(await account.getDeviceWrap(b.deviceId)).toEqual(
      rotated(b.deviceId),
    );
    expect(await account.getDeviceWrap(unwrapped.deviceId)).toBeNull();
    // Only wrappedVK changes; the order and the names stay.
    expect(await account.listVaults()).toEqual([
      { ...vaultRecord("vault-aaaaaaaa"), wrappedVK: "Bg" },
      { ...vaultRecord("vault-bbbbbbbb"), wrappedVK: "BQ" },
    ]);
  });

  async function expectUnchanged() {
    expect(await account.getKeyring()).toEqual({
      version: 1,
      keyring: keyring(),
    });
    expect(await account.getDeviceWrap(a.deviceId)).toEqual(
      deviceWrap(a.deviceId),
    );
    expect(await account.listVaults()).toEqual([
      vaultRecord("vault-aaaaaaaa"),
      vaultRecord("vault-bbbbbbbb"),
    ]);
  }

  test("a stale version changes nothing", async () => {
    for (const expectedVersion of [0, 2]) {
      expect(
        await account.rotateKeyring({ ...request(), expectedVersion }),
      ).toEqual({ ok: false, mismatch: "version" });
    }
    await expectUnchanged();
  });

  test("the wrapped devices must match exactly", async () => {
    const r = request();
    for (const devices of [
      [rotated(a.deviceId)], // b's wrap missing
      [...r.devices, rotated(unwrapped.deviceId)], // a device with no wrap
      [...r.devices, rotated(a.deviceId)], // a duplicate
      [rotated(a.deviceId), { ...rotated(b.deviceId), xwingPublicKey: "AA" }],
    ]) {
      expect(await account.rotateKeyring({ ...r, devices })).toEqual({
        ok: false,
        mismatch: "devices",
      });
    }
    await expectUnchanged();
  });

  test("a wrap added after the client read the devices is a mismatch", async () => {
    await account.putDeviceWrap(deviceWrap(unwrapped.deviceId));
    expect(await account.rotateKeyring(request())).toEqual({
      ok: false,
      mismatch: "devices",
    });
  });

  test("the vaults must match exactly", async () => {
    const r = request();
    for (const vaults of [
      r.vaults.slice(1),
      [...r.vaults, { vaultId: "vault-cccccccc", wrappedVK: "Bw" }],
      [r.vaults[0]!, r.vaults[0]!],
    ]) {
      expect(await account.rotateKeyring({ ...r, vaults })).toEqual({
        ok: false,
        mismatch: "vaults",
      });
    }
    await account.createVault(vaultRecord("vault-cccccccc"), a.deviceId);
    expect(await account.rotateKeyring(r)).toEqual({
      ok: false,
      mismatch: "vaults",
    });
    expect(await account.getKeyring()).toMatchObject({ version: 1 });
  });

  test("needs a keyring", async () => {
    const fresh = new AccountService(
      sqliteExecutor(new Database(":memory:")),
      clock,
    );
    expect(
      await fresh.rotateKeyring({
        expectedVersion: 0,
        keyring: keyring(),
        devices: [],
        vaults: [],
      }),
    ).toEqual({ ok: false, mismatch: "version" });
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
