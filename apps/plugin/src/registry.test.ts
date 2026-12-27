import { beforeEach, describe, expect, test } from "bun:test";
import {
  formatRecoveryKey,
  generateDeviceKeyPair,
  generateMasterKey,
  generateRecoveryKey,
  newKdfParams,
  wrapMasterKeyForDevice,
  wrapMasterKeyWithPassphrase,
  wrapMasterKeyWithRecoveryKey,
} from "@privatesync/crypto";
import {
  bytesToBase64Url,
  type DeviceInfo,
  type DeviceRegistry,
} from "@privatesync/protocol";
import { AccountClient, createAccount } from "./account.ts";
import { prepareRotation, registerDeviceKey, revokeDevice } from "./devices.ts";
import { encodeDeviceWrap, encodeKeyring } from "./keyring.ts";
import { resetPassphrase, unlockWithRecoveryKey } from "./recovery.ts";
import {
  authorise,
  createRegistry,
  deauthorise,
  MemoryRegistryTracker,
  openRegistry,
  readRegistry,
  RegistryRollbackError,
  registryStatus,
  RegistryUnreadableError,
  sealRegistry,
  ServerOutdatedError,
  untrustedDevices,
} from "./registry.ts";
import {
  FAKE_ADMIN_SECRET,
  FAKE_SERVER_URL,
  FakeAccountServer,
} from "./testing/fake-account-server.ts";

const PASSPHRASE = "correct horse battery";
const cheap = () => newKdfParams({ m: 64, t: 1, p: 1 });

let server: FakeAccountServer;
beforeEach(() => {
  server = new FakeAccountServer();
});

async function enrol(): Promise<{ deviceId: string; client: AccountClient }> {
  const { deviceId, deviceToken } = await new AccountClient(
    FAKE_SERVER_URL,
    server.transport,
  ).enroll({ kind: "admin", adminSecret: FAKE_ADMIN_SECRET });
  return {
    deviceId,
    client: new AccountClient(FAKE_SERVER_URL, server.transport, deviceToken),
  };
}

const entry = (deviceId: string, key: string) => ({
  deviceId,
  xwingPublicKey: key,
  addedAt: 1,
});

function registry(version: number, ...devices: string[]): DeviceRegistry {
  return { v: 1, version, devices: devices.map((d) => entry(d, `K${d}`)) };
}

function info(
  deviceId: string,
  xwingPublicKey: string | null,
  hasWrap: boolean,
): DeviceInfo {
  return {
    deviceId,
    enrolledVia: "admin",
    createdAt: 1,
    pairedBy: null,
    xwingPublicKey,
    keyProof: null,
    hasWrap,
  };
}

describe("sealing", () => {
  const mk = generateMasterKey();
  const keyring = (deviceRegistry?: string) => ({
    v: 1 as const,
    kdf: { alg: "argon2id" as const, m: 64, t: 1, p: 1, salt: "AAAA" },
    wrappedMK: "AAAA",
    ...(deviceRegistry ? { deviceRegistry } : {}),
  });

  test("round-trips and records nothing by itself", () => {
    const tracker = new MemoryRegistryTracker();
    const r = registry(3, "device-aaaaaaaa");
    expect(openRegistry(keyring(sealRegistry(mk, r)), mk, tracker)).toEqual(r);
    expect(openRegistry(keyring(), mk, tracker)).toBeNull();
  });

  test("another MK, or a malformed registry, is unreadable", () => {
    const tracker = new MemoryRegistryTracker();
    const sealed = sealRegistry(generateMasterKey(), registry(1));
    expect(() => openRegistry(keyring(sealed), mk, tracker)).toThrow(
      RegistryUnreadableError,
    );
    expect(() => sealRegistry(mk, { ...registry(1), version: 0 })).toThrow();
  });

  test("a version below the highest seen is a rollback", () => {
    const tracker = new MemoryRegistryTracker(5);
    const k = (v: number) => keyring(sealRegistry(mk, registry(v)));
    expect(() => openRegistry(k(4), mk, tracker)).toThrow(
      RegistryRollbackError,
    );
    expect(openRegistry(k(5), mk, tracker)!.version).toBe(5);
    expect(openRegistry(k(6), mk, tracker)!.version).toBe(6);
  });
});

