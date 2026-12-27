import { beforeEach, describe, expect, test } from "bun:test";
import {
  DecryptionError,
  formatRecoveryKey,
  generateDeviceKeyPair,
  generateMasterKey,
  generateRecoveryKey,
  newKdfParams,
  parseRecoveryKey,
  unwrapMasterKeyForDevice,
  unwrapMasterKeyWithPassphrase,
  unwrapMasterKeyWithRecoveryKey,
  vaultKeyCommitment,
  wrapMasterKeyForDevice,
} from "@privatesync/crypto";
import { base64UrlToBytes, bytesToBase64Url } from "@privatesync/protocol";
import {
  AccountClient,
  createAccount,
  createRemoteVault,
  listRemoteVaults,
  openVaultKey,
  WrongPassphraseError,
} from "./account.ts";
import {
  checkVaultKey,
  completePairing,
  createPairingOffer,
  enrollWithPairingCode,
  KeyringChangedError,
  PairingVerificationError,
  poll,
  prepareRotation,
  receivePairedKey,
  registerDeviceKey,
  revokeDevice,
  StaleMasterKeyError,
  UnverifiedUnlockError,
  unlockWithDeviceKey,
  VaultKeyMismatchError,
  WrongRecoveryKeyError,
} from "./devices.ts";
import {
  decodeDeviceWrap,
  decodeKeyring,
  encodeDeviceWrap,
} from "./keyring.ts";
import {
  MemoryRegistryTracker,
  openRegistry,
  RegistryMissingError,
  RegistryRollbackError,
  sealRegistry,
  UntrustedDevicesError,
} from "./registry.ts";
import { ApiError } from "./sync/api.ts";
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

interface TestDevice {
  deviceId: string;
  client: AccountClient;
  seed: Uint8Array;
  mk: Uint8Array;
  /** The highest registry version this device has seen (its data.json). */
  tracker: MemoryRegistryTracker;
}

/** The first device: admin enrolment, a new account and a device key. */
async function firstDevice(): Promise<TestDevice & { recoveryKey: string }> {
  const { deviceId, deviceToken } = await new AccountClient(
    FAKE_SERVER_URL,
    server.transport,
  ).enroll({ kind: "admin", adminSecret: FAKE_ADMIN_SECRET });
  const client = new AccountClient(
    FAKE_SERVER_URL,
    server.transport,
    deviceToken,
  );
  const { mk, recoveryKey } = await createAccount(client, PASSPHRASE, cheap());
  const tracker = new MemoryRegistryTracker();
  const seed = await registerDeviceKey(client, deviceId, mk, null, tracker);
  return { deviceId, client, seed, mk, recoveryKey, tracker };
}

/** Pairs a new device with `existing`, the way both modals do. */
async function pair(existing: TestDevice): Promise<TestDevice> {
  const offer = await createPairingOffer(existing.client);
  const enrolment = await enrollWithPairingCode(
    FAKE_SERVER_URL,
    server.transport,
    offer.code,
  );
  const client = new AccountClient(
    FAKE_SERVER_URL,
    server.transport,
    enrolment.deviceToken,
  );
  expect(await receivePairedKey(client, enrolment)).toBeNull();
  const paired = await completePairing(
    existing.client,
    offer,
    existing.deviceId,
    existing.mk,
    existing.tracker,
  );
  expect(paired).toEqual({
    deviceId: enrolment.deviceId,
    fingerprint: enrolment.fingerprint,
  });
  const mk = await receivePairedKey(client, enrolment);
  return {
    deviceId: enrolment.deviceId,
    client,
    seed: enrolment.seed,
    mk: mk!,
    tracker: new MemoryRegistryTracker(),
  };
}

