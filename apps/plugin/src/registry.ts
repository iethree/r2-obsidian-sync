// The device registry (plan §3.2): the devices the account's own devices have
// authorised to hold a wrap of MK, sealed under a key derived from MK and kept
// in the keyring. No Obsidian dependency; registry.test.ts and devices.test.ts
// run it against a fake server, a malicious one included.
//
// The Worker's device list cannot be trusted on its own: a compromised Worker
// could list a key of its own as one more device, and a rotation would wrap
// the new MK to it. So every wrap of MK to another device's key uses the key
// in the registry, and a Worker list with a wrapped device the registry does
// not have is refused. Only an MK holder can change the registry, so the
// Worker cannot add itself. Its `version` only goes up, and each device
// remembers the highest it has seen (`RegistryTracker`), so a Worker that
// serves an older registry (one that still lists a revoked device, say) is
// caught.
//
// Accounts made before the registry have none. The first unlock after the
// update lists the devices that have a wrap and asks the user to confirm
// them (trust on first use); `createRegistry` then stores the confirmed ones.

import {
  DecryptionError,
  deriveManagementKey,
  openDeviceRegistry,
  sealDeviceRegistry,
} from "@privatesync/crypto";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  type DeviceInfo,
  DeviceRegistry,
  type DeviceRegistryEntry,
  FORMAT_VERSION,
  type Keyring,
} from "@privatesync/protocol";
import { type AccountClient, NoAccountError } from "./account.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ------------------------------------------------------------------- errors

/** The account has no device registry yet: its devices need confirming. */
export class RegistryMissingError extends Error {
  constructor() {
    super(
      "This account's devices have not been confirmed yet. Open Settings > PrivateSync > Devices and confirm them first.",
    );
    this.name = "RegistryMissingError";
  }
}

/** The server served an older registry than this device has seen. */
export class RegistryRollbackError extends Error {
  constructor(
    readonly version: number,
    readonly highest: number,
  ) {
    super(
      `The server returned an older list of your devices (version ${version}) than this device has seen (version ${highest}). The server may be compromised. Do not pair, revoke or rotate until you know why.`,
    );
    this.name = "RegistryRollbackError";
  }
}

/** The registry does not open with this MK. */
export class RegistryUnreadableError extends Error {
  constructor() {
    super(
      "This device's key does not open the account's list of devices. If the master key was rotated on another device, lock and unlock with your passphrase. Otherwise the server may be compromised.",
    );
    this.name = "RegistryUnreadableError";
  }
}

/**
 * The server lists devices with a wrap of MK that the registry does not
 * authorise (or under another key). They are left out of every wrap.
 */
export class UntrustedDevicesError extends Error {
  constructor(readonly deviceIds: string[]) {
    super(
      `The server lists ${deviceIds.length === 1 ? "a device" : "devices"} that none of your devices authorised: ${deviceIds.join(", ")}. The server may be compromised. Nothing was sent. Revoke ${deviceIds.length === 1 ? "it" : "them"} in Settings > Devices, or if ${deviceIds.length === 1 ? "it is" : "they are"} yours, unlock ${deviceIds.length === 1 ? "it" : "each"} with the passphrase so ${deviceIds.length === 1 ? "it registers" : "they register"} again.`,
    );
    this.name = "UntrustedDevicesError";
  }
}

/** The Worker is from before management proofs and the device registry. */
export class ServerOutdatedError extends Error {
  constructor() {
    super(
      "Your PrivateSync server is out of date. Deploy the current Worker, then try again.",
    );
    this.name = "ServerOutdatedError";
  }
}

// ------------------------------------------------------------------ tracker

/**
 * The highest registry version this device has seen. Not secret; the plugin
 * keeps it in data.json.
 */
export interface RegistryTracker {
  highest(): number;
  /** Called with every version read or written; keeps the highest. */
  record(version: number): void | Promise<void>;
}

/** A tracker that lives in memory, for tests and one-off calls. */
export class MemoryRegistryTracker implements RegistryTracker {
  constructor(private value = 0) {}
  highest(): number {
    return this.value;
  }
  record(version: number): void {
    this.value = Math.max(this.value, version);
  }
}

// ---------------------------------------------------------------- sealing

/** Seals a registry under MK, as the keyring's `deviceRegistry` holds it. */
export function sealRegistry(mk: Uint8Array, registry: DeviceRegistry): string {
  const plaintext = encoder.encode(
    JSON.stringify(DeviceRegistry.parse(registry)),
  );
  return bytesToBase64Url(sealDeviceRegistry(mk, plaintext));
}

