/**
 * Argon2id passphrase KDF (technical plan §3.2). The parameters travel with
 * the keyring, so they can be retuned for mobile without breaking existing
 * data.
 *
 * Two backends compute the same function:
 * - `wasm`: hash-wasm (WebAssembly embedded as base64, no Node APIs). Much
 *   faster, especially on phones.
 * - `js`: `@noble/hashes` argon2id in pure JS. Used when WebAssembly is
 *   unavailable, for example in iOS Lockdown Mode.
 */

import { argon2idAsync } from "@noble/hashes/argon2.js";
import { argon2id as argon2idWasm } from "hash-wasm";
import { base32Encode } from "./base32.ts";
import { randomBytes, utf8Encode } from "./bytes.ts";

export interface KdfParams {
  alg: "argon2id";
  /** Memory in KiB. */
  m: number;
  /** Iterations. */
  t: number;
  /** Parallelism (lanes). */
  p: number;
  salt: Uint8Array;
}

export const SALT_LENGTH = 16;

/**
 * m = 64 MiB, t = 3, p = 1: RFC 9106's second recommended option, with one
 * lane because both backends run single-threaded (more lanes would cost the
 * same time and add nothing). Chosen to unlock in about 1–2 s on a mid-range
 * phone (plan §6.6, card #13):
 *
 * - wasm on an Apple M5 Pro: 91 ms (t = 2: 61 ms, t = 4: 127 ms,
 *   m = 128 MiB t = 3: 191 ms); pure JS: 247 ms.
 * - A published browser measurement puts m = 32 MB, t = 2 at about 155 ms on
 *   a Pixel 8 and an iPhone 15. This cost is three times that work, so about
 *   0.45 s on those phones (about 5x the M5 Pro), and 1–1.5 s on a mid-range
 *   phone two to three times slower.
 * - 64 MiB is also the most memory we want to ask of an older phone's
 *   WebView for a few seconds.
 *
 * The JS fallback (WebAssembly blocked, as in iOS Lockdown Mode, which also
 * turns off the JIT) is far slower; see docs/mobile-testing.md. The cost is
 * stored in each keyring (`kdf`), so changing it here affects only keyrings
 * made afterwards, and existing ones keep unlocking. The plugin's
 * "Run crypto benchmark" command measures it on a real device.
 */
export const DEFAULT_KDF_COST = Object.freeze({ m: 64 * 1024, t: 3, p: 1 });

/** Bounds enforced on parameters read from a keyring, so a bad keyring can't exhaust memory or CPU. */
export const KDF_LIMITS = Object.freeze({
  maxM: 1024 * 1024, // 1 GiB
  maxT: 64,
  maxP: 16,
  minSaltLength: 8,
  maxSaltLength: 64,
});

export type Argon2Backend = "auto" | "wasm" | "js";

/** Fresh parameters with a random 16-byte salt and the default (or given) cost. */
export function newKdfParams(
  cost: Partial<Pick<KdfParams, "m" | "t" | "p">> = {},
): KdfParams {
  const params: KdfParams = {
    alg: "argon2id",
    ...DEFAULT_KDF_COST,
    ...cost,
    salt: randomBytes(SALT_LENGTH),
  };
  validateKdfParams(params);
  return params;
}

/** Throws if the parameters are malformed or outside {@link KDF_LIMITS}. */
export function validateKdfParams(params: KdfParams): void {
  const { alg, m, t, p, salt } = params;
  if (alg !== "argon2id") throw new Error(`unsupported KDF: ${String(alg)}`);
  const isInt = (n: unknown, lo: number, hi: number) =>
    typeof n === "number" && Number.isInteger(n) && n >= lo && n <= hi;
  if (!isInt(p, 1, KDF_LIMITS.maxP)) throw new RangeError("argon2id: bad p");
  if (!isInt(t, 1, KDF_LIMITS.maxT)) throw new RangeError("argon2id: bad t");
  if (!isInt(m, 8 * p, KDF_LIMITS.maxM))
    throw new RangeError("argon2id: bad m");
  if (
    !(salt instanceof Uint8Array) ||
    salt.length < KDF_LIMITS.minSaltLength ||
    salt.length > KDF_LIMITS.maxSaltLength
  ) {
    throw new RangeError("argon2id: bad salt length");
  }
}

/**
 * A canonical string for the parameters, PHC-style:
 * `argon2id$v=19$m=65536,t=3,p=1$<base32 salt>`. Used to bind the parameters
 * into the AAD of the passphrase wrap.
 */
export function kdfParamsId(params: KdfParams): string {
  validateKdfParams(params);
  const { m, t, p, salt } = params;
  return `argon2id$v=19$m=${m},t=${t},p=${p}$${base32Encode(salt)}`;
}

/**
 * Unicode NFC, as in RFC 8265's OpaqueString profile, so the same passphrase
 * typed on different keyboards or OSes gives the same bytes.
 */
export function normalizePassphrase(passphrase: string): string {
  return passphrase.normalize("NFC");
}

/** Raw Argon2id (version 0x13) over bytes. */
export async function argon2id(
  password: Uint8Array,
  params: KdfParams,
  dkLen = 32,
  backend: Argon2Backend = "auto",
): Promise<Uint8Array<ArrayBuffer>> {
  validateKdfParams(params);
  const { m, t, p, salt } = params;
  const useWasm =
    backend === "wasm" ||
    (backend === "auto" && typeof WebAssembly === "object");
  if (useWasm) {
    try {
      const out = await argon2idWasm({
        password,
        salt,
        iterations: t,
        memorySize: m,
        parallelism: p,
        hashLength: dkLen,
        outputType: "binary",
      });
      return new Uint8Array(out);
    } catch (e) {
      if (backend === "wasm") throw e;
      // Fall through to the JS backend: WebAssembly may exist but be blocked.
    }
  }
  return argon2idAsync(password, salt, { m, t, p, dkLen });
}

/** Derives the 32-byte passphrase KEK. */
export function deriveKeyFromPassphrase(
  passphrase: string,
  params: KdfParams,
  backend: Argon2Backend = "auto",
): Promise<Uint8Array<ArrayBuffer>> {
  return argon2id(
    utf8Encode(normalizePassphrase(passphrase)),
    params,
    32,
    backend,
  );
}

/**
 * The backend that `"auto"` uses on this device: `"wasm"` if hash-wasm runs,
 * else `"js"` (WebAssembly missing or blocked, for example in iOS Lockdown
 * Mode). Runs a tiny Argon2id to find out.
 */
export async function detectArgon2Backend(): Promise<"wasm" | "js"> {
  if (typeof WebAssembly !== "object") return "js";
  try {
    await argon2idWasm({
      password: new Uint8Array(1),
      salt: new Uint8Array(KDF_LIMITS.minSaltLength),
      iterations: 1,
      memorySize: 8,
      parallelism: 1,
      hashLength: 32,
      outputType: "binary",
    });
    return "wasm";
  } catch {
    return "js";
  }
}
