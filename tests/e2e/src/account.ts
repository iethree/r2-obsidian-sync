// The account side of setup (plan §3.2, §6.1), done the way a device does it
// and over the Worker's real routes: enrolment with the admin secret or a
// pairing code, the passphrase keyring, a device's X-Wing wrap of MK, and the
// vault registry with wrapped vault keys and encrypted names.

import {
  type DeviceKeyPair,
  deriveVaultSubkeys,
  generateDeviceKeyPair,
  generateMasterKey,
  generateVaultKey,
  newKdfParams,
  open,
  randomBytes,
  seal,
  unwrapMasterKeyForDevice,
  unwrapMasterKeyWithPassphrase,
  unwrapVaultKey,
  type VaultSubkeys,
  wrapMasterKeyForDevice,
  wrapMasterKeyWithPassphrase,
  wrapVaultKey,
} from "@r2os/crypto";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  CreatePairingCodeResponse,
  EnrollResponse,
  ErrorResponse,
  GetDeviceResponse,
  GetKeyringResponse,
  type Keyring,
  ListVaultsResponse,
  PutKeyringResponse,
  routes,
  type VaultRecord,
} from "@r2os/protocol";
import { ADMIN_SECRET, BASE_URL, type InProcessWorker } from "./worker.ts";

/** Argon2id cost for tests: valid, but cheap enough to run many times. */
const TEST_KDF_COST = { m: 1024, t: 1, p: 1 };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A non-2xx response from an account route. */
export class AccountApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`${status} ${code}`);
    this.name = "AccountApiError";
  }
}

interface Schema<T> {
  parse(value: unknown): T;
}

/** The account routes of §5.1, with an optional device token. */
export class AccountClient {
  constructor(
    private readonly worker: InProcessWorker,
    readonly token: string | null = null,
  ) {}

  withToken(token: string): AccountClient {
    return new AccountClient(this.worker, token);
  }

  enrollAdmin(): Promise<EnrollResponse> {
    return this.json("POST", routes.enroll(), EnrollResponse, {
      kind: "admin",
      adminSecret: ADMIN_SECRET,
    });
  }

  enrollWithPairingCode(pairingCode: string): Promise<EnrollResponse> {
    return this.json("POST", routes.enroll(), EnrollResponse, {
      kind: "pairing",
      pairingCode,
    });
  }

  async createPairingCode(): Promise<string> {
    const res = await this.json(
      "POST",
      routes.pairingCodes(),
      CreatePairingCodeResponse,
    );
    return res.pairingCode;
  }

  getKeyring(): Promise<GetKeyringResponse> {
    return this.json("GET", routes.keyring(), GetKeyringResponse);
  }

  async putKeyring(expectedVersion: number, keyring: Keyring): Promise<number> {
    const res = await this.json("PUT", routes.keyring(), PutKeyringResponse, {
      expectedVersion,
      keyring,
    });
    return res.version;
  }

  getDevice(deviceId: string): Promise<GetDeviceResponse> {
    return this.json("GET", routes.device(deviceId), GetDeviceResponse);
  }

  async putDevice(wrap: GetDeviceResponse): Promise<void> {
    await this.call("PUT", routes.device(wrap.deviceId), wrap);
  }

  /** Revokes a device (plan §3.2): its wrap and token stop working. */
  async deleteDevice(deviceId: string): Promise<void> {
    await this.call("DELETE", routes.device(deviceId));
  }

  async listVaults(): Promise<VaultRecord[]> {
    return (await this.json("GET", routes.vaults(), ListVaultsResponse)).vaults;
  }

  async createVault(record: VaultRecord): Promise<void> {
    await this.call("POST", routes.vaults(), record);
  }