describe("device key", () => {
  test("unlocks from the stored wrap without the passphrase", async () => {
    const a = await firstDevice();
    expect(await unlockWithDeviceKey(a.client, a.deviceId, a.seed)).toEqual(
      a.mk,
    );
  });

  test("re-registering keeps the seed it is given", async () => {
    const a = await firstDevice();
    const again = await registerDeviceKey(
      a.client,
      a.deviceId,
      a.mk,
      a.seed,
      a.tracker,
    );
    expect(again).toEqual(a.seed);
    expect(await unlockWithDeviceKey(a.client, a.deviceId, a.seed)).toEqual(
      a.mk,
    );
  });

  test("null without a wrap; DecryptionError with another seed", async () => {
    const a = await firstDevice();
    server.devices.get(a.deviceId)!.wrap = null;
    expect(await unlockWithDeviceKey(a.client, a.deviceId, a.seed)).toBeNull();
    await registerDeviceKey(a.client, a.deviceId, a.mk, null, a.tracker);
    expect(
      unlockWithDeviceKey(a.client, a.deviceId, a.seed),
    ).rejects.toBeInstanceOf(DecryptionError);
  });

  test("a wrap filed under another device ID is refused", async () => {
    const a = await firstDevice();
    const b = await pair(a);
    // The server answers a's request with b's wrap, relabelled.
    server.devices.get(a.deviceId)!.wrap = {
      ...server.devices.get(b.deviceId)!.wrap!,
    };
    await expect(
      unlockWithDeviceKey(a.client, a.deviceId, b.seed),
    ).rejects.toBeInstanceOf(DecryptionError);
  });
});

describe("pairing", () => {
  test("the new device gets MK without the passphrase", async () => {
    const a = await firstDevice();
    const b = await pair(a);
    expect(b.mk).toEqual(a.mk);
    expect(server.devices.get(b.deviceId)).toMatchObject({
      enrolledVia: "pairing",
      pairedBy: a.deviceId,
    });
    // The stored wrap carries the pairing proof, and later unlocks use it.
    expect(server.devices.get(b.deviceId)!.wrap!.pairingProof).toBeDefined();
    expect(await unlockWithDeviceKey(b.client, b.deviceId, b.seed)).toEqual(
      a.mk,
    );
  });

  test("the server sees only the code's server part", async () => {
    const a = await firstDevice();
    const offer = await createPairingOffer(a.client);
    expect(offer.code).toMatch(/^([0-9A-Z]{5}-){3}[0-9A-Z]{5}$/);
    await enrollWithPairingCode(FAKE_SERVER_URL, server.transport, offer.code);
    const secret = offer.code.replace(/-/g, "").slice(10);
    for (const r of server.requests) {
      expect(JSON.stringify(r)).not.toContain(secret);
    }
  });

  test("the code works once and must be well formed", async () => {
    const a = await firstDevice();
    const offer = await createPairingOffer(a.client);
    await enrollWithPairingCode(FAKE_SERVER_URL, server.transport, offer.code);
    const again = enrollWithPairingCode(
      FAKE_SERVER_URL,
      server.transport,
      offer.code,
    );
    await expect(again).rejects.toBeInstanceOf(ApiError);
    await expect(again).rejects.toMatchObject({ code: "invalid_pairing_code" });
    await expect(
      enrollWithPairingCode(FAKE_SERVER_URL, server.transport, "ABCDE-FGHJK"),
    ).rejects.toThrow("20 letters");
  });

  test("nothing happens until the new device enrols", async () => {
    const a = await firstDevice();
    const offer = await createPairingOffer(a.client);
    expect(await completePairing(a.client, offer, a.deviceId, a.mk)).toBeNull();
  });

  test("a key the server substitutes is never wrapped to", async () => {
    const a = await firstDevice();
    const offer = await createPairingOffer(a.client);
    const enrolment = await enrollWithPairingCode(
      FAKE_SERVER_URL,
      server.transport,
      offer.code,
    );
    // The server swaps in its own key, keeping the device's proof.
    const attacker = generateDeviceKeyPair();
    server.devices.get(enrolment.deviceId)!.enrolmentKey!.xwingPublicKey =
      bytesToBase64Url(attacker.publicKey);
    expect(await completePairing(a.client, offer, a.deviceId, a.mk)).toBeNull();
    expect(server.devices.get(enrolment.deviceId)!.wrap).toBeNull();
  });

  test("a device that used another of this device's codes is left alone", async () => {
    const a = await firstDevice();
    const first = await createPairingOffer(a.client);
    const second = await createPairingOffer(a.client);
    await enrollWithPairingCode(FAKE_SERVER_URL, server.transport, first.code);
    expect(
      await completePairing(a.client, second, a.deviceId, a.mk),
    ).toBeNull();
    expect(
      await completePairing(a.client, first, a.deviceId, a.mk),
    ).not.toBeNull();
  });

  test("the new device refuses a wrap the server made", async () => {
    const a = await firstDevice();
    const offer = await createPairingOffer(a.client);
    const enrolment = await enrollWithPairingCode(
      FAKE_SERVER_URL,
      server.transport,
      offer.code,
    );
    const client = new AccountClient(
      FAKE_SERVER_URL,
      server.transport,
      enrolment.deviceToken,
    );
    // The server knows the public key, so it can wrap an MK of its own.
    const forged = wrapMasterKeyForDevice(
      generateMasterKey(),
      enrolment.deviceId,
      enrolment.publicKey,
    );
    server.devices.get(enrolment.deviceId)!.wrap = encodeDeviceWrap(forged);
    await expect(receivePairedKey(client, enrolment)).rejects.toBeInstanceOf(
      PairingVerificationError,
    );
    // Replaying a's genuine proof on the forged wrap fails too.
    server.devices.get(enrolment.deviceId)!.wrap = null;
    await completePairing(a.client, offer, a.deviceId, a.mk);
    const genuine = server.devices.get(enrolment.deviceId)!.wrap!;
    server.devices.get(enrolment.deviceId)!.wrap = {
      ...encodeDeviceWrap(forged),
      pairingProof: genuine.pairingProof!,
    };
    await expect(receivePairedKey(client, enrolment)).rejects.toBeInstanceOf(
      PairingVerificationError,
    );
    server.devices.get(enrolment.deviceId)!.wrap = genuine;
    expect(await receivePairedKey(client, enrolment)).toEqual(a.mk);
  });

  test("a device whose MK was rotated elsewhere does not pair", async () => {
    const a = await firstDevice();
    const b = await pair(a);
    await createRemoteVault(a.client, a.mk, "Notes");
    await (
      await prepareRotation(b.client, PASSPHRASE, { kind: "new" })
    ).commit();
    const offer = await createPairingOffer(a.client);
    await enrollWithPairingCode(FAKE_SERVER_URL, server.transport, offer.code);
    await expect(
      completePairing(a.client, offer, a.deviceId, a.mk, a.tracker),
    ).rejects.toBeInstanceOf(StaleMasterKeyError);
  });
});

