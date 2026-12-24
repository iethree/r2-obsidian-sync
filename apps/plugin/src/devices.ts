// Device keys, pairing, revocation and master key rotation (plan §3.2). No
// Obsidian dependency: the settings section and modals in ui/ drive these
// functions, and devices.test.ts runs them against a fake server.
//
// - Device key: each device has an X-Wing key pair. It keeps the seed in
//   secret storage (device-key-store.ts); the server keeps a wrap of MK to
//   the public key. Unlocking fetches the wrap and decapsulates it.
// - Pairing: an existing device shows a code (pairing.ts in @privatesync/crypto).
//   The new device enrols with it and its public key, the existing device
//   checks the key's proof and stores a wrap with a proof of its own, and
//   the new device checks that proof before it trusts the MK inside.
// - Rotation, after a revocation: a new MK, then the keyring, every device
//   wrap and every vault's wrappedVK are replaced in one request. Vault keys
//   stay the same, so no data is re-encrypted.
// - The server could forge a device wrap of some other MK, since it knows the
//   public key. So a device that unlocks from its wrap checks the vault key
//   it gets against a commitment it stored when it got that key from a
//   source the server cannot forge (see checkVaultKey).

import {
  DecryptionError,
  derivePairingKey,
  formatPairingCode,
  formatRecoveryKey,
  generateDeviceKeyPair,
  generateMasterKey,
  generatePairingSecret,
  generateRecoveryKey,
  type PassphraseWrap,
  pairingDeviceProof,
  pairingFingerprint,
  pairingWrapProof,
  parsePairingCode,
  parseRecoveryKey,
  rewrapMasterKeyWithPassphrase,
  unwrapMasterKeyForDevice,
  unwrapMasterKeyWithRecoveryKey,
  vaultKeyCommitment,
  verifyPairingDeviceProof,
  verifyPairingWrapProof,
  wrapMasterKeyForDevice,
  wrapMasterKeyWithRecoveryKey,
  wrapVaultKey,
  XWING_PUBLIC_KEY_LENGTH,
  xwingPublicKey,
} from "@privatesync/crypto";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  type DeviceInfo,
  type EnrollResponse,
  type RotateKeyringRequest,
} from "@privatesync/protocol";
import {
  AccountClient,
  NoAccountError,
  openVaultKey,
  WrongPassphraseError,
} from "./account.ts";
import {
  decodeDeviceWrap,
  decodeKeyring,
  encodeDeviceWrap,
  encodeKeyring,
} from "./keyring.ts";
import type { HttpTransport } from "./sync/http-api.ts";

// --------------------------------------------------------------- device key

/**
 * Wraps MK to this device's X-Wing key and stores the wrap. Uses `seed` if
 * given, otherwise makes a new key pair. Returns the seed, for the caller to
 * keep in secret storage.
 */
export async function registerDeviceKey(
  client: AccountClient,
  deviceId: string,
  mk: Uint8Array,
  seed?: Uint8Array | null,
): Promise<Uint8Array> {
  const pair = seed
    ? { seed, publicKey: xwingPublicKey(seed) }
    : generateDeviceKeyPair();
  await client.putDevice(
    encodeDeviceWrap(wrapMasterKeyForDevice(mk, deviceId, pair.publicKey)),
  );
  return pair.seed;
}

/**
 * MK from this device's wrap. `null` if the server has no wrap for it.
 * Throws `DecryptionError` if the wrap is for another key or does not open.
 * The result is only as trustworthy as the server: check it with
 * {@link checkVaultKey} before using it.
 */
export async function unlockWithDeviceKey(
  client: AccountClient,
  deviceId: string,
  seed: Uint8Array,
): Promise<Uint8Array | null> {
  const stored = await client.getDevice(deviceId);
  if (!stored) return null;
  const { wrap } = decodeDeviceWrap(stored);
  if (wrap.deviceId !== deviceId) throw new DecryptionError();
  return unwrapMasterKeyForDevice(wrap, seed);
}

// ------------------------------------------------------ vault key commitment

