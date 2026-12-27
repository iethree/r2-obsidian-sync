/**
 * Key hierarchy (technical plan §3.2):
 *
 *   passphrase --Argon2id--> KEK_pw ------\
 *   recovery key --HKDF----> KEK_rec ------+-- wrap --> MK (32 B random)
 *   device X-Wing key --encaps/HKDF--> KEK_dev /          |
 *                                                         +-- HKDF --> k_registry (seals the device registry)
 *                                                         +-- HKDF --> k_mgmt (authorises management requests)
 *                                                         +-- wrap --> VK (32 B random, one per vault)
 *                                                                        |
 *                                                     HKDF-SHA256(VK, info)
 *                                                       +- k_content (chunks)
 *                                                       +- k_meta    (commits, checkpoints, vault name)
 *                                                       +- k_id      (HMAC key for chunk IDs)
 *
 * Every wrap is an envelope (envelope.ts) whose AAD names what is wrapped,
 * so a wrap cannot be replayed in another slot.
 */

import { hkdf } from "@noble/hashes/hkdf.js";
import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base32Decode, base32Encode } from "./base32.ts";
import {
  assertLength,
  bytesToHex,
  concatBytes,
  randomBytes,
  utf8Encode,
  wipe,
} from "./bytes.ts";
import { DecryptionError, open, seal } from "./envelope.ts";
import {
  type Argon2Backend,
  deriveKeyFromPassphrase,
  type KdfParams,
  kdfParamsId,
  newKdfParams,
} from "./kdf.ts";
import {
  xwingDecapsulate,
  xwingEncapsulate,
  xwingKeygen,
  type XWingKeyPair,
  xwingPublicKey,
} from "./xwing.ts";

export const KEY_LENGTH = 32;

/** HKDF `info` labels. Changing one changes every key derived from it. */
export const HKDF_INFO = Object.freeze({
  recoveryKek: "r2os/v1/kek/recovery",
  deviceKek: "r2os/v1/kek/device",
  vaultKeyKek: "r2os/v1/kek/vault-key",
  content: "r2os/v1/vault/k_content",
  meta: "r2os/v1/vault/k_meta",
  id: "r2os/v1/vault/k_id",
  vaultKeyCommitment: "r2os/v1/vk-commit",
  deviceRegistry: "r2os/v1/device-registry",
  management: "r2os/v1/management",
});

/** HKDF-SHA256 with an empty salt and a 32-byte output. */
export function hkdfSha256(
  ikm: Uint8Array,
  info: string,
  length = KEY_LENGTH,
): Uint8Array<ArrayBuffer> {
  return hkdf(sha256, ikm, undefined, utf8Encode(info), length);
}

function openKey(
  kek: Uint8Array,
  wrapped: Uint8Array,
  ctx: Parameters<typeof open>[2],
): Uint8Array<ArrayBuffer> {
  const key = open(kek, wrapped, ctx);
  if (key.length !== KEY_LENGTH) throw new DecryptionError();
  return key;
}

// ---------------------------------------------------------------- MK and VK

/** A new random 32-byte master key. */
export function generateMasterKey(): Uint8Array<ArrayBuffer> {
  return randomBytes(KEY_LENGTH);
}

/** A new random 32-byte vault key. */
export function generateVaultKey(): Uint8Array<ArrayBuffer> {
  return randomBytes(KEY_LENGTH);
}

// --------------------------------------------------------------- passphrase

/** The keyring's passphrase entry: `{kdf, wrappedMK}`. */
export interface PassphraseWrap {
  kdf: KdfParams;
  wrappedMK: Uint8Array;
}

const passphraseCtx = (kdf: KdfParams) =>
  ({ vaultId: "", type: "mk-passphrase", id: kdfParamsId(kdf) }) as const;

/**
 * Wraps MK under Argon2id(passphrase). The KDF parameters (default: m=64 MiB,
 * t=3, p=1, fresh 16-byte salt) are returned with the wrap and bound into its
 * AAD.
 */