describe("revocation and rotation", () => {
  test("rewraps every slot under a new MK; vault keys stay the same", async () => {
    const a = await firstDevice();
    const b = await pair(a);
    const c = await pair(a);
    const notes = await createRemoteVault(a.client, a.mk, "Notes");
    const work = await createRemoteVault(a.client, a.mk, "Work");
    const vkBefore = openVaultKey(a.mk, notes.record);
    const wrappedBefore = server.vaults.map((v) => v.wrappedVK);

    await revokeDevice(a.client, a.mk, c.deviceId, a.tracker);
    await expect(c.client.listDevices()).rejects.toMatchObject({
      status: 401,
    });
    const before = server.keyring.version;
    const prepared = await prepareRotation(
      a.client,
      PASSPHRASE,
      { kind: "new" },
      a.tracker,
    );
    expect(server.keyring.version).toBe(before); // nothing sent yet
    const result = await prepared.commit();

    expect(result.mk).not.toEqual(a.mk);
    expect(result.version).toBe(before + 1);
    expect(result.devices).toBe(2);
    expect(result.skippedVaults).toEqual([]);
    expect(result.vaults.map((v) => v.vaultId)).toEqual([
      notes.vaultId,
      work.vaultId,
    ]);
    expect(server.vaults.map((v) => v.wrappedVK)).toEqual(
      result.vaults.map((v) => v.wrappedVK),
    );
    expect(server.vaults.map((v) => v.wrappedVK)).not.toEqual(wrappedBefore);

    // The passphrase, the new recovery key and both remaining devices open
    // the new MK.
    const keyring = decodeKeyring(server.keyring.keyring);
    expect(
      await unwrapMasterKeyWithPassphrase(keyring.passphrase, PASSPHRASE),
    ).toEqual(result.mk);
    expect(
      unwrapMasterKeyWithRecoveryKey(
        keyring.recoveryWrappedMK!,
        parseRecoveryKey(prepared.newRecoveryKey!),
      ),
    ).toEqual(result.mk);
    for (const d of [a, b]) {
      expect(await unlockWithDeviceKey(d.client, d.deviceId, d.seed)).toEqual(
        result.mk,
      );
    }

    // Vault keys are unchanged, so nothing is re-encrypted, and the names
    // still decrypt.
    const listed = await listRemoteVaults(a.client, result.mk);
    expect(listed.map((v) => v.name)).toEqual(["Notes", "Work"]);
    expect(openVaultKey(result.mk, listed[0]!.record)).toEqual(vkBefore);

    // The revoked device's old MK opens none of it.
    expect(c.mk).toEqual(a.mk);
    expect(await listRemoteVaults(a.client, c.mk)).toEqual([]);
    await expect(
      unwrapMasterKeyWithPassphrase(
        { ...keyring.passphrase, wrappedMK: keyring.passphrase.wrappedMK },
        "not the passphrase",
      ),
    ).rejects.toBeInstanceOf(DecryptionError);
    expect(server.devices.has(c.deviceId)).toBe(false);
  });

  test("keeping the recovery key needs the current one", async () => {
    const a = await firstDevice();
    await expect(
      prepareRotation(a.client, PASSPHRASE, {
        kind: "keep",
        recoveryKey: "not a key",
      }),
    ).rejects.toBeInstanceOf(WrongRecoveryKeyError);
    const typo = a.recoveryKey.replace(/^./, (c) => (c === "A" ? "B" : "A"));
    await expect(
      prepareRotation(a.client, PASSPHRASE, {
        kind: "keep",
        recoveryKey: typo,
      }),
    ).rejects.toThrow("typo");
    const other = formatRecoveryKey(generateRecoveryKey());
    await expect(
      prepareRotation(a.client, PASSPHRASE, {
        kind: "keep",
        recoveryKey: other,
      }),
    ).rejects.toBeInstanceOf(WrongRecoveryKeyError);

    const prepared = await prepareRotation(a.client, PASSPHRASE, {
      kind: "keep",
      recoveryKey: a.recoveryKey.toLowerCase(),
    });
    expect(prepared.newRecoveryKey).toBeNull();
    const { mk } = await prepared.commit();
    const keyring = decodeKeyring(server.keyring.keyring);
    expect(
      unwrapMasterKeyWithRecoveryKey(
        keyring.recoveryWrappedMK!,
        parseRecoveryKey(a.recoveryKey),
      ),
    ).toEqual(mk);
  });

  test("a wrong passphrase stops it before anything is sent", async () => {
    const a = await firstDevice();
    const before = server.keyring.version;
    await expect(
      prepareRotation(a.client, "wrong passphrase", { kind: "new" }),
    ).rejects.toBeInstanceOf(WrongPassphraseError);
    expect(server.keyring.version).toBe(before);
  });

  test("devices or vaults that change meanwhile are picked up on retry", async () => {
    const a = await firstDevice();
    await createRemoteVault(a.client, a.mk, "Notes");
    const prepared = await prepareRotation(a.client, PASSPHRASE, {
      kind: "new",
    });
    // Between the read and the write, another device adds a vault.
    let raced = false;
    server.beforeRotate = () => {
      if (raced) return;
      raced = true;
      void createRemoteVault(a.client, a.mk, "Late");
    };
    const result = await prepared.commit();
    expect(raced).toBe(true);
    expect(result.vaults).toHaveLength(2);
    const names = (await listRemoteVaults(a.client, result.mk)).map(
      (v) => v.name,
    );
    expect(names.sort()).toEqual(["Late", "Notes"]);
  });

  test("a keyring changed on another device ends the rotation", async () => {
    const a = await firstDevice();
    const b = await pair(a);
    const mine = await prepareRotation(a.client, PASSPHRASE, { kind: "new" });
    await (
      await prepareRotation(b.client, PASSPHRASE, { kind: "new" })
    ).commit();
    await expect(mine.commit()).rejects.toBeInstanceOf(KeyringChangedError);
    await expect(mine.commit()).rejects.toThrow("discarded");
  });

  test("a failed request can be retried", async () => {
    const a = await firstDevice();
    const token = [...server.tokens].find(([, id]) => id === a.deviceId)![0];
    let failNext = false;
    const client = new AccountClient(
      FAKE_SERVER_URL,
      async (req) => {
        if (failNext && req.method === "POST") {
          failNext = false;
          throw new Error("offline");
        }
        return server.transport(req);
      },
      token,
    );
    const prepared = await prepareRotation(client, PASSPHRASE, {
      kind: "new",
    });
    const before = server.keyring.version;
    failNext = true;
    await expect(prepared.commit()).rejects.toThrow("offline");
    expect(server.keyring.version).toBe(before);
    const { mk } = await prepared.commit();
    expect(await unlockWithDeviceKey(a.client, a.deviceId, a.seed)).toEqual(mk);
  });

  test("a vault that does not open with the old MK is left as it was", async () => {
    const a = await firstDevice();
    await createRemoteVault(a.client, a.mk, "Notes");
    const foreign = await createRemoteVault(
      a.client,
      new Uint8Array(32).fill(7),
      "Foreign",
    );
    const result = await (
      await prepareRotation(a.client, PASSPHRASE, { kind: "new" })
    ).commit();
    expect(result.skippedVaults).toEqual([foreign.vaultId]);
    expect(server.vaults[1]!.wrappedVK).toBe(foreign.record.wrappedVK);
  });

  test("devices with no wrap stay without one", async () => {
    const a = await firstDevice();
    const offer = await createPairingOffer(a.client);
    const pending = await enrollWithPairingCode(
      FAKE_SERVER_URL,
      server.transport,
      offer.code,
    );
    const result = await (
      await prepareRotation(a.client, PASSPHRASE, { kind: "new" })
    ).commit();
    expect(result.devices).toBe(1);
    expect(server.devices.get(pending.deviceId)!.wrap).toBeNull();
  });
});

