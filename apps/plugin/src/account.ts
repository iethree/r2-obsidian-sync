// The account side of setup and unlock (plan §6.1): enrolment, the keyring and
// the vault registry, over the same injectable HTTP transport as the sync
// engine's `HttpApiClient`. No Obsidian dependency, so it is tested with a
// fake server.

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import {
  DecryptionError,
  deriveManagementKey,
  deriveVaultSubkeys,
  formatRecoveryKey,
  generateMasterKey,
  generateRecoveryKey,
  generateVaultKey,
  type KdfParams,
  managementMac,
  newKdfParams,
  open,
  randomBytes,
  seal,
  unwrapMasterKeyWithPassphrase,
  unwrapVaultKey,
  wrapMasterKeyWithPassphrase,
  wrapMasterKeyWithRecoveryKey,
  wrapVaultKey,
} from "@privatesync/crypto";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  CreatePairingCodeResponse,
  CreateVaultResponse,
  type DeviceInfo,
  type DeviceWrap,
  type EnrollRequest,
  EnrollResponse,
  ErrorResponse,
  FORMAT_VERSION,
  formatManagementProof,
  GetDeviceResponse,
  GetKeyringResponse,
  type Keyring,
  KeyringConflictResponse,
  ListDevicesResponse,
  ListVaultsResponse,
  MANAGEMENT_PROOF_HEADER,
  managementProofMessage,
  PutKeyringResponse,
  type RotateKeyringRequest,
  RotateKeyringResponse,
  routes,
  type VaultRecord,
} from "@privatesync/protocol";
import { decodeKeyring, encodeKeyring } from "./keyring.ts";
import { sealRegistry } from "./registry.ts";
import { ApiError } from "./sync/api.ts";
import type {
  HttpRequest,
  HttpResponse,
  HttpTransport,
} from "./sync/http-api.ts";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

interface Schema<T> {
  parse(value: unknown): T;
}

/**
 * Trims a server URL and drops trailing slashes. Throws unless it is an
 * `https://` URL, or `http://` to localhost for development.
 */
export function normalizeServerUrl(input: string): string {
  const trimmed = input.trim().replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(
      "Enter the URL of your PrivateSync Worker, for example https://sync.example.com",
    );
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw new Error("The server URL must start with https://");
  }
  return trimmed;
}

/** `wss://…/v1/vaults/:v/ws` for an `https://…` server. */
export function headSocketUrl(serverUrl: string, vaultId: string): string {
  return serverUrl.replace(/^http/, "ws") + routes.ws(vaultId);
}

/**
 * The account routes of §5.1 that setup and unlock need. The sensitive ones
 * (keyring writes, rotation, device wrap writes, revocation) take the
 * management key, HKDF(MK, "r2os/v1/management"), and send a proof made
 * with it (`managementProofMessage`).
 */
export class AccountClient {
  constructor(
    private readonly serverUrl: string,
    private readonly transport: HttpTransport,
    private readonly deviceToken: string | null = null,
    /** The clock management proofs carry. */
    private readonly now: () => number = Date.now,
  ) {}

  /** `POST /v1/enroll`, with the admin secret or a pairing code. */
  async enroll(request: EnrollRequest): Promise<EnrollResponse> {
    const res = await this.send("POST", routes.enroll(), request, false);
    return json(res, EnrollResponse);
  }

  async getKeyring(): Promise<GetKeyringResponse> {
    return json(await this.send("GET", routes.keyring()), GetKeyringResponse);
  }

  /**
   * `PUT /v1/keyring`. `{ok: false}` with the stored version on a 409. It
   * also sends the management key, which the server stores only if the
   * account has none yet.
   */
  async putKeyring(
    expectedVersion: number,
    keyring: Keyring,
    managementKey: Uint8Array,
  ): Promise<{ ok: boolean; version: number }> {
    const res = await this.send(
      "PUT",
      routes.keyring(),
      {
        expectedVersion,
        keyring,
        managementKey: bytesToBase64Url(managementKey),
      },
      true,
      managementKey,
    );
    if (res.status === 409) {
      return {
        ok: false,
        version: parse(res, KeyringConflictResponse).version,
      };
    }
    return { ok: true, version: json(res, PutKeyringResponse).version };
  }

  /**
   * `POST /v1/keyring/rotate`, with a proof under the current management
   * key (the request carries the new one). `{ok: false}` with the error
   * code (`version_mismatch`, `devices_mismatch` or `vaults_mismatch`) on a
   * 409.
   */
  async rotateKeyring(
    request: RotateKeyringRequest,
    managementKey: Uint8Array,
  ): Promise<{ ok: true; version: number } | { ok: false; code: string }> {
    const res = await this.send(
      "POST",
      routes.rotateKeyring(),
      request,
      true,
      managementKey,
    );
    if (res.status === 409) {
      return { ok: false, code: parse(res, ErrorResponse).error.code };
    }
    return { ok: true, version: json(res, RotateKeyringResponse).version };
  }