export async function wrapMasterKeyWithPassphrase(
  mk: Uint8Array,
  passphrase: string,
  kdf: KdfParams = newKdfParams(),
  backend?: Argon2Backend,
): Promise<PassphraseWrap> {
  assertLength(mk, KEY_LENGTH, "master key");
  const kek = await deriveKeyFromPassphrase(passphrase, kdf, backend);
  try {
    return { kdf, wrappedMK: seal(kek, mk, passphraseCtx(kdf)) };
  } finally {
    wipe(kek);
  }
}

/** Throws {@link DecryptionError} on a wrong passphrase or a tampered wrap. */
export async function unwrapMasterKeyWithPassphrase(
  wrap: PassphraseWrap,
  passphrase: string,
  backend?: Argon2Backend,
): Promise<Uint8Array<ArrayBuffer>> {
  const ctx = passphraseCtx(wrap.kdf); // validates the parameters first
  const kek = await deriveKeyFromPassphrase(passphrase, wrap.kdf, backend);
  try {
    return openKey(kek, wrap.wrappedMK, ctx);
  } finally {
    wipe(kek);
  }
}

/**
 * Wraps a new MK under the same passphrase KEK as an existing wrap, which is
 * what a master key rotation needs. It derives the KEK once, checks it opens
 * the old wrap (so a wrong passphrase throws {@link DecryptionError}), and
 * seals the new MK with the same KDF parameters. Returns the old MK and the
 * new wrap.
 */
export async function rewrapMasterKeyWithPassphrase(
  wrap: PassphraseWrap,
  passphrase: string,
  newMk: Uint8Array,
  backend?: Argon2Backend,
): Promise<{ mk: Uint8Array<ArrayBuffer>; wrap: PassphraseWrap }> {
  assertLength(newMk, KEY_LENGTH, "master key");
  const ctx = passphraseCtx(wrap.kdf);
  const kek = await deriveKeyFromPassphrase(passphrase, wrap.kdf, backend);
  try {
    const mk = openKey(kek, wrap.wrappedMK, ctx);
    return { mk, wrap: { kdf: wrap.kdf, wrappedMK: seal(kek, newMk, ctx) } };
  } finally {
    wipe(kek);
  }
}

// ------------------------------------------------------------- recovery key

const RECOVERY_CHECKSUM_LENGTH = 3;
const RECOVERY_CTX = { vaultId: "", type: "mk-recovery", id: "" } as const;

function recoveryChecksum(key: Uint8Array): Uint8Array {
  return sha256(
    concatBytes(utf8Encode("r2os/v1/recovery-checksum"), key),
  ).subarray(0, RECOVERY_CHECKSUM_LENGTH);
}

/** A new random 256-bit recovery key. */
export function generateRecoveryKey(): Uint8Array<ArrayBuffer> {
  return randomBytes(KEY_LENGTH);
}

/**
 * Formats a recovery key for printing: base32 of `key | checksum[3]`, upper
 * case, in 14 groups of 4 separated by "-".
 */
export function formatRecoveryKey(key: Uint8Array): string {
  assertLength(key, KEY_LENGTH, "recovery key");
  const s = base32Encode(concatBytes(key, recoveryChecksum(key))).toUpperCase();
  return s.match(/.{4}/g)!.join("-");
}

/**
 * Parses {@link formatRecoveryKey}'s output. Ignores case, spaces and
 * hyphens. Throws if the text is malformed or the checksum is wrong (a typo).
 */
export function parseRecoveryKey(text: string): Uint8Array<ArrayBuffer> {
  const s = text.replace(/[\s-]/g, "");
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    bytes = base32Decode(s);
  } catch {
    throw new Error("invalid recovery key");
  }
  if (bytes.length !== KEY_LENGTH + RECOVERY_CHECKSUM_LENGTH) {
    throw new Error("invalid recovery key");
  }
  const key = bytes.slice(0, KEY_LENGTH);
  const sum = bytes.subarray(KEY_LENGTH);
  if (bytesToHex(sum) !== bytesToHex(recoveryChecksum(key))) {
    throw new Error("invalid recovery key: checksum mismatch");
  }
  return key;
}