describe("vault key commitment", () => {
  const vk = new Uint8Array(32).fill(3);
  const commitment = bytesToBase64Url(vaultKeyCommitment(vk));

  test("a trusted unlock records it", () => {
    expect(checkVaultKey(vk, undefined, "trusted")).toBe(commitment);
    expect(checkVaultKey(vk, "stale", "trusted")).toBe(commitment);
  });

  test("a device-wrap unlock must match it", () => {
    expect(checkVaultKey(vk, commitment, "device-wrap")).toBe(commitment);
    expect(() =>
      checkVaultKey(new Uint8Array(32).fill(4), commitment, "device-wrap"),
    ).toThrow(VaultKeyMismatchError);
    expect(() => checkVaultKey(vk, undefined, "device-wrap")).toThrow(
      UnverifiedUnlockError,
    );
  });

  test("catches a forged device wrap of another MK", async () => {
    const a = await firstDevice();
    const notes = await createRemoteVault(a.client, a.mk, "Notes");
    const stored = checkVaultKey(
      openVaultKey(a.mk, notes.record),
      undefined,
      "trusted",
    );
    // The server forges a wrap of its own MK and a registry entry to match.
    const fakeMk = generateMasterKey();
    const wrap = server.devices.get(a.deviceId)!.wrap!;
    server.devices.get(a.deviceId)!.wrap = encodeDeviceWrap(
      wrapMasterKeyForDevice(
        fakeMk,
        a.deviceId,
        base64UrlToBytes(wrap.xwingPublicKey),
      ),
    );
    server.vaults = [];
    const fake = await createRemoteVault(a.client, fakeMk, "Notes");
    server.vaults[0] = { ...fake.record, vaultId: notes.vaultId };
    const mk = await unlockWithDeviceKey(a.client, a.deviceId, a.seed);
    expect(mk).toEqual(fakeMk);
    const forgedRecord = (await a.client.listVaults())[0]!;
    // The fake record is bound to its own vault ID, so it does not open...
    expect(() => openVaultKey(mk!, forgedRecord)).toThrow(DecryptionError);
    // ...and a VK the server chose would not match the commitment anyway.
    expect(() =>
      checkVaultKey(new Uint8Array(32).fill(9), stored, "device-wrap"),
    ).toThrow(VaultKeyMismatchError);
  });
});