/** How MK was obtained, which decides how far the vault key is trusted. */
export type UnlockSource =
  /** Passphrase, recovery key, a new account or authenticated pairing. */
  | "trusted"
  /** This device's wrap from the server, which the server could forge. */
  | "device-wrap";

/** The device-wrap unlock gave a vault key other than the one on record. */
export class VaultKeyMismatchError extends Error {
  constructor() {
    super(
      "The key this device got from the server does not match the vault's key on record. The server may be compromised. Unlock with your passphrase, and do not trust this server until you know why.",
    );
    this.name = "VaultKeyMismatchError";
  }
}

/** The device-wrap unlock has no commitment to check against yet. */
export class UnverifiedUnlockError extends Error {
  constructor() {
    super("Unlock with your passphrase once on this device.");
    this.name = "UnverifiedUnlockError";
  }
}

/**
 * Checks a vault key against the stored commitment (base64url of
 * HKDF(VK, "r2os/v1/vk-commit")) and returns the commitment to store. A
 * trusted unlock records the key's commitment. A device-wrap unlock must
 * match the stored one: it throws {@link VaultKeyMismatchError} if it does
 * not, and {@link UnverifiedUnlockError} if there is none yet.
 */
export function checkVaultKey(
  vk: Uint8Array,
  stored: string | undefined,
  source: UnlockSource,
): string {
  const commitment = bytesToBase64Url(vaultKeyCommitment(vk));
  if (source === "device-wrap") {
    if (!stored) throw new UnverifiedUnlockError();
    if (stored !== commitment) throw new VaultKeyMismatchError();
  }
  return commitment;
}

// ------------------------------------------------------------------ polling

export interface PollOptions {
  intervalMs: number;
  /** Gives up at this time (ms since the epoch). */
  deadline: number;
  /** Stops early once this returns true, for example when a modal closes. */
  cancelled?: () => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Calls `attempt` until it returns a value, the deadline passes or the poll
 * is cancelled. Returns `null` on timeout or cancellation. Errors from
 * `attempt` propagate.
 */
export async function poll<T>(
  attempt: () => Promise<T | null>,
  options: PollOptions,
): Promise<T | null> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (;;) {
    if (options.cancelled?.()) return null;
    const value = await attempt();
    if (value !== null) return value;
    const left = options.deadline - now();
    if (left <= 0 || options.cancelled?.()) return null;
    await sleep(Math.min(options.intervalMs, left));
  }
}

/** How often each side of a pairing asks the server for progress. */
export const PAIRING_POLL_MS = 2000;

/**
 * How long the new device waits for the existing one to store its wrap. The
 * server's codes last 10 minutes; the existing device gives up when its code
 * expires.
 */
export const PAIRING_WAIT_MS = 10 * 60 * 1000;

// ------------------------------------------------- pairing: existing device

/** A pairing code this device minted and shows to the user. */
export interface PairingOffer {
  /** The full code to show, `XXXXX-XXXXX-XXXXX-XXXXX`. */
  code: string;
  /** When the server forgets the code (ms since the epoch). */
  expiresAt: number;
  /** The pairing key, derived from the full code. */
  key: Uint8Array;
}

/** Mints a server code and adds this device's secret part to it. */
export async function createPairingOffer(
  client: AccountClient,
): Promise<PairingOffer> {
  const { pairingCode, expiresAt } = await client.createPairingCode();
  const code = formatPairingCode(pairingCode, generatePairingSecret());
  return { code, expiresAt, key: derivePairingKey(parsePairingCode(code)) };
}

export interface PairedDevice {
  deviceId: string;
  /** Matches what the new device shows. */
  fingerprint: string;
}

/** This device's MK no longer opens the registry, so it is out of date. */
export class StaleMasterKeyError extends Error {
  constructor() {
    super(
      "This device's key is out of date (it was rotated on another device). Lock and unlock with your passphrase, then try again.",
    );
    this.name = "StaleMasterKeyError";
  }
}

/**
 * The device, if any, that enrolled with the offer's code and is waiting for
 * its wrap. A device this one paired whose key proof does not verify under
 * the offer's key is ignored: it used another code, or the server
 * substituted its key.
 */