  /** `POST /v1/pairing-codes`: the server part of a new pairing code. */
  async createPairingCode(): Promise<CreatePairingCodeResponse> {
    return json(
      await this.send("POST", routes.pairingCodes()),
      CreatePairingCodeResponse,
    );
  }

  async listDevices(): Promise<DeviceInfo[]> {
    return json(await this.send("GET", routes.devices()), ListDevicesResponse)
      .devices;
  }

  /** The device's wrap; `null` if it has none (404). */
  async getDevice(deviceId: string): Promise<DeviceWrap | null> {
    const res = await this.send("GET", routes.device(deviceId));
    if (res.status === 404) return null;
    return json(res, GetDeviceResponse);
  }

  async putDevice(wrap: DeviceWrap, managementKey: Uint8Array): Promise<void> {
    ok(
      await this.send(
        "PUT",
        routes.device(wrap.deviceId),
        wrap,
        true,
        managementKey,
      ),
    );
  }

  /** Revokes a device: its token, its wrap and its pairing codes. */
  async deleteDevice(
    deviceId: string,
    managementKey: Uint8Array,
  ): Promise<void> {
    ok(
      await this.send(
        "DELETE",
        routes.device(deviceId),
        undefined,
        true,
        managementKey,
      ),
    );
  }

  async listVaults(): Promise<VaultRecord[]> {
    return json(await this.send("GET", routes.vaults()), ListVaultsResponse)
      .vaults;
  }

  async createVault(record: VaultRecord): Promise<VaultRecord> {
    return json(
      await this.send("POST", routes.vaults(), record),
      CreateVaultResponse,
    );
  }

  private send(
    method: HttpRequest["method"],
    path: string,
    body?: unknown,
    auth = true,
    managementKey?: Uint8Array,
  ): Promise<HttpResponse> {
    const headers: Record<string, string> = {};
    if (auth) {
      if (!this.deviceToken) throw new Error("this device is not enrolled");
      headers.Authorization = `Bearer ${this.deviceToken}`;
    }
    const text = body === undefined ? undefined : JSON.stringify(body);
    if (text !== undefined) headers["Content-Type"] = "application/json";
    if (managementKey) {
      headers[MANAGEMENT_PROOF_HEADER] = this.managementProof(
        managementKey,
        method,
        path,
        text ?? "",
      );
    }
    return this.transport({
      method,
      url: this.serverUrl + path,
      headers,
      body: text,
    });
  }

  private managementProof(
    key: Uint8Array,
    method: string,
    path: string,
    body: string,
  ): string {
    const timestamp = this.now();
    const nonce = bytesToBase64Url(randomBytes(16));
    const message = managementProofMessage({
      method,
      path,
      bodySha256: bytesToHex(sha256(encoder.encode(body))),
      timestamp,
      nonce,
    });
    return formatManagementProof({
      timestamp,
      nonce,
      mac: bytesToBase64Url(managementMac(key, message)),
    });
  }
}

/**
 * True for the server's refusal of a management proof made with a key it
 * does not hold: the MK it came from was rotated on another device.
 */
export function isStaleManagementKey(e: unknown): boolean {
  return (
    e instanceof ApiError &&
    e.status === 403 &&
    e.code === "invalid_management_proof"
  );
}

function ok(res: HttpResponse): void {
  if (res.status >= 200 && res.status < 300) return;
  let code = "http_error";
  let message = "";
  try {
    const err = ErrorResponse.parse(JSON.parse(decoder.decode(res.body)));
    code = err.error.code;
    message = err.error.message;
  } catch {
    // Not an ErrorResponse body; report the status alone.
  }
  throw new ApiError(res.status, code, message);
}

function json<T>(res: HttpResponse, schema: Schema<T>): T {
  ok(res);
  return parse(res, schema);
}

function parse<T>(res: HttpResponse, schema: Schema<T>): T {
  try {
    return schema.parse(JSON.parse(decoder.decode(res.body)));
  } catch {
    throw new ApiError(res.status, "bad_response", "malformed response body");
  }
}

// --------------------------------------------------------------- keyring

/** `PUT /v1/keyring` found a keyring already there. */
export class AccountExistsError extends Error {
  constructor() {
    super("This server already has an account. Unlock it instead.");
    this.name = "AccountExistsError";
  }
}

/** The server has no keyring yet. */
export class NoAccountError extends Error {
  constructor() {
    super("This server has no account yet. Create one first.");
    this.name = "NoAccountError";
  }
}

export class WrongPassphraseError extends Error {
  constructor() {
    super("Wrong passphrase");
    this.name = "WrongPassphraseError";
  }
}

/** The shortest passphrase setup and a passphrase reset accept. */
export const MIN_PASSPHRASE_LENGTH = 12;

/**
 * Checks a new passphrase and its confirmation. Throws with a message for
 * the user if it is too short or the two do not match.
 */