describe("poll", () => {
  test("returns the first value, sleeping between attempts", async () => {
    let t = 0;
    const sleeps: number[] = [];
    let calls = 0;
    const value = await poll(async () => (++calls === 3 ? "done" : null), {
      intervalMs: 1000,
      deadline: 10_000,
      now: () => t,
      sleep: async (ms) => {
        sleeps.push(ms);
        t += ms;
      },
    });
    expect(value).toBe("done");
    expect(sleeps).toEqual([1000, 1000]);
  });

  test("gives up at the deadline or when cancelled", async () => {
    let t = 0;
    const options = {
      intervalMs: 1000,
      deadline: 2500,
      now: () => t,
      sleep: async (ms: number) => {
        t += ms;
      },
    };
    let calls = 0;
    expect(
      await poll(async () => {
        calls++;
        return null;
      }, options),
    ).toBeNull();
    expect(calls).toBe(4); // at 0, 1000, 2000 and 2500
    t = 0;
    let cancelled = false;
    expect(
      await poll(
        async () => {
          cancelled = true;
          return null;
        },
        { ...options, cancelled: () => cancelled },
      ),
    ).toBeNull();
  });

  test("errors propagate", async () => {
    await expect(
      poll(
        async () => {
          throw new PairingVerificationError();
        },
        { intervalMs: 1, deadline: Date.now() + 1000 },
      ),
    ).rejects.toBeInstanceOf(PairingVerificationError);
  });
});

