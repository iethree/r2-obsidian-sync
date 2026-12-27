import { describe, expect, test } from "bun:test";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, randomBytes, utf8Encode } from "./bytes.ts";
import { DecryptionError } from "./envelope.ts";
import { type KdfParams, newKdfParams } from "./kdf.ts";
import { hmac } from "@noble/hashes/hmac.js";
import { encodeAad, open, seal } from "./envelope.ts";
import {
  deriveManagementKey,
  deriveVaultSubkeys,
  formatRecoveryKey,
  generateDeviceKeyPair,
  generateMasterKey,
  generateRecoveryKey,
  generateVaultKey,
  HKDF_INFO,
  hkdfSha256,
  managementMac,
  openDeviceRegistry,
  parseRecoveryKey,
  rewrapMasterKeyWithPassphrase,
  sealDeviceRegistry,
  unwrapMasterKeyForDevice,
  unwrapMasterKeyWithPassphrase,
  unwrapMasterKeyWithRecoveryKey,
  unwrapVaultKey,
  vaultKeyCommitment,
  wrapMasterKeyForDevice,
  wrapMasterKeyWithPassphrase,
  wrapMasterKeyWithRecoveryKey,
  wrapVaultKey,
} from "./keys.ts";

/** HKDF-SHA256 through WebCrypto: an independent implementation to check against. */
async function webCryptoHkdf(
  ikm: Uint8Array,
  info: string,
): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey(
    "raw",
    ikm as BufferSource,
    "HKDF",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(0),
      info: utf8Encode(info),
    },
    k,
    256,
  );
  return new Uint8Array(bits);
}

const cheapKdf = (): KdfParams => newKdfParams({ m: 256, t: 1, p: 1 });

describe("HKDF-SHA256 known answers (RFC 5869)", () => {
  test("test case 1", () => {
    const okm = hkdf(
      sha256,
      hexToBytes("0b".repeat(22)),
      hexToBytes("000102030405060708090a0b0c"),
      hexToBytes("f0f1f2f3f4f5f6f7f8f9"),
      42,
    );
    expect(bytesToHex(okm)).toBe(
      "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
    );
  });

  test("test case 3 (empty salt and info) through hkdfSha256", () => {
    expect(bytesToHex(hkdfSha256(hexToBytes("0b".repeat(22)), "", 42))).toBe(
      "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8",
    );
  });
});

describe("vault subkeys", () => {
  test("match WebCrypto HKDF with the documented info labels", async () => {
    const vk = generateVaultKey();
    const keys = deriveVaultSubkeys(vk);
    expect(keys.content).toEqual(
      await webCryptoHkdf(vk, "r2os/v1/vault/k_content"),
    );
    expect(keys.meta).toEqual(await webCryptoHkdf(vk, "r2os/v1/vault/k_meta"));
    expect(keys.id).toEqual(await webCryptoHkdf(vk, "r2os/v1/vault/k_id"));
  });

  test("known answer (pins the labels)", () => {
    const keys = deriveVaultSubkeys(new Uint8Array(32).fill(7));
    expect(bytesToHex(keys.content)).toBe(PINNED_SUBKEYS.content);
    expect(bytesToHex(keys.meta)).toBe(PINNED_SUBKEYS.meta);
    expect(bytesToHex(keys.id)).toBe(PINNED_SUBKEYS.id);
  });

  test("are distinct, deterministic, and differ between vaults", () => {
    const vk = generateVaultKey();
    const a = deriveVaultSubkeys(vk);
    expect(deriveVaultSubkeys(vk)).toEqual(a);
    expect(new Set([a.content, a.meta, a.id].map(bytesToHex)).size).toBe(3);
    expect(deriveVaultSubkeys(generateVaultKey()).content).not.toEqual(
      a.content,
    );
  });

  test("every HKDF label is unique", () => {
    const labels = Object.values(HKDF_INFO);
    expect(new Set(labels).size).toBe(labels.length);
  });
});

