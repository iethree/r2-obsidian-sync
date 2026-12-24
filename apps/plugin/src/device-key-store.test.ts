import { expect, test } from "bun:test";
import {
  detectSecretStorage,
  deviceKeySecretId,
  legacyMasterKeySecretId,
  SecretStorageDeviceKeyStore,
} from "./device-key-store.ts";

class FakeSecrets {
  map = new Map<string, string>();
  getSecret(id: string) {
    return this.map.get(id) ?? null;
  }
  setSecret(id: string, value: string) {
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error("invalid id");
    this.map.set(id, value);
  }
}

const SERVER = "https://a.test";
const DEVICE = "device-000001";

test("detects secret storage only when it has the methods", () => {
  const s = new FakeSecrets();
  expect(detectSecretStorage({ secretStorage: s })).toBe(s);
  expect(detectSecretStorage({})).toBeNull();
  expect(detectSecretStorage({ secretStorage: { getSecret() {} } })).toBeNull();
  expect(detectSecretStorage(null)).toBeNull();
});

test("secret IDs are valid and differ per server, device and purpose", () => {
  const a = deviceKeySecretId(SERVER, DEVICE);
  expect(a).toMatch(/^r2os-dk-[0-9a-f]{32}$/);
  expect(deviceKeySecretId("https://b.test", DEVICE)).not.toBe(a);
  expect(deviceKeySecretId(SERVER, "device-000002")).not.toBe(a);
  expect(deviceKeySecretId(SERVER, DEVICE)).toBe(a);
  expect(legacyMasterKeySecretId(SERVER, DEVICE)).toMatch(
    /^r2os-mk-[0-9a-f]{32}$/,
  );
});

test("saves, loads and clears the seed", async () => {
  const secrets = new FakeSecrets();
  const store = new SecretStorageDeviceKeyStore(secrets, SERVER, DEVICE);
  expect(store.available).toBe(true);
  expect(await store.load()).toBeNull();
  const seed = new Uint8Array(32).fill(9);
  await store.save(seed);
  expect(await store.load()).toEqual(seed);
  await store.clear();
  expect(await store.load()).toBeNull();
  expect(secrets.getSecret(deviceKeySecretId(SERVER, DEVICE))).toBe("");
});

test("reads and clears an MK stored by the old method", async () => {
  const secrets = new FakeSecrets();
  const legacyId = legacyMasterKeySecretId(SERVER, DEVICE);
  secrets.setSecret(legacyId, "CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk");
  const store = new SecretStorageDeviceKeyStore(secrets, SERVER, DEVICE);
  expect(await store.loadLegacyMasterKey()).toEqual(new Uint8Array(32).fill(9));
  // The legacy MK is not mistaken for a seed, and clearing the seed keeps it.
  expect(await store.load()).toBeNull();
  await store.clearLegacyMasterKey();
  expect(await store.loadLegacyMasterKey()).toBeNull();
  expect(secrets.getSecret(legacyId)).toBe("");
});

test("ignores a corrupt or wrong-length secret", async () => {
  const secrets = new FakeSecrets();
  const store = new SecretStorageDeviceKeyStore(secrets, SERVER, DEVICE);
  const id = deviceKeySecretId(SERVER, DEVICE);
  secrets.setSecret(id, "!!!");
  expect(await store.load()).toBeNull();
  secrets.setSecret(id, "AAAA");
  expect(await store.load()).toBeNull();
});

test("without secret storage it stores nothing", async () => {
  const store = new SecretStorageDeviceKeyStore(null, SERVER, DEVICE);
  expect(store.available).toBe(false);
  await store.save(new Uint8Array(32));
  expect(await store.load()).toBeNull();
  expect(await store.loadLegacyMasterKey()).toBeNull();
  await store.clear();
  await store.clearLegacyMasterKey();
});