describe("a device that has seen a registry", () => {
  test("refuses a server that drops it or claims to be outdated", async () => {
    const a = await enrol();
    const { mk } = await createAccount(a.client, PASSPHRASE, cheap());
    const tracker = new MemoryRegistryTracker();
    expect((await registryStatus(a.client, mk, tracker)).kind).toBe("ok");
    expect(tracker.highest()).toBe(1);

    // Dropping the registry would ask the user to confirm devices again,
    // which a compromised server could use to slip its own in.
    const stored = server.keyring.keyring!;
    const { deviceRegistry: _, ...without } = stored;
    server.keyring.keyring = without;
    await expect(registryStatus(a.client, mk, tracker)).rejects.toBeInstanceOf(
      RegistryRollbackError,
    );
    await expect(
      createRegistry(a.client, mk, tracker, []),
    ).rejects.toBeInstanceOf(RegistryRollbackError);

    server.keyring.keyring = stored;
    server.supportsManagement = false;
    await expect(registryStatus(a.client, mk, tracker)).rejects.toBeInstanceOf(
      RegistryRollbackError,
    );
  });
});

describe("changes", () => {
  test("authorise adds or replaces an entry, and is a no-op for the same key", () => {
    const key = generateDeviceKeyPair().publicKey;
    const b64 = bytesToBase64Url(key);
    const add = authorise("device-bbbbbbbb", key, 7);
    const start = registry(1, "device-aaaaaaaa").devices;
    const added = add(start)!;
    expect(added).toEqual(
      [...start, entry("device-bbbbbbbb", b64)].map((e) =>
        e.deviceId === "device-bbbbbbbb" ? { ...e, addedAt: 7 } : e,
      ),
    );
    expect(add(added)).toBeNull();
    const replaced = authorise("device-aaaaaaaa", key, 8)(start)!;
    expect(replaced).toEqual([
      { deviceId: "device-aaaaaaaa", xwingPublicKey: b64, addedAt: 8 },
    ]);
  });

  test("deauthorise removes an entry, and is a no-op if it is absent", () => {
    const start = registry(1, "device-aaaaaaaa", "device-bbbbbbbb").devices;
    expect(deauthorise("device-aaaaaaaa")(start)).toEqual([start[1]!]);
    expect(deauthorise("device-cccccccc")(start)).toBeNull();
  });
});

describe("untrustedDevices", () => {
  const r = registry(1, "device-aaaaaaaa", "device-bbbbbbbb");

  test("agrees with a list of the registry's devices", () => {
    expect(
      untrustedDevices(
        [
          info("device-aaaaaaaa", "Kdevice-aaaaaaaa", true),
          info("device-bbbbbbbb", "Kdevice-bbbbbbbb", true),
        ],
        r,
      ),
    ).toEqual([]);
  });

  test("devices without a wrap do not matter", () => {
    expect(
      untrustedDevices(
        [
          info("device-cccccccc", "Kother", false),
          info("device-dddddddd", null, false),
        ],
        r,
      ),
    ).toEqual([]);
  });

  test("a wrapped device not listed, or under another key, is untrusted", () => {
    expect(
      untrustedDevices(
        [
          info("device-aaaaaaaa", "Kswapped", true),
          info("device-bbbbbbbb", "Kdevice-bbbbbbbb", true),
          info("device-cccccccc", "Kextra", true),
          info("device-dddddddd", null, true),
        ],
        r,
      ),
    ).toEqual(["device-aaaaaaaa", "device-cccccccc", "device-dddddddd"]);
  });
});