export function checkNewPassphrase(passphrase: string, confirm: string): void {
  if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Use at least ${MIN_PASSPHRASE_LENGTH} characters.`);
  }
  if (passphrase !== confirm) throw new Error("The passphrases do not match.");
}

export interface CreatedAccount {
  mk: Uint8Array;
  /** The printable recovery key. Show it once; it is not stored anywhere. */
  recoveryKey: string;
}

/**
 * Creates the account: a new MK, wrapped under the passphrase and under a new
 * recovery key, with an empty device registry, stored as keyring version 1.
 * The same write sets the account's management key. Fails with
 * {@link AccountExistsError} if the server already has a keyring.
 */
export async function createAccount(
  client: AccountClient,
  passphrase: string,
  kdf: KdfParams = newKdfParams(),
): Promise<CreatedAccount> {
  const mk = generateMasterKey();
  const recovery = generateRecoveryKey();
  const wrap = await wrapMasterKeyWithPassphrase(mk, passphrase, kdf);
  const keyring: Keyring = {
    ...encodeKeyring(wrap, wrapMasterKeyWithRecoveryKey(mk, recovery)),
    deviceRegistry: sealRegistry(mk, {
      v: FORMAT_VERSION,
      version: 1,
      devices: [],
    }),
  };
  if ((await client.getKeyring()).keyring) throw new AccountExistsError();
  const managementKey = deriveManagementKey(mk);
  let result: { ok: boolean };
  try {
    result = await client.putKeyring(0, keyring, managementKey);
  } catch (e) {
    // Another device created the account first: its key signs, not ours.
    if (isStaleManagementKey(e)) throw new AccountExistsError();
    throw e;
  } finally {
    managementKey.fill(0);
  }
  if (!result.ok) throw new AccountExistsError();
  const recoveryKey = formatRecoveryKey(recovery);
  recovery.fill(0);
  return { mk, recoveryKey };
}

/** True if the server has a keyring, so setup should unlock, not create. */
export async function hasAccount(client: AccountClient): Promise<boolean> {
  return (await client.getKeyring()).keyring !== null;
}

/** Unwraps MK from the server's keyring with the passphrase. */
export async function unlockAccount(
  client: AccountClient,
  passphrase: string,
): Promise<Uint8Array> {
  const { keyring } = await client.getKeyring();
  if (!keyring) throw new NoAccountError();
  const { passphrase: wrap } = decodeKeyring(keyring);
  try {
    return await unwrapMasterKeyWithPassphrase(wrap, passphrase);
  } catch (e) {
    if (e instanceof DecryptionError) throw new WrongPassphraseError();
    throw e;
  }
}

// ---------------------------------------------------------------- vaults

/** A vault from the registry, with its name decrypted. */
export interface RemoteVault {
  vaultId: string;
  name: string;
  record: VaultRecord;
}

/**
 * The vault name is sealed under the vault's k_meta, with the vault ID as both
 * the AAD vault and object ID, so a record's name cannot be moved to another
 * vault.
 */
const vaultNameCtx = (vaultId: string) =>
  ({ vaultId, type: "vault-name", id: vaultId }) as const;

/** Unwraps a vault's key from its registry record. */
export function openVaultKey(
  mk: Uint8Array,
  record: Pick<VaultRecord, "vaultId" | "wrappedVK">,
): Uint8Array {
  return unwrapVaultKey(mk, record.vaultId, base64UrlToBytes(record.wrappedVK));
}

function decryptVaultName(vk: Uint8Array, record: VaultRecord): string {
  const { meta } = deriveVaultSubkeys(vk);
  const name = open(
    meta,
    base64UrlToBytes(record.encName),
    vaultNameCtx(record.vaultId),
  );
  return decoder.decode(name);
}

/**
 * Every vault in the registry. A vault whose key or name does not open under
 * this MK is left out (it belongs to a rotated or foreign key).
 */
export async function listRemoteVaults(
  client: AccountClient,
  mk: Uint8Array,
): Promise<RemoteVault[]> {
  const out: RemoteVault[] = [];
  for (const record of await client.listVaults()) {
    try {
      const vk = openVaultKey(mk, record);
      out.push({
        vaultId: record.vaultId,
        name: decryptVaultName(vk, record),
        record,
      });
      vk.fill(0);
    } catch (e) {
      if (!(e instanceof DecryptionError)) throw e;
    }
  }
  return out;
}

/** Creates a vault with a new random ID and key, and registers it. */
export async function createRemoteVault(
  client: AccountClient,
  mk: Uint8Array,
  name: string,
): Promise<RemoteVault> {
  const vaultId = bytesToBase64Url(randomBytes(16));
  const vk = generateVaultKey();
  const { meta } = deriveVaultSubkeys(vk);
  const record: VaultRecord = {
    v: FORMAT_VERSION,
    vaultId,
    encName: bytesToBase64Url(
      seal(meta, encoder.encode(name), vaultNameCtx(vaultId)),
    ),
    wrappedVK: bytesToBase64Url(wrapVaultKey(mk, vaultId, vk)),
  };
  vk.fill(0);
  const created = await client.createVault(record);
  return { vaultId, name, record: created };
}