/**
 * Opens and checks the keyring's registry. `null` if it has none and this
 * device has never seen one. Throws
 * {@link RegistryUnreadableError} if it does not open with `mk` or is
 * malformed, and {@link RegistryRollbackError} if its version is below the
 * tracker's.
 */
export function openRegistry(
  keyring: Keyring,
  mk: Uint8Array,
  tracker: RegistryTracker,
): DeviceRegistry | null {
  if (!keyring.deviceRegistry) {
    // Once this device has seen a registry, the server dropping it would
    // re-open trust on first use, so it counts as a rollback.
    const highest = tracker.highest();
    if (highest > 0) throw new RegistryRollbackError(0, highest);
    return null;
  }
  let registry: DeviceRegistry;
  try {
    const plaintext = openDeviceRegistry(
      mk,
      base64UrlToBytes(keyring.deviceRegistry),
    );
    registry = DeviceRegistry.parse(JSON.parse(decoder.decode(plaintext)));
  } catch (e) {
    if (e instanceof DecryptionError || e instanceof SyntaxError) {
      throw new RegistryUnreadableError();
    }
    if (e instanceof Error && e.name === "ZodError") {
      throw new RegistryUnreadableError();
    }
    throw e;
  }
  const highest = tracker.highest();
  if (registry.version < highest) {
    throw new RegistryRollbackError(registry.version, highest);
  }
  return registry;
}

// ------------------------------------------------------------------ reading

/**
 * True if the server is from before the registry. Throws
 * {@link RegistryRollbackError} if this device has seen a registry: a server
 * that claims to be old after that is not trusted.
 */
function outdated(
  managementKeySet: boolean | undefined,
  tracker: RegistryTracker,
): boolean {
  if (managementKeySet !== undefined) return false;
  const highest = tracker.highest();
  if (highest > 0) throw new RegistryRollbackError(0, highest);
  return true;
}

/** The registry with the keyring it came from. */
export interface OpenedRegistry {
  registry: DeviceRegistry;
  keyring: Keyring;
  /** The keyring version that was read. */
  keyringVersion: number;
}

/**
 * Reads the keyring and opens its registry, recording its version. Throws
 * {@link ServerOutdatedError}, {@link NoAccountError},
 * {@link RegistryMissingError}, or what {@link openRegistry} throws.
 */
export async function readRegistry(
  client: AccountClient,
  mk: Uint8Array,
  tracker: RegistryTracker,
): Promise<OpenedRegistry> {
  const { version, keyring, managementKeySet } = await client.getKeyring();
  if (outdated(managementKeySet, tracker)) throw new ServerOutdatedError();
  if (!keyring) throw new NoAccountError();
  const registry = openRegistry(keyring, mk, tracker);
  if (!registry) throw new RegistryMissingError();
  await tracker.record(registry.version);
  return { registry, keyring, keyringVersion: version };
}

/**
 * The devices the server lists with a wrap of MK that the registry does not
 * authorise under the same public key. Empty if the two agree.
 */
export function untrustedDevices(
  devices: readonly DeviceInfo[],
  registry: DeviceRegistry,
): string[] {
  const keys = new Map(
    registry.devices.map((d) => [d.deviceId, d.xwingPublicKey]),
  );
  return devices
    .filter(
      (d) =>
        d.hasWrap &&
        (!d.xwingPublicKey || keys.get(d.deviceId) !== d.xwingPublicKey),
    )
    .map((d) => d.deviceId);
}

// ----------------------------------------------------------------- writing

/** How many times a registry write re-reads the keyring after a 409. */
const UPDATE_ATTEMPTS = 4;

/**
 * Changes the registry with a keyring write conditional on its version,
 * re-reading and retrying on a 409. `change` gets the current entries and
 * returns the new ones, or `null` if nothing needs to change. Returns the
 * registry as stored.
 */
export async function updateRegistry(
  client: AccountClient,
  mk: Uint8Array,
  tracker: RegistryTracker,
  change: (devices: DeviceRegistryEntry[]) => DeviceRegistryEntry[] | null,
): Promise<DeviceRegistry> {
  const managementKey = deriveManagementKey(mk);
  try {
    for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
      const { registry, keyring, keyringVersion } = await readRegistry(
        client,
        mk,
        tracker,
      );
      const devices = change(registry.devices.map((d) => ({ ...d })));
      if (!devices) return registry;
      const next: DeviceRegistry = {
        v: FORMAT_VERSION,
        version: registry.version + 1,
        devices,
      };
      const result = await client.putKeyring(
        keyringVersion,
        { ...keyring, deviceRegistry: sealRegistry(mk, next) },
        managementKey,
      );
      if (result.ok) {
        await tracker.record(next.version);
        return next;
      }
    }
  } finally {
    managementKey.fill(0);
  }
  throw new Error("The account's keys kept changing. Try again.");
}