describe("an account from before the registry", () => {
  /**
   * The state an old Worker and plugin leave: a keyring with no registry,
   * no management key, and device wraps stored with a bare token.
   */
  async function legacyAccount() {
    const a = await enrol();
    const b = await enrol();
    const mk = generateMasterKey();
    const recovery = generateRecoveryKey();
    server.keyring = {
      version: 3,
      keyring: encodeKeyring(
        await wrapMasterKeyWithPassphrase(mk, PASSPHRASE, cheap()),
        wrapMasterKeyWithRecoveryKey(mk, recovery),
      ),
    };
    const keys = new Map<string, Uint8Array>();
    for (const d of [a, b]) {
      const pair = generateDeviceKeyPair();
      keys.set(d.deviceId, pair.seed);
      server.devices.get(d.deviceId)!.wrap = encodeDeviceWrap(
        wrapMasterKeyForDevice(mk, d.deviceId, pair.publicKey),
      );
    }
    return { a, b, mk, recovery, keys };
  }

  test("lists the wrapped devices to confirm, then stores the confirmed ones", async () => {
    const { a, b, mk } = await legacyAccount();
    const tracker = new MemoryRegistryTracker();
    const status = await registryStatus(a.client, mk, tracker);
    expect(status.kind).toBe("missing");
    const devices = status.kind === "missing" ? status.devices : [];
    expect(devices.map((d) => d.deviceId)).toEqual([a.deviceId, b.deviceId]);
    expect(server.managementKey).toBeNull();

    // The user confirms only a. b is then revoked.
    const created = await createRegistry(a.client, mk, tracker, [devices[0]!]);
    expect(created.devices.map((d) => d.deviceId)).toEqual([a.deviceId]);
    expect(server.managementKey).not.toBeNull();
    expect(server.keyring.version).toBe(4);
    expect(tracker.highest()).toBe(1);
    expect(await registryStatus(a.client, mk, tracker)).toMatchObject({
      kind: "ok",
      untrusted: [b.deviceId],
    });
    await revokeDevice(a.client, mk, b.deviceId, tracker);
    expect(await registryStatus(a.client, mk, tracker)).toMatchObject({
      kind: "ok",
      untrusted: [],
    });

    // Now rotation works, and wraps only to a.
    const result = await (
      await prepareRotation(a.client, PASSPHRASE, { kind: "new" }, tracker)
    ).commit();
    expect(result.devices).toBe(1);
  });

  test("a second device finds the registry already made and keeps it", async () => {
    const { a, b, mk } = await legacyAccount();
    const status = await registryStatus(
      a.client,
      mk,
      new MemoryRegistryTracker(),
    );
    const devices = status.kind === "missing" ? status.devices : [];
    const first = await createRegistry(
      a.client,
      mk,
      new MemoryRegistryTracker(),
      devices,
    );
    const second = await createRegistry(
      b.client,
      mk,
      new MemoryRegistryTracker(),
      [],
    );
    expect(second).toEqual(first);
  });

  test("old plugins get a clear error instead of breaking silently", async () => {
    const { a, b } = await legacyAccount();
    const token = [...server.tokens].find(([, id]) => id === a.deviceId)![0];
    // An old plugin revoking a device sends no proof at all.
    const res = await server.transport({
      method: "DELETE",
      url: `${FAKE_SERVER_URL}/v1/devices/${b.deviceId}`,
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(403);
    expect(new TextDecoder().decode(res.body)).toContain(
      "management_proof_required",
    );
  });

  test("the recovery key still unlocks it and resets the passphrase", async () => {
    const { a, mk, recovery } = await legacyAccount();
    const unlocked = await unlockWithRecoveryKey(
      a.client,
      formatRecoveryKey(recovery),
    );
    expect(unlocked.mk).toEqual(mk);
    await resetPassphrase(
      a.client,
      unlocked,
      "a brand new passphrase",
      cheap(),
    );
    // The reset set the management key; the registry still needs confirming.
    expect(server.managementKey).not.toBeNull();
    expect(
      (await registryStatus(a.client, mk, new MemoryRegistryTracker())).kind,
    ).toBe("missing");
  });
});

describe("a Worker from before the registry", () => {
  test("is reported, so nothing is written that it would drop", async () => {
    const a = await enrol();
    const { mk } = await createAccount(a.client, PASSPHRASE, cheap());
    server.supportsManagement = false;
    const tracker = new MemoryRegistryTracker();
    expect(await registryStatus(a.client, mk, tracker)).toEqual({
      kind: "outdated",
    });
    await expect(readRegistry(a.client, mk, tracker)).rejects.toBeInstanceOf(
      ServerOutdatedError,
    );
    await expect(
      registerDeviceKey(a.client, a.deviceId, mk, null, tracker),
    ).rejects.toBeInstanceOf(ServerOutdatedError);
    await expect(
      createRegistry(a.client, mk, tracker, []),
    ).rejects.toBeInstanceOf(ServerOutdatedError);
  });
});