const PINNED_SUBKEYS = {
  content: "48ceed3438c6e3d60856414c7ff99197a3bd710bb42ece5c570ccc54f6465838",
  meta: "c568dcd5a7f75b13e2eb7e604f212ceccf820f86c1838654a66551a99d33bcfd",
  id: "fa8e0a198931bd9d53f97ebd4dd8a701ef9f0b8418a6bf47773e14434d2ed3d8",
};

describe("generated keys", () => {
  test("are 32 random bytes", () => {
    for (const gen of [
      generateMasterKey,
      generateVaultKey,
      generateRecoveryKey,
    ]) {
      const a = gen();
      expect(a).toHaveLength(32);
      expect(a).not.toEqual(gen());
    }
  });
});

describe("MK under the passphrase", () => {
  test("round trip, with the KDF parameters returned alongside", async () => {
    const mk = generateMasterKey();
    const kdf = cheapKdf();
    const wrap = await wrapMasterKeyWithPassphrase(mk, "hunter2", kdf);
    expect(wrap.kdf).toBe(kdf);
    expect(await unwrapMasterKeyWithPassphrase(wrap, "hunter2")).toEqual(mk);
  });

  test("defaults to m=64MiB, t=3, p=1", async () => {
    const mk = generateMasterKey();
    const wrap = await wrapMasterKeyWithPassphrase(mk, "pw");
    expect(wrap.kdf).toMatchObject({ m: 65536, t: 3, p: 1 });
    expect(await unwrapMasterKeyWithPassphrase(wrap, "pw")).toEqual(mk);
  });

  test("wrong passphrase fails", async () => {
    const wrap = await wrapMasterKeyWithPassphrase(
      generateMasterKey(),
      "right",
      cheapKdf(),
    );
    await expect(unwrapMasterKeyWithPassphrase(wrap, "wrong")).rejects.toThrow(
      DecryptionError,
    );
  });

  test("tampered KDF parameters or wrap fail", async () => {
    const wrap = await wrapMasterKeyWithPassphrase(
      generateMasterKey(),
      "pw",
      cheapKdf(),
    );
    const salt = wrap.kdf.salt.slice();
    salt[0]! ^= 1;
    const flipped = wrap.wrappedMK.slice();
    flipped[40]! ^= 1;
    for (const bad of [
      { ...wrap, kdf: { ...wrap.kdf, salt } },
      { ...wrap, kdf: { ...wrap.kdf, t: 2 } },
      { ...wrap, kdf: { ...wrap.kdf, m: 512 } },
      { ...wrap, wrappedMK: flipped },
      { ...wrap, wrappedMK: wrap.wrappedMK.subarray(0, 50) },
    ]) {
      await expect(unwrapMasterKeyWithPassphrase(bad, "pw")).rejects.toThrow(
        DecryptionError,
      );
    }
  });

  test("rewrapping keeps the KDF parameters and returns the old MK", async () => {
    const oldMk = generateMasterKey();
    const newMk = generateMasterKey();
    const wrap = await wrapMasterKeyWithPassphrase(oldMk, "pw", cheapKdf());
    const rewrapped = await rewrapMasterKeyWithPassphrase(wrap, "pw", newMk);
    expect(rewrapped.mk).toEqual(oldMk);
    expect(rewrapped.wrap.kdf).toEqual(wrap.kdf);
    expect(await unwrapMasterKeyWithPassphrase(rewrapped.wrap, "pw")).toEqual(
      newMk,
    );
    await expect(
      rewrapMasterKeyWithPassphrase(wrap, "wrong", newMk),
    ).rejects.toThrow(DecryptionError);
  });

  test("refuses out-of-range KDF parameters before running Argon2id", async () => {
    const wrap = await wrapMasterKeyWithPassphrase(
      generateMasterKey(),
      "pw",
      cheapKdf(),
    );
    const huge = { ...wrap, kdf: { ...wrap.kdf, m: 2 ** 24 } };
    await expect(unwrapMasterKeyWithPassphrase(huge, "pw")).rejects.toThrow(
      RangeError,
    );
  });
});