/** Wraps MK under the recovery key. Returns the envelope (`wrappedMK`). */
export function wrapMasterKeyWithRecoveryKey(
  mk: Uint8Array,
  recoveryKey: Uint8Array,
): Uint8Array<ArrayBuffer> {
  assertLength(mk, KEY_LENGTH, "master key");
  assertLength(recoveryKey, KEY_LENGTH, "recovery key");
  const kek = hkdfSha256(recoveryKey, HKDF_INFO.recoveryKek);
  try {
    return seal(kek, mk, RECOVERY_CTX);
  } finally {
    wipe(kek);
  }
}

export function unwrapMasterKeyWithRecoveryKey(
  wrappedMK: Uint8Array,
  recoveryKey: Uint8Array,
): Uint8Array<ArrayBuffer> {
  assertLength(recoveryKey, KEY_LENGTH, "recovery key");
  const kek = hkdfSha256(recoveryKey, HKDF_INFO.recoveryKek);
  try {
    return openKey(kek, wrappedMK, RECOVERY_CTX);
  } finally {
    wipe(kek);
  }
}

// ------------------------------------------------------------------- device

/** A device's X-Wing key pair. The seed stays on the device. */
export type DeviceKeyPair = XWingKeyPair;

export function generateDeviceKeyPair(): DeviceKeyPair {
  return xwingKeygen();
}

/** A device wrap: `{deviceId, xwingPublicKey, kemCiphertext, wrappedMK}`. */
export interface DeviceWrap {
  deviceId: string;
  xwingPublicKey: Uint8Array;
  kemCiphertext: Uint8Array;
  wrappedMK: Uint8Array;
}

const deviceCtx = (deviceId: string) =>
  ({ vaultId: "", type: "mk-device", id: deviceId }) as const;

/**
 * Wraps MK to a device's X-Wing public key: encapsulate, derive
 * KEK_dev = HKDF(ss, "r2os/v1/kek/device"), then seal MK with the device ID
 * in the AAD.
 */
export function wrapMasterKeyForDevice(
  mk: Uint8Array,
  deviceId: string,
  xwingPublicKey: Uint8Array,
): DeviceWrap {
  assertLength(mk, KEY_LENGTH, "master key");
  const { sharedSecret, ciphertext } = xwingEncapsulate(xwingPublicKey);
  const kek = hkdfSha256(sharedSecret, HKDF_INFO.deviceKek);
  try {
    return {
      deviceId,
      xwingPublicKey,
      kemCiphertext: ciphertext,
      wrappedMK: seal(kek, mk, deviceCtx(deviceId)),
    };
  } finally {
    wipe(sharedSecret, kek);
  }
}

/**
 * Unwraps MK with the device's X-Wing seed. Throws {@link DecryptionError}
 * if the wrap is for another key or has been tampered with.
 */
export function unwrapMasterKeyForDevice(
  wrap: DeviceWrap,
  deviceSeed: Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (
    bytesToHex(xwingPublicKey(deviceSeed)) !== bytesToHex(wrap.xwingPublicKey)
  ) {
    throw new DecryptionError();
  }
  let sharedSecret: Uint8Array;
  try {
    sharedSecret = xwingDecapsulate(wrap.kemCiphertext, deviceSeed);
  } catch {
    throw new DecryptionError();
  }
  const kek = hkdfSha256(sharedSecret, HKDF_INFO.deviceKek);
  try {
    return openKey(kek, wrap.wrappedMK, deviceCtx(wrap.deviceId));
  } finally {
    wipe(sharedSecret, kek);
  }
}

// ---------------------------------------------------------------- vault key

const vaultKeyCtx = (vaultId: string) =>
  ({ vaultId, type: "vault-key", id: vaultId }) as const;

/** Wraps a vault key under MK, bound to the vault ID. */
export function wrapVaultKey(
  mk: Uint8Array,
  vaultId: string,
  vk: Uint8Array,
): Uint8Array<ArrayBuffer> {
  assertLength(mk, KEY_LENGTH, "master key");
  assertLength(vk, KEY_LENGTH, "vault key");
  const kek = hkdfSha256(mk, HKDF_INFO.vaultKeyKek);
  try {
    return seal(kek, vk, vaultKeyCtx(vaultId));
  } finally {
    wipe(kek);
  }
}