function findPairingDevice(
  devices: DeviceInfo[],
  offer: PairingOffer,
  myDeviceId: string,
): { deviceId: string; publicKey: Uint8Array } | null {
  for (const d of devices) {
    if (d.pairedBy !== myDeviceId || d.hasWrap) continue;
    if (!d.xwingPublicKey || !d.keyProof) continue;
    const publicKey = base64UrlToBytes(d.xwingPublicKey);
    if (publicKey.length !== XWING_PUBLIC_KEY_LENGTH) continue;
    const proof = base64UrlToBytes(d.keyProof);
    if (verifyPairingDeviceProof(offer.key, publicKey, proof)) {
      return { deviceId: d.deviceId, publicKey };
    }
  }
  return null;
}

/**
 * One poll of the existing device's side: if the new device has enrolled
 * with the offer's code, checks that `mk` is current, wraps it to the new
 * device's key with a proof, and stores the wrap. Returns the paired device,
 * or `null` if it has not enrolled yet.
 */
export async function completePairing(
  client: AccountClient,
  offer: PairingOffer,
  myDeviceId: string,
  mk: Uint8Array,
): Promise<PairedDevice | null> {
  const found = findPairingDevice(
    await client.listDevices(),
    offer,
    myDeviceId,
  );
  if (!found) return null;
  // Every vault must open with this MK; otherwise it was rotated elsewhere
  // and the new device would get a key that opens nothing.
  for (const record of await client.listVaults()) {
    try {
      openVaultKey(mk, record).fill(0);
    } catch (e) {
      if (e instanceof DecryptionError) throw new StaleMasterKeyError();
      throw e;
    }
  }
  const wrap = wrapMasterKeyForDevice(mk, found.deviceId, found.publicKey);
  await client.putDevice(
    encodeDeviceWrap(wrap, pairingWrapProof(offer.key, wrap)),
  );
  return {
    deviceId: found.deviceId,
    fingerprint: pairingFingerprint(found.publicKey),
  };
}

// ------------------------------------------------------ pairing: new device

/** A device enrolled with a pairing code, waiting for its wrap. */
export interface PairingEnrolment extends EnrollResponse {
  /** The device's X-Wing seed: keep it in secret storage once paired. */
  seed: Uint8Array;
  publicKey: Uint8Array;
  key: Uint8Array;
  /** Matches what the existing device shows. */
  fingerprint: string;
}

/**
 * Enrols this device with a typed pairing code: makes its X-Wing key pair and
 * sends the public key with a proof made from the full code. Only the code's
 * server part goes to the server. Throws if the code is malformed, or an
 * `ApiError` (`invalid_pairing_code`) if the server rejects it.
 */
export async function enrollWithPairingCode(
  serverUrl: string,
  transport: HttpTransport,
  typedCode: string,
): Promise<PairingEnrolment> {
  const code = parsePairingCode(typedCode);
  const key = derivePairingKey(code);
  const pair = generateDeviceKeyPair();
  const enrolled = await new AccountClient(serverUrl, transport).enroll({
    kind: "pairing",
    pairingCode: code.serverPart,
    xwingPublicKey: bytesToBase64Url(pair.publicKey),
    keyProof: bytesToBase64Url(pairingDeviceProof(key, pair.publicKey)),
  });
  return {
    ...enrolled,
    seed: pair.seed,
    publicKey: pair.publicKey,
    key,
    fingerprint: pairingFingerprint(pair.publicKey),
  };
}

/** A wrap arrived for this device, but not from the device that paired it. */
export class PairingVerificationError extends Error {
  constructor() {
    super(
      "The key the server returned was not made by the device that showed the pairing code. The server may be compromised. Pairing stopped.",
    );
    this.name = "PairingVerificationError";
  }
}

/**
 * One poll of the new device's side: MK once the existing device has stored
 * the wrap, or `null` while there is none. Throws
 * {@link PairingVerificationError} if there is a wrap whose proof does not
 * verify under the pairing key.
 */