  /** Sends a request; throws {@link AccountApiError} unless it is 2xx. */
  async call(method: string, path: string, body?: unknown): Promise<Response> {
    const headers = new Headers();
    if (this.token !== null)
      headers.set("Authorization", `Bearer ${this.token}`);
    if (body !== undefined) headers.set("Content-Type", "application/json");
    const res = await this.worker.fetch(
      new Request(BASE_URL + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    if (!res.ok) {
      const text = await res.text();
      let code = "http_error";
      try {
        code = ErrorResponse.parse(JSON.parse(text)).error.code;
      } catch {
        // Not an error body; the status says enough.
      }
      throw new AccountApiError(res.status, code);
    }
    return res;
  }

  private async json<T>(
    method: string,
    path: string,
    schema: Schema<T>,
    body?: unknown,
  ): Promise<T> {
    const res = await this.call(method, path, body);
    return schema.parse(await res.json());
  }
}

/** An enrolled, unlocked device: what the plugin keeps after setup. */
export interface EnrolledDevice {
  deviceId: string;
  deviceToken: string;
  /** The device's X-Wing key pair; the seed never leaves the device. */
  keyPair: DeviceKeyPair;
  mk: Uint8Array;
  client: AccountClient;
}

/**
 * The first device: enrols with the admin secret, creates MK, stores the
 * passphrase keyring and wraps MK to its own X-Wing key.
 */
export async function createAccount(
  worker: InProcessWorker,
  passphrase: string,
): Promise<EnrolledDevice> {
  const anonymous = new AccountClient(worker);
  const { deviceId, deviceToken } = await anonymous.enrollAdmin();
  const client = anonymous.withToken(deviceToken);

  const mk = generateMasterKey();
  const wrap = await wrapMasterKeyWithPassphrase(
    mk,
    passphrase,
    newKdfParams(TEST_KDF_COST),
  );
  const { version, keyring } = await client.getKeyring();
  if (keyring !== null) throw new Error("a new account has no keyring");
  await client.putKeyring(version, {
    v: 1,
    kdf: { ...wrap.kdf, salt: bytesToBase64Url(wrap.kdf.salt) },
    wrappedMK: bytesToBase64Url(wrap.wrappedMK),
  });

  return registerDeviceKey({ deviceId, deviceToken, client, mk });
}

/**
 * A later device: `existing` mints a pairing code, the new device enrols with
 * it, unlocks MK from the keyring with the passphrase and wraps MK to its own
 * X-Wing key.
 */
export async function pairDevice(
  worker: InProcessWorker,
  existing: EnrolledDevice,
  passphrase: string,
): Promise<EnrolledDevice> {
  const pairingCode = await existing.client.createPairingCode();
  const { deviceId, deviceToken } = await new AccountClient(
    worker,
  ).enrollWithPairingCode(pairingCode);
  const client = new AccountClient(worker, deviceToken);

  const { keyring } = await client.getKeyring();
  if (!keyring) throw new Error("the account has no keyring");
  const mk = await unwrapMasterKeyWithPassphrase(
    {
      kdf: { ...keyring.kdf, salt: base64UrlToBytes(keyring.kdf.salt) },
      wrappedMK: base64UrlToBytes(keyring.wrappedMK),
    },
    passphrase,
  );
  return registerDeviceKey({ deviceId, deviceToken, client, mk });
}

/**
 * Wraps MK to a new X-Wing key pair, stores the wrap, and unlocks again from
 * the stored wrap the way the device does on its next start.
 */
async function registerDeviceKey(
  device: Omit<EnrolledDevice, "keyPair">,
): Promise<EnrolledDevice> {
  const keyPair = generateDeviceKeyPair();
  const wrap = wrapMasterKeyForDevice(
    device.mk,
    device.deviceId,
    keyPair.publicKey,
  );
  await device.client.putDevice({
    v: 1,
    deviceId: wrap.deviceId,
    xwingPublicKey: bytesToBase64Url(wrap.xwingPublicKey),
    kemCiphertext: bytesToBase64Url(wrap.kemCiphertext),
    wrappedMK: bytesToBase64Url(wrap.wrappedMK),
  });
  const mk = await unlockWithDeviceKey(device.client, device.deviceId, keyPair);
  return { ...device, keyPair, mk };
}

/** Fetches the device's wrap and unwraps MK with its X-Wing seed. */
export async function unlockWithDeviceKey(
  client: AccountClient,
  deviceId: string,
  keyPair: DeviceKeyPair,
): Promise<Uint8Array> {
  const stored = await client.getDevice(deviceId);
  return unwrapMasterKeyForDevice(
    {
      deviceId: stored.deviceId,
      xwingPublicKey: base64UrlToBytes(stored.xwingPublicKey),
      kemCiphertext: base64UrlToBytes(stored.kemCiphertext),
      wrappedMK: base64UrlToBytes(stored.wrappedMK),
    },
    keyPair.seed,
  );
}

/** A remote vault as a device sees it once unlocked. */
export interface OpenVault {
  vaultId: string;
  name: string;
  keys: VaultSubkeys;
}

/** Creates a vault: a fresh VK wrapped under MK, and the name under k_meta. */
export async function createVault(
  device: EnrolledDevice,
  name: string,
): Promise<OpenVault> {
  const vaultId = `vault_${bytesToBase64Url(randomBytes(12))}`;
  const vk = generateVaultKey();
  const keys = deriveVaultSubkeys(vk);
  await device.client.createVault({
    v: 1,
    vaultId,
    encName: bytesToBase64Url(
      seal(keys.meta, encoder.encode(name), {
        vaultId,
        type: "vault-name",
        id: vaultId,
      }),
    ),
    wrappedVK: bytesToBase64Url(wrapVaultKey(device.mk, vaultId, vk)),
  });
  return { vaultId, name, keys };
}

/** Finds a vault by name in the registry and unwraps its key. */
export async function openVault(
  device: EnrolledDevice,
  name: string,
): Promise<OpenVault> {
  for (const record of await device.client.listVaults()) {
    const vk = unwrapVaultKey(
      device.mk,
      record.vaultId,
      base64UrlToBytes(record.wrappedVK),
    );
    const keys = deriveVaultSubkeys(vk);
    const decrypted = decoder.decode(
      open(keys.meta, base64UrlToBytes(record.encName), {
        vaultId: record.vaultId,
        type: "vault-name",
        id: record.vaultId,
      }),
    );
    if (decrypted === name) return { vaultId: record.vaultId, name, keys };
  }
  throw new Error(`no vault named ${name}`);
}