export function unwrapVaultKey(
  mk: Uint8Array,
  vaultId: string,
  wrapped: Uint8Array,
): Uint8Array<ArrayBuffer> {
  assertLength(mk, KEY_LENGTH, "master key");
  const kek = hkdfSha256(mk, HKDF_INFO.vaultKeyKek);
  try {
    return openKey(kek, wrapped, vaultKeyCtx(vaultId));
  } finally {
    wipe(kek);
  }
}

/**
 * A public commitment to a vault key: HKDF(VK, "r2os/v1/vk-commit"). A device
 * stores it once it has VK from a source the server cannot forge (passphrase,
 * recovery key or authenticated pairing). Vault keys survive MK rotation, so
 * a later unlock through a device wrap, which the server could forge, must
 * produce a VK with the same commitment.
 */
export function vaultKeyCommitment(vk: Uint8Array): Uint8Array<ArrayBuffer> {
  assertLength(vk, KEY_LENGTH, "vault key");
  return hkdfSha256(vk, HKDF_INFO.vaultKeyCommitment);
}

// ---------------------------------------------------------- device registry

const REGISTRY_CTX = { vaultId: "", type: "device-registry", id: "" } as const;

/**
 * Seals the device registry (the list of devices allowed to hold a wrap of
 * MK) under HKDF(MK, "r2os/v1/device-registry"). Only an MK holder can make
 * or change it, so the server cannot add a recipient to it.
 */
export function sealDeviceRegistry(
  mk: Uint8Array,
  plaintext: Uint8Array,
): Uint8Array<ArrayBuffer> {
  assertLength(mk, KEY_LENGTH, "master key");
  const key = hkdfSha256(mk, HKDF_INFO.deviceRegistry);
  try {
    return seal(key, plaintext, REGISTRY_CTX);
  } finally {
    wipe(key);
  }
}

/** Throws {@link DecryptionError} if the registry was not sealed under `mk`. */
export function openDeviceRegistry(
  mk: Uint8Array,
  envelope: Uint8Array,
): Uint8Array<ArrayBuffer> {
  assertLength(mk, KEY_LENGTH, "master key");
  const key = hkdfSha256(mk, HKDF_INFO.deviceRegistry);
  try {
    return open(key, envelope, REGISTRY_CTX);
  } finally {
    wipe(key);
  }
}

// --------------------------------------------------------------- management

/**
 * The management key: HKDF(MK, "r2os/v1/management"). The Worker stores it
 * and accepts sensitive account requests (keyring writes, rotation, device
 * wrap writes, revocation) only with an HMAC under it, so a stolen device
 * token alone cannot make them. HKDF is one-way, so the stored key reveals
 * nothing about MK. It changes when MK is rotated.
 */
export function deriveManagementKey(mk: Uint8Array): Uint8Array<ArrayBuffer> {
  assertLength(mk, KEY_LENGTH, "master key");
  return hkdfSha256(mk, HKDF_INFO.management);
}

/** HMAC-SHA256 of a management request's canonical text under the key. */
export function managementMac(
  managementKey: Uint8Array,
  message: string,
): Uint8Array {
  assertLength(managementKey, KEY_LENGTH, "management key");
  return hmac(sha256, managementKey, utf8Encode(message));
}

// ------------------------------------------------------------------ subkeys

export interface VaultSubkeys {
  /** Encrypts chunks. */
  content: Uint8Array;
  /** Encrypts commits, checkpoints and the vault name. */
  meta: Uint8Array;
  /** HMAC key for chunk IDs. */
  id: Uint8Array;
}

/** k_content, k_meta and k_id = HKDF-SHA256(VK, info). */
export function deriveVaultSubkeys(vk: Uint8Array): VaultSubkeys {
  assertLength(vk, KEY_LENGTH, "vault key");
  return {
    content: hkdfSha256(vk, HKDF_INFO.content),
    meta: hkdfSha256(vk, HKDF_INFO.meta),
    id: hkdfSha256(vk, HKDF_INFO.id),
  };
}