export async function receivePairedKey(
  client: AccountClient,
  enrolment: PairingEnrolment,
): Promise<Uint8Array | null> {
  const stored = await client.getDevice(enrolment.deviceId);
  if (!stored) return null;
  const { wrap, pairingProof } = decodeDeviceWrap(stored);
  if (
    wrap.deviceId !== enrolment.deviceId ||
    !pairingProof ||
    !verifyPairingWrapProof(enrolment.key, wrap, pairingProof)
  ) {
    throw new PairingVerificationError();
  }
  try {
    return unwrapMasterKeyForDevice(wrap, enrolment.seed);
  } catch (e) {
    if (e instanceof DecryptionError) throw new PairingVerificationError();
    throw e;
  }
}

// ----------------------------------------------------------------- rotation

/** What happens to the recovery key when MK is rotated. */
export type RecoveryChoice =
  /** Keep the current recovery key, typed in by the user. */
  | { kind: "keep"; recoveryKey: string }
  /** Replace it with a new one, shown once. */
  | { kind: "new" };

export class WrongRecoveryKeyError extends Error {
  constructor(message = "That is not this account's recovery key.") {
    super(message);
    this.name = "WrongRecoveryKeyError";
  }
}

/**
 * Parses a recovery key as the user typed it (case, spaces and hyphens do not
 * matter). Throws {@link WrongRecoveryKeyError} saying whether the text has a
 * typo (its checksum does not match) or is not a recovery key at all.
 */
export function parseTypedRecoveryKey(typed: string): Uint8Array<ArrayBuffer> {
  try {
    return parseRecoveryKey(typed);
  } catch (e) {
    throw new WrongRecoveryKeyError(
      e instanceof Error && e.message.includes("checksum")
        ? "That recovery key has a typo (its checksum does not match). Check each group against the printed key."
        : "That is not a recovery key. It has 14 groups of 4 letters and digits, like XXXX-XXXX-….",
    );
  }
}

/** The keyring changed on another device while a rotation was prepared. */
export class KeyringChangedError extends Error {
  constructor() {
    super(
      "The account's keys changed on another device. Start the rotation again.",
    );
    this.name = "KeyringChangedError";
  }
}

export interface RotationResult {
  /** The new master key. */
  mk: Uint8Array<ArrayBuffer>;
  /** The new keyring version. */
  version: number;
  /** Every vault's new wrappedVK. */
  vaults: { vaultId: string; wrappedVK: string }[];
  /** How many device wraps were rewrapped. */
  devices: number;
  /**
   * Vaults whose key did not open with the old MK, so they were left as they
   * were (they did not open before either).
   */
  skippedVaults: string[];
}

/** A rotation ready to send. Wipe it with `dispose` if it is not sent. */
export interface PreparedRotation {
  /** The new recovery key to show, if {@link RecoveryChoice} was `new`. */
  newRecoveryKey: string | null;
  /** Sends the rotation. Retries if devices or vaults change meanwhile. */
  commit(): Promise<RotationResult>;
  dispose(): void;
}

/** How many times `commit` re-reads devices and vaults after a 409. */
const ROTATION_ATTEMPTS = 4;

/**
 * Checks the passphrase (and the recovery key, if kept) against the keyring,
 * makes a new MK and builds the new keyring. Nothing is sent until
 * {@link PreparedRotation.commit}, so a new recovery key can be shown and
 * confirmed first. Throws {@link WrongPassphraseError},
 * {@link WrongRecoveryKeyError} or {@link NoAccountError}.
 */