describe("recovery key", () => {
  test("format: 14 groups of 4 base32 characters, round trips", () => {
    const key = generateRecoveryKey();
    const text = formatRecoveryKey(key);
    expect(text).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{4}){13}$/);
    expect(parseRecoveryKey(text)).toEqual(key);
    expect(parseRecoveryKey(text.toLowerCase().replaceAll("-", " "))).toEqual(
      key,
    );
  });

  test("detects typos and malformed input", () => {
    const text = formatRecoveryKey(generateRecoveryKey());
    const typo = (text[0] === "A" ? "B" : "A") + text.slice(1);
    expect(() => parseRecoveryKey(typo)).toThrow(/checksum/);
    expect(() => parseRecoveryKey(text.slice(0, -1))).toThrow();
    expect(() => parseRecoveryKey(text + "AAAA")).toThrow();
    expect(() => parseRecoveryKey(text.replace(/.$/, "1"))).toThrow();
    expect(() => parseRecoveryKey("")).toThrow();
  });

  test("wraps MK: round trip, wrong key and tampering fail", () => {
    const mk = generateMasterKey();
    const rk = generateRecoveryKey();
    const wrapped = wrapMasterKeyWithRecoveryKey(mk, rk);
    expect(unwrapMasterKeyWithRecoveryKey(wrapped, rk)).toEqual(mk);
    expect(
      unwrapMasterKeyWithRecoveryKey(
        wrapped,
        parseRecoveryKey(formatRecoveryKey(rk)),
      ),
    ).toEqual(mk);
    expect(() =>
      unwrapMasterKeyWithRecoveryKey(wrapped, generateRecoveryKey()),
    ).toThrow(DecryptionError);
    const t = wrapped.slice();
    t[t.length - 1]! ^= 0x80;
    expect(() => unwrapMasterKeyWithRecoveryKey(t, rk)).toThrow(
      DecryptionError,
    );
  });
});

describe("MK under a device X-Wing key", () => {
  test("round trip", () => {
    const mk = generateMasterKey();
    const device = generateDeviceKeyPair();
    const wrap = wrapMasterKeyForDevice(mk, "device-a", device.publicKey);
    expect(wrap.deviceId).toBe("device-a");
    expect(wrap.xwingPublicKey).toEqual(device.publicKey);
    expect(wrap.kemCiphertext).toHaveLength(1120);
    expect(unwrapMasterKeyForDevice(wrap, device.seed)).toEqual(mk);
  });

  test("another device cannot unwrap", () => {
    const wrap = wrapMasterKeyForDevice(
      generateMasterKey(),
      "a",
      generateDeviceKeyPair().publicKey,
    );
    const other = generateDeviceKeyPair();
    expect(() => unwrapMasterKeyForDevice(wrap, other.seed)).toThrow(
      DecryptionError,
    );
    // Even if the wrap claims the other device's public key.
    const relabelled = { ...wrap, xwingPublicKey: other.publicKey };
    expect(() => unwrapMasterKeyForDevice(relabelled, other.seed)).toThrow(
      DecryptionError,
    );
  });

  test("tampered KEM ciphertext, wrap or device ID fail", () => {
    const device = generateDeviceKeyPair();
    const wrap = wrapMasterKeyForDevice(
      generateMasterKey(),
      "a",
      device.publicKey,
    );
    const flip = (b: Uint8Array, i: number) => {
      const t = b.slice();
      t[i]! ^= 1;
      return t;
    };
    for (const bad of [
      { ...wrap, kemCiphertext: flip(wrap.kemCiphertext, 0) },
      { ...wrap, kemCiphertext: flip(wrap.kemCiphertext, 1119) },
      { ...wrap, kemCiphertext: wrap.kemCiphertext.subarray(1) },
      { ...wrap, wrappedMK: flip(wrap.wrappedMK, 10) },
      { ...wrap, wrappedMK: wrap.wrappedMK.subarray(0, 40) },
      { ...wrap, deviceId: "b" },
    ]) {
      expect(() => unwrapMasterKeyForDevice(bad, device.seed)).toThrow(
        DecryptionError,
      );
    }
  });
});