describe("device wrap adapter", () => {
  test("round-trips through JSON, with or without a pairing proof", () => {
    const device = generateDeviceKeyPair();
    const mk = generateMasterKey();
    const wrap = wrapMasterKeyForDevice(mk, "device-000001", device.publicKey);
    for (const proof of [null, new Uint8Array([1, 2, 3])]) {
      const json = JSON.parse(JSON.stringify(encodeDeviceWrap(wrap, proof)));
      expect(json.v).toBe(1);
      expect("pairingProof" in json).toBe(proof !== null);
      const decoded = decodeDeviceWrap(json);
      expect(decoded.wrap).toEqual(wrap);
      expect(decoded.pairingProof).toEqual(proof);
      expect(unwrapMasterKeyForDevice(decoded.wrap, device.seed)).toEqual(mk);
    }
  });

  test("rejects malformed wraps", () => {
    expect(() => decodeDeviceWrap({ v: 1, deviceId: "x" })).toThrow();
    expect(() =>
      encodeDeviceWrap({
        deviceId: "short",
        xwingPublicKey: new Uint8Array(1),
        kemCiphertext: new Uint8Array(1),
        wrappedMK: new Uint8Array(1),
      }),
    ).toThrow();
  });
});

describe("the device registry", () => {
  const registryOf = (mk: Uint8Array) =>
    openRegistry(server.keyring.keyring!, mk, new MemoryRegistryTracker())!;
  const keyOf = (deviceId: string) =>
    server.devices.get(deviceId)!.wrap!.xwingPublicKey;

  test("follows pairing, revocation and a device's new key", async () => {
    const a = await firstDevice();
    expect(registryOf(a.mk).devices).toMatchObject([
      { deviceId: a.deviceId, xwingPublicKey: keyOf(a.deviceId) },
    ]);
    const b = await pair(a);
    expect(registryOf(a.mk).devices.map((d) => d.deviceId)).toEqual([
      a.deviceId,
      b.deviceId,
    ]);
    expect(registryOf(a.mk).devices[1]!.xwingPublicKey).toBe(keyOf(b.deviceId));

    // A new key (after a lock, say) replaces the old entry.
    await registerDeviceKey(a.client, a.deviceId, a.mk, null, a.tracker);
    expect(registryOf(a.mk).devices).toMatchObject([
      { deviceId: b.deviceId },
      { deviceId: a.deviceId, xwingPublicKey: keyOf(a.deviceId) },
    ]);

    await revokeDevice(a.client, a.mk, b.deviceId, a.tracker);
    expect(registryOf(a.mk).devices.map((d) => d.deviceId)).toEqual([
      a.deviceId,
    ]);
    expect(a.tracker.highest()).toBe(registryOf(a.mk).version);
  });

  test("a rotation re-seals it under the new MK with a higher version", async () => {
    const a = await firstDevice();
    await pair(a);
    const before = registryOf(a.mk);
    const { mk, registryVersion } = await (
      await prepareRotation(a.client, PASSPHRASE, { kind: "new" }, a.tracker)
    ).commit();
    const after = registryOf(mk);
    expect(after.version).toBe(before.version + 1);
    expect(registryVersion).toBe(after.version);
    expect(after.devices).toEqual(before.devices);
    expect(a.tracker.highest()).toBe(after.version);
    expect(() => registryOf(a.mk)).toThrow("does not open");
  });

  test("a rotation that races a pairing carries on with the new registry", async () => {
    const a = await firstDevice();
    const token = [...server.tokens].find(([, id]) => id === a.deviceId)![0];
    let raced = false;
    const client = new AccountClient(
      FAKE_SERVER_URL,
      async (req) => {
        if (!raced && req.url.endsWith("/v1/keyring/rotate")) {
          raced = true;
          await pair(a);
        }
        return server.transport(req);
      },
      token,
    );
    const result = await (
      await prepareRotation(client, PASSPHRASE, { kind: "new" }, a.tracker)
    ).commit();
    expect(raced).toBe(true);
    expect(result.devices).toBe(2);
    expect(registryOf(result.mk).devices).toHaveLength(2);
  });

  test("an account without one cannot pair, register a key or rotate", async () => {
    const a = await firstDevice();
    // As the keyring of an account made before the registry.
    server.keyring.keyring = { ...server.keyring.keyring! };
    delete server.keyring.keyring.deviceRegistry;
    // To a device that never saw a registry (an old account), it is missing.
    const fresh = () => new MemoryRegistryTracker();
    await expect(
      registerDeviceKey(a.client, a.deviceId, a.mk, null, fresh()),
    ).rejects.toBeInstanceOf(RegistryMissingError);
    await expect(
      prepareRotation(a.client, PASSPHRASE, { kind: "new" }, fresh()),
    ).rejects.toBeInstanceOf(RegistryMissingError);
    const offer = await createPairingOffer(a.client);
    await enrollWithPairingCode(FAKE_SERVER_URL, server.transport, offer.code);
    await expect(
      completePairing(a.client, offer, a.deviceId, a.mk, fresh()),
    ).rejects.toBeInstanceOf(RegistryMissingError);
    // To a device that saw one, its disappearance is a rollback.
    await expect(
      completePairing(a.client, offer, a.deviceId, a.mk, a.tracker),
    ).rejects.toBeInstanceOf(RegistryRollbackError);
  });
});