export async function prepareRotation(
  client: AccountClient,
  passphrase: string,
  recovery: RecoveryChoice,
): Promise<PreparedRotation> {
  const { version, keyring } = await client.getKeyring();
  if (!keyring) throw new NoAccountError();
  const decoded = decodeKeyring(keyring);
  const newMk = generateMasterKey();
  let oldMk: Uint8Array;
  let passphraseWrap: PassphraseWrap;
  try {
    ({ mk: oldMk, wrap: passphraseWrap } = await rewrapMasterKeyWithPassphrase(
      decoded.passphrase,
      passphrase,
      newMk,
    ));
  } catch (e) {
    newMk.fill(0);
    if (e instanceof DecryptionError) throw new WrongPassphraseError();
    throw e;
  }

  let recoveryKey: Uint8Array;
  let newRecoveryKey: string | null = null;
  try {
    if (recovery.kind === "keep") {
      recoveryKey = keptRecoveryKey(
        recovery.recoveryKey,
        decoded.recoveryWrappedMK,
        oldMk,
      );
    } else {
      recoveryKey = generateRecoveryKey();
      newRecoveryKey = formatRecoveryKey(recoveryKey);
    }
  } catch (e) {
    oldMk.fill(0);
    newMk.fill(0);
    throw e;
  }
  const newKeyring = encodeKeyring(
    passphraseWrap,
    wrapMasterKeyWithRecoveryKey(newMk, recoveryKey),
  );
  recoveryKey.fill(0);

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    oldMk.fill(0);
    newMk.fill(0);
  };
  return {
    newRecoveryKey,
    dispose,
    // A network error leaves the rotation as it is, so `commit` can be
    // called again. Success or a changed keyring ends it.
    async commit() {
      if (disposed) throw new Error("This rotation was discarded.");
      for (let attempt = 0; attempt < ROTATION_ATTEMPTS; attempt++) {
        const { request, skippedVaults } = await buildRotation(
          client,
          version,
          newKeyring,
          oldMk,
          newMk,
        );
        const result = await client.rotateKeyring(request);
        if (result.ok) {
          const mk = newMk.slice();
          dispose();
          return {
            mk,
            version: result.version,
            vaults: request.vaults,
            devices: request.devices.length,
            skippedVaults,
          };
        }
        if (result.code === "version_mismatch") {
          dispose();
          throw new KeyringChangedError();
        }
        // devices_mismatch or vaults_mismatch: re-read and try again.
      }
      throw new Error(
        "Devices or vaults kept changing during the rotation. Try again.",
      );
    },
  };
}

/** Parses a typed recovery key and checks it opens the current wrap. */
function keptRecoveryKey(
  typed: string,
  recoveryWrappedMK: Uint8Array | null,
  mk: Uint8Array,
): Uint8Array {
  if (!recoveryWrappedMK) {
    throw new WrongRecoveryKeyError(
      "This account has no recovery key yet. Choose to make a new one.",
    );
  }
  const key = parseTypedRecoveryKey(typed);
  let opened: Uint8Array;
  try {
    opened = unwrapMasterKeyWithRecoveryKey(recoveryWrappedMK, key);
  } catch (e) {
    key.fill(0);
    if (e instanceof DecryptionError) throw new WrongRecoveryKeyError();
    throw e;
  }
  const same = bytesToBase64Url(opened) === bytesToBase64Url(mk);
  opened.fill(0);
  if (!same) {
    key.fill(0);
    throw new WrongRecoveryKeyError();
  }
  return key;
}

/** Reads the devices and vaults and rewraps each under the new MK. */
async function buildRotation(
  client: AccountClient,
  version: number,
  keyring: RotateKeyringRequest["keyring"],
  oldMk: Uint8Array,
  newMk: Uint8Array,
): Promise<{ request: RotateKeyringRequest; skippedVaults: string[] }> {
  const [devices, records] = await Promise.all([
    client.listDevices(),
    client.listVaults(),
  ]);
  const wraps = devices
    .filter((d) => d.hasWrap && d.xwingPublicKey)
    .map((d) =>
      encodeDeviceWrap(
        wrapMasterKeyForDevice(
          newMk,
          d.deviceId,
          base64UrlToBytes(d.xwingPublicKey!),
        ),
      ),
    );
  const skippedVaults: string[] = [];
  const vaults = records.map((record) => {
    let vk: Uint8Array;
    try {
      vk = openVaultKey(oldMk, record);
    } catch (e) {
      if (!(e instanceof DecryptionError)) throw e;
      skippedVaults.push(record.vaultId);
      return { vaultId: record.vaultId, wrappedVK: record.wrappedVK };
    }
    const wrappedVK = bytesToBase64Url(wrapVaultKey(newMk, record.vaultId, vk));
    vk.fill(0);
    return { vaultId: record.vaultId, wrappedVK };
  });
  return {
    request: { expectedVersion: version, keyring, devices: wraps, vaults },
    skippedVaults,
  };
}
