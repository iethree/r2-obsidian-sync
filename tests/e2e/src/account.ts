// The account side of setup (plan §3.2, §6.1), done the way the plugin does
// it, with the plugin's own code (apps/plugin/src/account.ts and devices.ts)
// over the Worker's real routes: enrolment with the admin secret, the
// passphrase keyring, each device's X-Wing wrap of MK, authenticated pairing,
// the device registry and management proofs, and the vault registry with
// wrapped vault keys and encrypted names.

import {
  deriveVaultSubkeys,
  newKdfParams,
  type VaultSubkeys,
} from "@privatesync/crypto";
import {
  AccountClient,
  createAccount as createAccountKeyring,
  createRemoteVault,
  listRemoteVaults,
  openVaultKey,
  type RemoteVault,
} from "../../../apps/plugin/src/account.ts";
import {
  completePairing,
  createPairingOffer,
  enrollWithPairingCode,
  receivePairedKey,
  registerDeviceKey,
  unlockWithDeviceKey,
} from "../../../apps/plugin/src/devices.ts";
import { MemoryRegistryTracker } from "../../../apps/plugin/src/registry.ts";
import { ADMIN_SECRET, BASE_URL, type InProcessWorker } from "./worker.ts";

export { AccountClient };

/** Argon2id cost for tests: valid, but cheap enough to run many times. */
export const TEST_KDF_COST = { m: 1024, t: 1, p: 1 };

/** The plugin's account client for the in-process Worker. */
export function accountClient(
  worker: InProcessWorker,
  token: string | null = null,
): AccountClient {
  return new AccountClient(BASE_URL, worker.transport(), token);
}

/** An enrolled, unlocked device: what the plugin keeps after setup. */
export interface EnrolledDevice {
  deviceId: string;
  deviceToken: string;
  /** The device's X-Wing seed; it never leaves the device. */
  seed: Uint8Array;
  mk: Uint8Array;
  client: AccountClient;
  /** The highest device registry version it has seen (its data.json). */
  tracker: MemoryRegistryTracker;
}

/**
 * The first device: enrols with the admin secret, creates MK and the
 * keyring (passphrase and recovery key), and wraps MK to its own X-Wing key.
 */
export async function createAccount(
  worker: InProcessWorker,
  passphrase: string,
): Promise<EnrolledDevice & { recoveryKey: string }> {
  const { deviceId, deviceToken } = await accountClient(worker).enroll({
    kind: "admin",
    adminSecret: ADMIN_SECRET,
  });
  const client = accountClient(worker, deviceToken);
  const { mk, recoveryKey } = await createAccountKeyring(
    client,
    passphrase,
    newKdfParams(TEST_KDF_COST),
  );
  const tracker = new MemoryRegistryTracker();
  const seed = await registerDeviceKey(client, deviceId, mk, null, tracker);
  // Unlock again from the stored wrap, as the device does on its next start.
  const unlocked = await unlockWithDeviceKey(client, deviceId, seed);
  if (!unlocked) throw new Error("the device wrap was not stored");
  return {
    deviceId,
    deviceToken,
    seed,
    mk: unlocked,
    client,
    recoveryKey,
    tracker,
  };
}

/**
 * A later device, paired with `existing` and no passphrase: `existing` shows
 * a code, the new device enrols with it and its X-Wing key, `existing` wraps
 * MK to that key, and the new device unwraps it. Each side checks the other's
 * pairing proof. Returns the new device and the fingerprint both showed.
 */
export async function pairDevice(
  worker: InProcessWorker,
  existing: EnrolledDevice,
): Promise<EnrolledDevice & { fingerprint: string }> {
  const offer = await createPairingOffer(existing.client);
  const enrolment = await enrollWithPairingCode(
    BASE_URL,
    worker.transport(),
    offer.code,
  );
  const client = accountClient(worker, enrolment.deviceToken);
  const paired = await completePairing(
    existing.client,
    offer,
    existing.deviceId,
    existing.mk,
    existing.tracker,
  );
  if (paired?.deviceId !== enrolment.deviceId) {
    throw new Error("the existing device did not find the new one");
  }
  if (paired.fingerprint !== enrolment.fingerprint) {
    throw new Error("the fingerprints differ");
  }
  const mk = await receivePairedKey(client, enrolment);
  if (!mk) throw new Error("no wrap for the new device");
  return {
    deviceId: enrolment.deviceId,
    deviceToken: enrolment.deviceToken,
    seed: enrolment.seed,
    mk,
    client,
    fingerprint: enrolment.fingerprint,
    tracker: new MemoryRegistryTracker(),
  };
}

/** A remote vault as a device sees it once unlocked. */
export interface OpenVault {
  vaultId: string;
  name: string;
  keys: VaultSubkeys;
}

function open(device: EnrolledDevice, vault: RemoteVault): OpenVault {
  return {
    vaultId: vault.vaultId,
    name: vault.name,
    keys: deriveVaultSubkeys(openVaultKey(device.mk, vault.record)),
  };
}

/** Creates a vault: a fresh VK wrapped under MK, and the name under k_meta. */
export async function createVault(
  device: EnrolledDevice,
  name: string,
): Promise<OpenVault> {
  return open(device, await createRemoteVault(device.client, device.mk, name));
}

/** Finds a vault by name in the registry and unwraps its key. */
export async function openVault(
  device: EnrolledDevice,
  name: string,
): Promise<OpenVault> {
  const found = (await listRemoteVaults(device.client, device.mk)).find(
    (v) => v.name === name,
  );
  if (!found) throw new Error(`no vault named ${name}`);
  return open(device, found);
}
