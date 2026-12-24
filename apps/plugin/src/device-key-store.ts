// Remembering an unlock between launches (plan §3.2, §9 question 4).
//
// The device keeps only its X-Wing seed, in Obsidian's secret storage. The
// server holds a device wrap of MK to the matching public key
// (`PUT /v1/devices/:id`), so the device unlocks by fetching the wrap and
// decapsulating it (devices.ts). A revoked device's wrap is deleted, and an MK
// rotation rewraps the remaining ones.
//
// Rules: the seed is written only when "remember unlock" is on and secret
// storage exists. Locking, or turning the setting off, clears it. Neither the
// seed nor MK is ever written to data.json or IndexedDB as a fallback: without
// secret storage the plugin asks for the passphrase on every launch.
//
// Before device wraps, the plugin kept MK itself in secret storage under
// another ID. `loadLegacyMasterKey` reads that once, so an existing install
// can move over without the passphrase, and `clearLegacyMasterKey` removes it.

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { KEY_LENGTH, XWING_SEED_LENGTH } from "@privatesync/crypto";
import { base64UrlToBytes, bytesToBase64Url } from "@privatesync/protocol";

export interface DeviceKeyStore {
  /** Whether this device can remember an unlock at all. */
  readonly available: boolean;
  /** The device's X-Wing seed, or `null`. */
  load(): Promise<Uint8Array | null>;
  save(seed: Uint8Array): Promise<void>;
  clear(): Promise<void>;
  /** MK as an older version of the plugin stored it, or `null`. */
  loadLegacyMasterKey(): Promise<Uint8Array | null>;
  clearLegacyMasterKey(): Promise<void>;
}

/** The part of Obsidian's `SecretStorage` (1.11.4+) this module uses. */
export interface SecretStorageLike {
  getSecret(id: string): string | null;
  setSecret(id: string, secret: string): void;
}

/** `app.secretStorage` if this Obsidian version has a usable one. */
export function detectSecretStorage(app: unknown): SecretStorageLike | null {
  const s = (app as { secretStorage?: Partial<SecretStorageLike> } | null)
    ?.secretStorage;
  return s &&
    typeof s.getSecret === "function" &&
    typeof s.setSecret === "function"
    ? (s as SecretStorageLike)
    : null;
}

/**
 * A secret's ID: it names the server and this vault instance's device
 * enrolment, so two vaults or two servers never share a slot. Secret IDs must
 * be lower-case alphanumerics and dashes.
 */
function secretId(prefix: string, serverUrl: string, deviceId: string) {
  const digest = sha256(new TextEncoder().encode(`${serverUrl}\n${deviceId}`));
  return `${prefix}-${bytesToHex(digest).slice(0, 32)}`;
}

/** Where the device's X-Wing seed is kept. */
export function deviceKeySecretId(serverUrl: string, deviceId: string): string {
  return secretId("r2os-dk", serverUrl, deviceId);
}

/** Where older versions kept MK. */
export function legacyMasterKeySecretId(
  serverUrl: string,
  deviceId: string,
): string {
  return secretId("r2os-mk", serverUrl, deviceId);
}

/** Keeps the seed in Obsidian's secret storage, or nothing if there is none. */
export class SecretStorageDeviceKeyStore implements DeviceKeyStore {
  private readonly seedId: string;
  private readonly legacyId: string;

  constructor(
    private readonly storage: SecretStorageLike | null,
    serverUrl: string,
    deviceId: string,
  ) {
    this.seedId = deviceKeySecretId(serverUrl, deviceId);
    this.legacyId = legacyMasterKeySecretId(serverUrl, deviceId);
  }

  get available(): boolean {
    return this.storage !== null;
  }

  load(): Promise<Uint8Array | null> {
    return Promise.resolve(this.read(this.seedId, XWING_SEED_LENGTH));
  }

  async save(seed: Uint8Array): Promise<void> {
    this.storage?.setSecret(this.seedId, bytesToBase64Url(seed));
  }

  async clear(): Promise<void> {
    this.erase(this.seedId);
  }

  loadLegacyMasterKey(): Promise<Uint8Array | null> {
    return Promise.resolve(this.read(this.legacyId, KEY_LENGTH));
  }

  async clearLegacyMasterKey(): Promise<void> {
    this.erase(this.legacyId);
  }

  private read(id: string, length: number): Uint8Array | null {
    const value = this.storage?.getSecret(id);
    if (!value) return null;
    try {
      const bytes = base64UrlToBytes(value);
      return bytes.length === length ? bytes : null;
    } catch {
      return null;
    }
  }

  /** SecretStorage has no delete; an empty value counts as none. */
  private erase(id: string): void {
    if (this.storage?.getSecret(id)) this.storage.setSecret(id, "");
  }
}
