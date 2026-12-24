import { describe, expect, test } from "bun:test";
import { bytesToHex, utf8Encode } from "./bytes.ts";
import {
  argon2id,
  DEFAULT_KDF_COST,
  deriveKeyFromPassphrase,
  type KdfParams,
  kdfParamsId,
  newKdfParams,
  validateKdfParams,
} from "./kdf.ts";

const salt = utf8Encode("somesalt");
const params = (t: number, mLog2: number, p: number): KdfParams => ({
  alg: "argon2id",
  m: 2 ** mLog2,
  t,
  p,
  salt,
});

// Argon2id v1.3 vectors from the reference implementation's test suite
// (phc-winner-argon2 src/test.c), password "password", salt "somesalt".
const REFERENCE_VECTORS = [
  {
    t: 2,
    mLog2: 8,
    p: 1,
    hex: "9dfeb910e80bad0311fee20f9c0e2b12c17987b4cac90c2ef54d5b3021c68bfe",
  },
  {
    t: 2,
    mLog2: 8,
    p: 2,
    hex: "6d093c501fd5999645e0ea3bf620d7b8be7fd2db59c20d9fff9539da2bf57037",
  },
  {
    t: 2,
    mLog2: 16,
    p: 1,
    hex: "09316115d5cf24ed5a15a31a3ba326e5cf32edc24702987c02b6566f61913cf7",
  },
  {
    t: 1,
    mLog2: 16,
    p: 1,
    hex: "f6a5adc1ba723dddef9b5ac1d464e180fcd9dffc9d1cbf76cca2fed795d9ca98",
  },
];

describe("argon2id known answers", () => {
  for (const backend of ["wasm", "js"] as const) {
    for (const v of REFERENCE_VECTORS) {
      // The pure-JS backend is slow at 64 MiB; one large vector is enough for it.
      if (backend === "js" && v.mLog2 === 16 && v.t !== 1) continue;
      test(`${backend}: t=${v.t} m=2^${v.mLog2} p=${v.p}`, async () => {
        const out = await argon2id(
          utf8Encode("password"),
          params(v.t, v.mLog2, v.p),
          32,
          backend,
        );
        expect(bytesToHex(out)).toBe(v.hex);
      });
    }
  }

  test("auto backend matches", async () => {
    const out = await argon2id(utf8Encode("password"), params(2, 8, 1));
    expect(bytesToHex(out)).toBe(REFERENCE_VECTORS[0]!.hex);
  });
});

describe("passphrase KDF", () => {
  const cheap = { m: 256, t: 1, p: 1 };

  test("normalizes the passphrase to NFC", async () => {
    const kdf = newKdfParams(cheap);
    const nfc = "caf\u00e9";
    const nfd = "cafe\u0301";
    expect(await deriveKeyFromPassphrase(nfd, kdf)).toEqual(
      await deriveKeyFromPassphrase(nfc, kdf),
    );
  });

  test("different salts give different keys", async () => {
    const a = await deriveKeyFromPassphrase("pw", newKdfParams(cheap));
    const b = await deriveKeyFromPassphrase("pw", newKdfParams(cheap));
    expect(a).toHaveLength(32);
    expect(a).not.toEqual(b);
  });
});

describe("KDF parameters", () => {
  test("defaults: m=64MiB, t=3, p=1, 16-byte random salt", () => {
    const a = newKdfParams();
    const b = newKdfParams();
    expect(DEFAULT_KDF_COST).toEqual({ m: 65536, t: 3, p: 1 });
    expect(a).toMatchObject({ alg: "argon2id", m: 65536, t: 3, p: 1 });
    expect(a.salt).toHaveLength(16);
    expect(a.salt).not.toEqual(b.salt);
  });

  test("kdfParamsId is canonical", () => {
    const id = kdfParamsId(params(3, 16, 1));
    expect(id).toBe("argon2id$v=19$m=65536,t=3,p=1$onxw2zltmfwhi");
  });

  test("rejects malformed or excessive parameters", () => {
    const ok = params(3, 16, 1);
    const bad: unknown[] = [
      { ...ok, alg: "argon2i" },
      { ...ok, t: 0 },
      { ...ok, t: 1.5 },
      { ...ok, t: 65 },
      { ...ok, p: 0 },
      { ...ok, p: 17 },
      { ...ok, m: 7 },
      { ...ok, m: 2 ** 20 + 1 },
      { ...ok, m: "65536" },
      { ...ok, salt: new Uint8Array(7) },
      { ...ok, salt: new Uint8Array(65) },
    ];
    expect(() => validateKdfParams(ok)).not.toThrow();
    for (const b of bad) {
      expect(() => validateKdfParams(b as KdfParams)).toThrow();
    }
  });
});