describe("VK under MK", () => {
  test("round trip", () => {
    const mk = generateMasterKey();
    const vk = generateVaultKey();
    expect(
      unwrapVaultKey(mk, "vault-1", wrapVaultKey(mk, "vault-1", vk)),
    ).toEqual(vk);
  });

  test("wrong MK, wrong vault ID or tampering fail", () => {
    const mk = generateMasterKey();
    const wrapped = wrapVaultKey(mk, "vault-1", generateVaultKey());
    expect(() =>
      unwrapVaultKey(generateMasterKey(), "vault-1", wrapped),
    ).toThrow(DecryptionError);
    expect(() => unwrapVaultKey(mk, "vault-2", wrapped)).toThrow(
      DecryptionError,
    );
    const t = wrapped.slice();
    t[31]! ^= 4;
    expect(() => unwrapVaultKey(mk, "vault-1", t)).toThrow(DecryptionError);
    expect(() =>
      unwrapVaultKey(mk, "vault-1", wrapped.subarray(0, -1)),
    ).toThrow(DecryptionError);
  });

  test("wraps are not interchangeable between slots", () => {
    // The same key wrapped under MK as a vault key cannot be opened as a recovery wrap.
    const mk = generateMasterKey();
    const wrapped = wrapVaultKey(mk, "", randomBytes(32));
    expect(() => unwrapMasterKeyWithRecoveryKey(wrapped, mk)).toThrow(
      DecryptionError,
    );
  });
});

describe("vault key commitment", () => {
  test("is HKDF(VK, r2os/v1/vk-commit), distinct from the subkeys", () => {
    const vk = generateVaultKey();
    const c = vaultKeyCommitment(vk);
    expect(c).toEqual(hkdfSha256(vk, "r2os/v1/vk-commit"));
    expect(vaultKeyCommitment(vk)).toEqual(c);
    expect(vaultKeyCommitment(generateVaultKey())).not.toEqual(c);
    const sub = deriveVaultSubkeys(vk);
    for (const k of [sub.content, sub.meta, sub.id, vk]) {
      expect(k).not.toEqual(c);
    }
  });
});

describe("device registry", () => {
  test("only the MK it was sealed under opens it", () => {
    const mk = generateMasterKey();
    const plaintext = utf8Encode('{"v":1}');
    const sealed = sealDeviceRegistry(mk, plaintext);
    expect(openDeviceRegistry(mk, sealed)).toEqual(plaintext);
    expect(() => openDeviceRegistry(generateMasterKey(), sealed)).toThrow(
      DecryptionError,
    );
    const flipped = sealed.slice();
    flipped[flipped.length - 1]! ^= 1;
    expect(() => openDeviceRegistry(mk, flipped)).toThrow(DecryptionError);
  });

  test("is sealed under HKDF(MK, r2os/v1/device-registry) with its own AAD type", () => {
    const mk = generateMasterKey();
    const key = hkdfSha256(mk, "r2os/v1/device-registry");
    const ctx = { vaultId: "", type: "device-registry", id: "" } as const;
    const sealed = sealDeviceRegistry(mk, utf8Encode("x"));
    expect(open(key, sealed, ctx)).toEqual(utf8Encode("x"));
    // Another slot's envelope under the same key does not open as a registry.
    const other = seal(key, utf8Encode("x"), { ...ctx, type: "mk-device" });
    expect(() => openDeviceRegistry(mk, other)).toThrow(DecryptionError);
    expect(encodeAad(ctx)).not.toEqual(
      encodeAad({ ...ctx, type: "mk-device" }),
    );
  });
});

