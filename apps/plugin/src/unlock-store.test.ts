import { expect, test } from "bun:test";
import {
  detectSecretStorage,
  SecretStorageUnlockStore,
  unlockSecretId,
} from "./unlock-store.ts";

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

test("detects secret storage only when it has the methods", () => {
  const s = new FakeSecrets();
  expect(detectSecretStorage({ secretStorage: s })).toBe(s);
  expect(detectSecretStorage({})).toBeNull();
  expect(detectSecretStorage({ secretStorage: { getSecret() {} } })).toBeNull();
  expect(detectSecretStorage(null)).toBeNull();
});

test("the secret ID is valid and differs per server and device", () => {
  const a = unlockSecretId("https://a.test", "device-000001");
  expect(a).toMatch(/^r2os-mk-[0-9a-f]{32}$/);
  expect(unlockSecretId("https://b.test", "device-000001")).not.toBe(a);
  expect(unlockSecretId("https://a.test", "device-000002")).not.toBe(a);
  expect(unlockSecretId("https://a.test", "device-000001")).toBe(a);
});

test("saves, loads and clears the key", async () => {
  const secrets = new FakeSecrets();
  const id = unlockSecretId("https://a.test", "device-000001");
  const store = new SecretStorageUnlockStore(secrets, id);
  expect(store.available).toBe(true);
  expect(await store.load()).toBeNull();
  const mk = new Uint8Array(32).fill(9);
  await store.save(mk);
  expect(await store.load()).toEqual(mk);
  await store.clear();
  expect(await store.load()).toBeNull();
  expect(secrets.getSecret(id)).toBe("");
});

test("ignores a corrupt or wrong-length secret", async () => {
  const secrets = new FakeSecrets();
  const store = new SecretStorageUnlockStore(secrets, "r2os-mk-x");
  secrets.setSecret("r2os-mk-x", "!!!");
  expect(await store.load()).toBeNull();
  secrets.setSecret("r2os-mk-x", "AAAA");
  expect(await store.load()).toBeNull();
});

test("without secret storage it stores nothing", async () => {
  const store = new SecretStorageUnlockStore(null, "r2os-mk-x");
  expect(store.available).toBe(false);
  await store.save(new Uint8Array(32));
  expect(await store.load()).toBeNull();
  await store.clear();
});
