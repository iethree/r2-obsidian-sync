// Unlocking with the recovery key after the passphrase is forgotten (plan
// §3.2). No Obsidian dependency: the unlock and setup modals drive these
// functions, and recovery.test.ts runs them against a fake server.
//
// 1. `unlockWithRecoveryKey` parses the printed key (a typo fails its
//    checksum) and opens the keyring's recoveryWrappedMK. The server cannot
//    forge that wrap without the key, so the MK counts as a trusted unlock.
// 2. `resetPassphrase` wraps MK under a new passphrase and replaces the
//    keyring's passphrase entry with a PUT conditional on the keyring
//    version. On a 409 it re-reads the keyring and tries again, as long as
//    the recovery wrap is still the one that was opened. If it changed, MK
//    was rotated on another device and the MK in hand is out of date.

import {
  DecryptionError,
  deriveManagementKey,
  type KdfParams,
  newKdfParams,
  unwrapMasterKeyWithRecoveryKey,
  wrapMasterKeyWithPassphrase,
} from "@privatesync/crypto";
import type { Keyring } from "@privatesync/protocol";
import {
  type AccountClient,
  isStaleManagementKey,
  NoAccountError,
} from "./account.ts";
import { parseTypedRecoveryKey, WrongRecoveryKeyError } from "./devices.ts";
import { decodeKeyring, replacePassphraseWrap } from "./keyring.ts";

/** MK opened with the recovery key, and the keyring it came from. */
export interface RecoveryUnlock {
  mk: Uint8Array<ArrayBuffer>;
  /** The keyring version that was read. */
  version: number;
  /** The keyring that was read. */
  keyring: Keyring;
}

/**
 * Opens MK with a typed recovery key. Throws {@link WrongRecoveryKeyError}
 * if the text is not a recovery key, has a typo (checksum), or is not this
 * account's key (the wrap does not open), or if the account has no recovery
 * key. Throws {@link NoAccountError} if the server has no keyring.
 */
export async function unlockWithRecoveryKey(
  client: AccountClient,
  typed: string,
): Promise<RecoveryUnlock> {
  // Parse first, so a typo is reported without a request.
  const key = parseTypedRecoveryKey(typed);
  try {
    const { version, keyring } = await client.getKeyring();
    if (!keyring) throw new NoAccountError();
    const { recoveryWrappedMK } = decodeKeyring(keyring);
    if (!recoveryWrappedMK) {
      throw new WrongRecoveryKeyError("This account has no recovery key.");
    }
    try {
      const mk = unwrapMasterKeyWithRecoveryKey(recoveryWrappedMK, key);
      return { mk, version, keyring };
    } catch (e) {
      if (e instanceof DecryptionError) {
        throw new WrongRecoveryKeyError(
          "That recovery key is well formed but is not this account's recovery key.",
        );
      }
      throw e;
    }
  } finally {
    key.fill(0);
  }
}

/** MK was rotated on another device after the recovery key opened it. */
export class MasterKeyChangedError extends Error {
  constructor() {
    super(
      "The account's master key changed on another device. Unlock again, with a device's passphrase or the current recovery key.",
    );
    this.name = "MasterKeyChangedError";
  }
}

/** How many times `resetPassphrase` re-reads the keyring after a 409. */
const RESET_ATTEMPTS = 4;

/**
 * Wraps MK under a new passphrase and stores it in place of the keyring's
 * passphrase entry, keeping the recovery wrap. The KDF cost is the current
 * keyring's, with a fresh salt, unless `kdf` is given. Returns the new
 * keyring version. Throws {@link MasterKeyChangedError} if the recovery wrap
 * changed meanwhile, and {@link NoAccountError} if the keyring is gone. A
 * network error leaves the keyring as it was, so the call can be repeated.
 */
export async function resetPassphrase(
  client: AccountClient,
  unlocked: RecoveryUnlock,
  newPassphrase: string,
  kdf?: KdfParams,
): Promise<number> {
  const { m, t, p } = unlocked.keyring.kdf;
  const wrap = await wrapMasterKeyWithPassphrase(
    unlocked.mk,
    newPassphrase,
    kdf ?? newKdfParams({ m, t, p }),
  );
  const recoveryWrap = unlocked.keyring.recoveryWrappedMK;
  // The keyring write needs a management proof. On an account from before
  // management keys, the same write sets the key.
  const managementKey = deriveManagementKey(unlocked.mk);
  let { version, keyring } = unlocked;
  try {
    for (let attempt = 0; attempt < RESET_ATTEMPTS; attempt++) {
      let stale = false;
      try {
        const result = await client.putKeyring(
          version,
          replacePassphraseWrap(keyring, wrap),
          managementKey,
        );
        if (result.ok) return result.version;
      } catch (e) {
        // A rotation elsewhere replaced the management key too.
        if (!isStaleManagementKey(e)) throw e;
        stale = true;
      }
      const current = await client.getKeyring();
      if (!current.keyring) throw new NoAccountError();
      if (stale || current.keyring.recoveryWrappedMK !== recoveryWrap) {
        throw new MasterKeyChangedError();
      }
      version = current.version;
      keyring = current.keyring;
    }
  } finally {
    managementKey.fill(0);
  }
  throw new Error("The account's keys kept changing. Try again.");
}
