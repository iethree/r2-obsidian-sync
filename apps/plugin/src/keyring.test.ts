import { describe, expect, test } from "bun:test";
import {
  generateMasterKey,
  newKdfParams,
  unwrapMasterKeyWithPassphrase,
  unwrapMasterKeyWithRecoveryKey,
  generateRecoveryKey,
  wrapMasterKeyWithPassphrase,
  wrapMasterKeyWithRecoveryKey,
} from "@privatesync/crypto";
import { Keyring } from "@privatesync/protocol";
import {
  decodeKeyring,
  encodeKeyring,
  replacePassphraseWrap,
} from "./keyring.ts";

const cheap = () => newKdfParams({ m: 64, t: 1, p: 1 });

describe("keyring adapter", () => {
  test("round-trips through JSON and still unwraps", async () => {
    const mk = generateMasterKey();
    const recovery = generateRecoveryKey();
    const wrap = await wrapMasterKeyWithPassphrase(mk, "pass phrase", cheap());
    const keyring = encodeKeyring(
      wrap,
      wrapMasterKeyWithRecoveryKey(mk, recovery),
    );
    expect(Keyring.safeParse(keyring).success).toBe(true);
    expect(keyring.v).toBe(1);

    const decoded = decodeKeyring(JSON.parse(JSON.stringify(keyring)));
    expect(decoded.passphrase.kdf).toEqual(wrap.kdf);
    expect(decoded.passphrase.wrappedMK).toEqual(wrap.wrappedMK);
    expect(
      await unwrapMasterKeyWithPassphrase(decoded.passphrase, "pass phrase"),
    ).toEqual(mk);
    expect(
      unwrapMasterKeyWithRecoveryKey(decoded.recoveryWrappedMK!, recovery),
    ).toEqual(mk);
  });

  test("the recovery wrap is optional", async () => {
    const wrap = await wrapMasterKeyWithPassphrase(
      generateMasterKey(),
      "p",
      cheap(),
    );
    const keyring = encodeKeyring(wrap);
    expect("recoveryWrappedMK" in keyring).toBe(false);
    expect(decodeKeyring(keyring).recoveryWrappedMK).toBeNull();
  });

  test("replacing the passphrase entry keeps the recovery wrap", async () => {
    const mk = generateMasterKey();
    const recovery = generateRecoveryKey();
    const keyring = encodeKeyring(
      await wrapMasterKeyWithPassphrase(mk, "old", cheap()),
      wrapMasterKeyWithRecoveryKey(mk, recovery),
    );
    const fresh = await wrapMasterKeyWithPassphrase(mk, "new", cheap());
    const replaced = replacePassphraseWrap(keyring, fresh);
    expect(replaced.recoveryWrappedMK).toBe(keyring.recoveryWrappedMK!);
    expect(replaced.kdf.salt).not.toBe(keyring.kdf.salt);
    const decoded = decodeKeyring(replaced);
    expect(decoded.passphrase.kdf).toEqual(fresh.kdf);
    expect(
      await unwrapMasterKeyWithPassphrase(decoded.passphrase, "new"),
    ).toEqual(mk);
    expect(
      unwrapMasterKeyWithRecoveryKey(decoded.recoveryWrappedMK!, recovery),
    ).toEqual(mk);
    // Without a recovery wrap there is still none.
    const bare = replacePassphraseWrap(encodeKeyring(fresh), fresh);
    expect("recoveryWrappedMK" in bare).toBe(false);
  });

  test("rejects malformed keyrings", async () => {
    const wrap = await wrapMasterKeyWithPassphrase(
      generateMasterKey(),
      "p",
      cheap(),
    );
    const keyring = encodeKeyring(wrap);
    expect(() => decodeKeyring({ ...keyring, v: 2 })).toThrow();
    expect(() =>
      decodeKeyring({ ...keyring, wrappedMK: "not base64url!" }),
    ).toThrow();
    expect(() =>
      decodeKeyring({ ...keyring, kdf: { ...keyring.kdf, m: 1e9 } }),
    ).toThrow();
  });
});