describe("management key", () => {
  test("is HKDF(MK, r2os/v1/management), distinct from MK's other keys", () => {
    const mk = generateMasterKey();
    const k = deriveManagementKey(mk);
    expect(k).toEqual(hkdfSha256(mk, "r2os/v1/management"));
    expect(k).not.toEqual(hkdfSha256(mk, HKDF_INFO.deviceRegistry));
    expect(k).not.toEqual(hkdfSha256(mk, HKDF_INFO.vaultKeyKek));
    expect(deriveManagementKey(generateMasterKey())).not.toEqual(k);
  });

  test("managementMac is HMAC-SHA256 over the UTF-8 message", () => {
    const k = deriveManagementKey(generateMasterKey());
    expect(managementMac(k, "PUT\n/v1/keyring")).toEqual(
      hmac(sha256, k, utf8Encode("PUT\n/v1/keyring")),
    );
    expect(() => managementMac(new Uint8Array(16), "x")).toThrow();
  });
});

describe("master key rotation", () => {
  test("rewraps every slot under a new MK; VKs and data keys stay the same", async () => {
    const mk = generateMasterKey();
    const kdf = cheapKdf();
    const recovery = generateRecoveryKey();
    const pw = await wrapMasterKeyWithPassphrase(mk, "pw", kdf);
    const vk = generateVaultKey();
    const wrappedVK = wrapVaultKey(mk, "v1", vk);
    const kept = generateDeviceKeyPair();
    const revoked = generateDeviceKeyPair();
    const revokedWrap = wrapMasterKeyForDevice(mk, "old", revoked.publicKey);

    const mk2 = generateMasterKey();
    const pw2 = await rewrapMasterKeyWithPassphrase(pw, "pw", mk2);
    const rec2 = wrapMasterKeyWithRecoveryKey(mk2, recovery);
    const dev2 = wrapMasterKeyForDevice(mk2, "kept", kept.publicKey);
    const vk2 = wrapVaultKey(
      mk2,
      "v1",
      unwrapVaultKey(pw2.mk, "v1", wrappedVK),
    );

    expect(await unwrapMasterKeyWithPassphrase(pw2.wrap, "pw")).toEqual(mk2);
    expect(unwrapMasterKeyWithRecoveryKey(rec2, recovery)).toEqual(mk2);
    expect(unwrapMasterKeyForDevice(dev2, kept.seed)).toEqual(mk2);
    expect(unwrapVaultKey(mk2, "v1", vk2)).toEqual(vk);
    expect(vaultKeyCommitment(unwrapVaultKey(mk2, "v1", vk2))).toEqual(
      vaultKeyCommitment(vk),
    );

    // The revoked device still holds the old MK, which opens none of the new
    // wraps.
    const oldMk = unwrapMasterKeyForDevice(revokedWrap, revoked.seed);
    expect(() => unwrapVaultKey(oldMk, "v1", vk2)).toThrow(DecryptionError);
    expect(oldMk).not.toEqual(mk2);
  });
});

describe("full hierarchy", () => {
  test("passphrase -> MK -> VK -> subkeys, and a second device gets the same keys", async () => {
    const mk = generateMasterKey();
    const keyring = await wrapMasterKeyWithPassphrase(mk, "pw", cheapKdf());
    const vk = generateVaultKey();
    const wrappedVK = wrapVaultKey(mk, "v1", vk);
    const device = generateDeviceKeyPair();
    const deviceWrap = wrapMasterKeyForDevice(mk, "phone", device.publicKey);

    const mkFromPw = await unwrapMasterKeyWithPassphrase(keyring, "pw");
    const mkFromDevice = unwrapMasterKeyForDevice(deviceWrap, device.seed);
    expect(mkFromDevice).toEqual(mkFromPw);
    expect(
      deriveVaultSubkeys(unwrapVaultKey(mkFromDevice, "v1", wrappedVK)),
    ).toEqual(deriveVaultSubkeys(vk));
  });
});
