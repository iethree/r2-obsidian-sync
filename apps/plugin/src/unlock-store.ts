// Remembering an unlock between launches (plan §3.2, §9 question 4).
//
// TEMPORARY DESIGN: this stores the master key itself in Obsidian's secret
// storage. The device pairing card replaces it with the plan's design: an
// X-Wing device key pair whose seed lives in secret storage, and a device wrap
// of MK on the server (`PUT /v1/devices/:id`). That is why the plugin only
// sees the `UnlockStore` interface.
//
// Rules: the secret is written only when "remember unlock" is on and secret
// storage exists. Locking, or turning the setting off, clears it. MK is never
// written to data.json or IndexedDB as a fallback: without secret storage the
// plugin asks for the passphrase on every launch.

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { KEY_LENGTH } from "@r2os/crypto";
import { base64UrlToBytes, bytesToBase64Url } from "@r2os/protocol";

export interface UnlockStore {
  /** Whether this device can remember an unlock at all. */
  readonly available: boolean;
  /** The remembered master key, or `null`. */
  load(): Promise<Uint8Array | null>;
  save(mk: Uint8Array): Promise<void>;
  clear(): Promise<void>;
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
 * The secret's ID: it names the server and this vault instance's device
 * enrolment, so two vaults or two servers never share a slot. Secret IDs must
 * be lower-case alphanumerics and dashes.
 */
export function unlockSecretId(serverUrl: string, deviceId: string): string {
  const digest = sha256(new TextEncoder().encode(`${serverUrl}\n${deviceId}`));
  return `r2os-mk-${bytesToHex(digest).slice(0, 32)}`;
}

/** Keeps MK in Obsidian's secret storage, or nothing if there is none. */
export class SecretStorageUnlockStore implements UnlockStore {
  constructor(
    private readonly storage: SecretStorageLike | null,
    private readonly id: string,
  ) {}

  get available(): boolean {
    return this.storage !== null;
  }

  async load(): Promise<Uint8Array | null> {
    const value = this.storage?.getSecret(this.id);
    if (!value) return null;
    try {
      const mk = base64UrlToBytes(value);
      return mk.length === KEY_LENGTH ? mk : null;
    } catch {
      return null;
    }
  }

  async save(mk: Uint8Array): Promise<void> {
    this.storage?.setSecret(this.id, bytesToBase64Url(mk));
  }

  /** SecretStorage has no delete; an empty value counts as none. */
  async clear(): Promise<void> {
    if (this.storage?.getSecret(this.id)) this.storage.setSecret(this.id, "");
  }
}