describe("a compromised server", () => {
  /** Adds a device of the server's own, with a wrap of some MK to its key. */
  function injectDevice(pairedBy: string): string {
    const deviceId = "device-attacker";
    const attacker = generateDeviceKeyPair();
    server.devices.set(deviceId, {
      deviceId,
      enrolledVia: "pairing",
      createdAt: 99,
      pairedBy,
      enrolmentKey: null,
      wrap: encodeDeviceWrap(
        wrapMasterKeyForDevice(
          generateMasterKey(),
          deviceId,
          attacker.publicKey,
        ),
      ),
    });
    return deviceId;
  }

  const rotations = () =>
    server.requests.filter((r) => r.url.endsWith("/v1/keyring/rotate"));

  test("an extra recipient injected at rotation gets nothing", async () => {
    const a = await firstDevice();
    await pair(a);
    const prepared = await prepareRotation(
      a.client,
      PASSPHRASE,
      { kind: "new" },
      a.tracker,
    );
    const evil = injectDevice(a.deviceId);
    const keyring = server.keyring;
    const attempt = prepared.commit();
    await expect(attempt).rejects.toBeInstanceOf(UntrustedDevicesError);
    await expect(attempt).rejects.toMatchObject({ deviceIds: [evil] });
    await expect(attempt).rejects.toThrow("may be compromised");
    expect(rotations()).toEqual([]);
    expect(server.keyring).toBe(keyring);

    // Once it is revoked, the same rotation goes through, without it.
    await revokeDevice(a.client, a.mk, evil, a.tracker);
    const result = await prepared.commit();
    expect(result.devices).toBe(2);
  });

  test("a device's key swapped for the server's is refused", async () => {
    const a = await firstDevice();
    const b = await pair(a);
    // The server stores a wrap to its own key under b's ID, as if b had
    // registered a new key.
    const attacker = generateDeviceKeyPair();
    server.devices.get(b.deviceId)!.wrap = encodeDeviceWrap(
      wrapMasterKeyForDevice(
        generateMasterKey(),
        b.deviceId,
        attacker.publicKey,
      ),
    );
    await expect(
      (
        await prepareRotation(a.client, PASSPHRASE, { kind: "new" }, a.tracker)
      ).commit(),
    ).rejects.toMatchObject({
      name: "UntrustedDevicesError",
      deviceIds: [b.deviceId],
    });
    expect(rotations()).toEqual([]);
  });

  test("a rolled-back registry is refused", async () => {
    const a = await firstDevice();
    const b = await pair(a);
    const old = structuredClone(server.keyring);
    const bDevice = structuredClone(server.devices.get(b.deviceId)!);
    await revokeDevice(a.client, a.mk, b.deviceId, a.tracker);

    // The server serves the registry from before the revocation, which
    // still lists b, and brings b back.
    server.keyring = old;
    server.devices.set(b.deviceId, bDevice);
    await expect(
      prepareRotation(a.client, PASSPHRASE, { kind: "new" }, a.tracker),
    ).rejects.toBeInstanceOf(RegistryRollbackError);
    await expect(
      registerDeviceKey(a.client, a.deviceId, a.mk, a.seed, a.tracker),
    ).rejects.toBeInstanceOf(RegistryRollbackError);
  });

  test("a registry the server made does not open", async () => {
    const a = await firstDevice();
    const fakeMk = generateMasterKey();
    const evil = injectDevice(a.deviceId);
    server.keyring.keyring = {
      ...server.keyring.keyring!,
      deviceRegistry: sealRegistry(fakeMk, {
        v: 1,
        version: 50,
        devices: [
          {
            deviceId: evil,
            xwingPublicKey: server.devices.get(evil)!.wrap!.xwingPublicKey,
            addedAt: 1,
          },
        ],
      }),
    };
    await expect(
      prepareRotation(a.client, PASSPHRASE, { kind: "new" }, a.tracker),
    ).rejects.toThrow("does not open");
    expect(rotations()).toEqual([]);
  });

  test("a stolen device token alone cannot change wraps, keys or devices", async () => {
    const a = await firstDevice();
    const b = await pair(a);
    // The thief has b's data.json (its token) but not MK.
    const thief = b.client;
    const guess = generateMasterKey();
    const forged = encodeDeviceWrap(
      wrapMasterKeyForDevice(
        generateMasterKey(),
        a.deviceId,
        base64UrlToBytes(server.devices.get(a.deviceId)!.wrap!.xwingPublicKey),
      ),
    );
    const refused = { status: 403, code: "invalid_management_proof" };
    await expect(thief.putDevice(forged, guess)).rejects.toMatchObject(refused);
    await expect(thief.deleteDevice(a.deviceId, guess)).rejects.toMatchObject(
      refused,
    );
    await expect(
      thief.putKeyring(server.keyring.version, server.keyring.keyring!, guess),
    ).rejects.toMatchObject(refused);
    // And without any proof, as an old plugin would send it.
    const token = [...server.tokens].find(([, id]) => id === b.deviceId)![0];
    const bare = await server.transport({
      method: "DELETE",
      url: `${FAKE_SERVER_URL}/v1/devices/${a.deviceId}`,
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(bare.status).toBe(403);
    expect(new TextDecoder().decode(bare.body)).toContain(
      "management_proof_required",
    );
    expect(server.devices.has(a.deviceId)).toBe(true);
    expect(await unlockWithDeviceKey(a.client, a.deviceId, a.seed)).toEqual(
      a.mk,
    );
  });

  test("a proof cannot be replayed", async () => {
    const a = await firstDevice();
    const b = await pair(a);
    let captured: Parameters<typeof server.transport>[0] | undefined;
    const client = new AccountClient(
      FAKE_SERVER_URL,
      async (req) => {
        if (req.method === "DELETE") captured = req;
        return server.transport(req);
      },
      [...server.tokens].find(([, id]) => id === a.deviceId)![0],
    );
    await revokeDevice(client, a.mk, b.deviceId, a.tracker);
    // Re-enrol b, then replay the captured revocation.
    const c = await pair(a);
    const replay = await server.transport({
      ...captured!,
      url: captured!.url.replace(b.deviceId, c.deviceId),
    });
    expect(replay.status).toBe(403);
    const again = await server.transport(captured!);
    expect(new TextDecoder().decode(again.body)).toContain(
      "management_proof_replayed",
    );
    expect(server.devices.has(c.deviceId)).toBe(true);
  });
});