/** A change that authorises `publicKey` for `deviceId`, replacing any old key. */
export function authorise(
  deviceId: string,
  publicKey: Uint8Array,
  now: number = Date.now(),
): (devices: DeviceRegistryEntry[]) => DeviceRegistryEntry[] | null {
  const key = bytesToBase64Url(publicKey);
  return (devices) => {
    const existing = devices.find((d) => d.deviceId === deviceId);
    if (existing?.xwingPublicKey === key) return null;
    return [
      ...devices.filter((d) => d.deviceId !== deviceId),
      { deviceId, xwingPublicKey: key, addedAt: now },
    ];
  };
}

/** A change that removes `deviceId`. */
export function deauthorise(
  deviceId: string,
): (devices: DeviceRegistryEntry[]) => DeviceRegistryEntry[] | null {
  return (devices) =>
    devices.some((d) => d.deviceId === deviceId)
      ? devices.filter((d) => d.deviceId !== deviceId)
      : null;
}

// --------------------------------------------------------------- migration

/** What the account's registry looks like to a device that holds MK. */
export type RegistryStatus =
  /** The registry, and the listed devices it does not authorise. */
  | { kind: "ok"; registry: DeviceRegistry; untrusted: string[] }
  /**
   * No registry yet. `devices` are the ones the server lists with a wrap:
   * the user confirms them before {@link createRegistry} stores them.
   */
  | { kind: "missing"; devices: DeviceInfo[] }
  /** The Worker is from before the registry. */
  | { kind: "outdated" };

/** Reads the registry and the device list and compares them. */
export async function registryStatus(
  client: AccountClient,
  mk: Uint8Array,
  tracker: RegistryTracker,
): Promise<RegistryStatus> {
  const [{ keyring, managementKeySet }, devices] = await Promise.all([
    client.getKeyring(),
    client.listDevices(),
  ]);
  if (outdated(managementKeySet, tracker)) return { kind: "outdated" };
  if (!keyring) throw new NoAccountError();
  const registry = openRegistry(keyring, mk, tracker);
  if (!registry) {
    return {
      kind: "missing",
      devices: devices.filter((d) => d.hasWrap && d.xwingPublicKey),
    };
  }
  await tracker.record(registry.version);
  return {
    kind: "ok",
    registry,
    untrusted: untrustedDevices(devices, registry),
  };
}

/**
 * Creates the registry of an account that has none, authorising the devices
 * the user confirmed (each with the public key the server listed for it),
 * and sets the account's management key in the same keyring write. If
 * another device created a registry meanwhile, that one is kept and
 * returned. Throws {@link ServerOutdatedError} on an old Worker.
 */
export async function createRegistry(
  client: AccountClient,
  mk: Uint8Array,
  tracker: RegistryTracker,
  confirmed: readonly Pick<DeviceInfo, "deviceId" | "xwingPublicKey">[],
  now: number = Date.now(),
): Promise<DeviceRegistry> {
  const registry: DeviceRegistry = {
    v: FORMAT_VERSION,
    version: 1,
    devices: confirmed
      .filter((d) => d.xwingPublicKey)
      .map((d) => ({
        deviceId: d.deviceId,
        xwingPublicKey: d.xwingPublicKey!,
        addedAt: now,
      })),
  };
  const managementKey = deriveManagementKey(mk);
  try {
    for (let attempt = 0; attempt < UPDATE_ATTEMPTS; attempt++) {
      const { version, keyring, managementKeySet } = await client.getKeyring();
      if (outdated(managementKeySet, tracker)) throw new ServerOutdatedError();
      if (!keyring) throw new NoAccountError();
      const existing = openRegistry(keyring, mk, tracker);
      if (existing) {
        await tracker.record(existing.version);
        return existing;
      }
      const result = await client.putKeyring(
        version,
        { ...keyring, deviceRegistry: sealRegistry(mk, registry) },
        managementKey,
      );
      if (result.ok) {
        await tracker.record(registry.version);
        return registry;
      }
    }
  } finally {
    managementKey.fill(0);
  }
  throw new Error("The account's keys kept changing. Try again.");
}
