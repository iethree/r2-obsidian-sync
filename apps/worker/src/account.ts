// AccountDO's logic (§5.1): device enrolment and tokens, pairing codes, the
// keyring, device wraps and the vault registry. There is one account, so one
// AccountDO instance holds all of it. Written against `SqlExecutor` and
// `Clock` so it runs under `bun test` with `bun:sqlite`.
//
// Keyring writes, rotation, device wrap writes, revocation and cleanup need a
// management proof as well as the device token: an HMAC under the account's
// management key, HKDF(MK, "r2os/v1/management"), which only a device that
// holds MK can make (see `managementProofMessage` in the protocol). The key is
// checked, the nonce used up and the write done in one transaction, so a
// rotation that replaces the key cannot race a request made with the old one.
// Cleanup writes to VaultDO, so for it only the check is made here
// (`authorize`).

import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  type CreatePairingCodeResponse,
  type DeviceInfo,
  type DeviceWrap,
  type EnrollResponse,
  type GetKeyringResponse,
  type Keyring,
  MANAGEMENT_PROOF_MAX_SKEW_MS,
  managementProofMessage,
  parseManagementProof,
  type PutKeyringRequest,
  type RotateKeyringRequest,
  type VaultRecord,
} from "@privatesync/protocol";
import {
  newDeviceId,
  newDeviceToken,
  newPairingCode,
  normalizePairingCode,
  sha256Hex,
} from "./secrets.ts";
import { migrate, type Clock, type SqlExecutor } from "./sql.ts";

/** How long a pairing code stays valid. */
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;

/**
 * Why a management proof was refused. `missing`: no proof (an old client).
 * `not_set_up`: the account has no management key yet. `expired`: the
 * proof's time is too far from the server's clock. `replayed`: its nonce was
 * used before. `invalid`: anything else.
 */
export type ManagementDenial =
  "missing" | "not_set_up" | "invalid" | "expired" | "replayed";

/** The parts of a request a management proof covers, and the proof. */
export interface ManagementRequest {
  method: string;
  /** The URL path, without the query. */
  path: string;
  /** SHA-256 of the body as lower-case hex; of "" if there is none. */
  bodySha256: string;
  /** The `MANAGEMENT_PROOF_HEADER` value, or `null`. */
  proof: string | null;
}

/** A sensitive write refused for its management proof. Nothing changed. */
export type Denied = { ok: false; denied: ManagementDenial };

/**
 * `stale`: `expectedVersion` was not the stored `version`.
 * `registry_required`: the stored keyring has a device registry and the new
 * one has none.
 */
export type PutKeyringResult =
  | { ok: true; version: number }
  | { ok: false; error: "stale"; version: number }
  | { ok: false; error: "registry_required" }
  | Denied;

/** The result of a device wrap write or a revocation. */
export type DeviceWriteResult =
  { ok: true } | { ok: false; error: "not_found" } | Denied;

/** The X-Wing public key a pairing device enrols with, and its proof. */
export interface EnrolmentKey {
  xwingPublicKey: string;
  keyProof: string;
}

/**
 * The result of a rotation. `ok: false` says what no longer matched; nothing
 * was written.
 */
export type RotateKeyringResult =
  | { ok: true; version: number }
  | { ok: false; mismatch: "version" | "devices" | "vaults" }
  | Denied;

/**
 * What the Worker's routes need from the account. `AccountDO` exposes it over
 * RPC; tests call an {@link AccountService} directly. Arguments have been
 * validated against the protocol schemas already.
 */
export interface AccountApi {
  /** Enrols a new device. The caller has checked `ADMIN_SECRET`. */
  enrollWithAdminSecret(): Promise<EnrollResponse>;
  /**
   * Enrols a new device with a pairing code and uses the code up. Records the
   * device's X-Wing key and proof, and the device that minted the code, for
   * that device to find with {@link listDevices}. `null` if the code is
   * unknown, used or expired.
   */
  enrollWithPairingCode(
    pairingCode: string,
    key: EnrolmentKey,
  ): Promise<EnrollResponse | null>;
  /** The ID of the device the token belongs to; `null` if none (or revoked). */
  authenticate(deviceToken: string): Promise<string | null>;
  /** Mints a one-time pairing code on behalf of device `createdBy`. */
  createPairingCode(createdBy: string): Promise<CreatePairingCodeResponse>;
  getKeyring(): Promise<GetKeyringResponse>;
  /**
   * Stores the keyring if the stored version equals `expectedVersion` and
   * the management proof verifies. While the account has no management key,
   * the request's `managementKey` is stored and the proof is checked
   * against it.
   */
  putKeyring(
    request: PutKeyringRequest,
    auth: ManagementRequest,
  ): Promise<PutKeyringResult>;
  /**
   * Replaces the keyring, the management key, every device wrap and every
   * vault's `wrappedVK` in one transaction, if the proof verifies under the
   * current management key and the version, the set of wrapped devices and
   * the set of vaults all still match the request.
   */
  rotateKeyring(
    request: RotateKeyringRequest,
    auth: ManagementRequest,
  ): Promise<RotateKeyringResult>;
  /** Every enrolled device, oldest first. */
  listDevices(): Promise<DeviceInfo[]>;
  /** `null` if the device has no wrap or does not exist. */
  getDeviceWrap(deviceId: string): Promise<DeviceWrap | null>;
  /** Stores the wrap of `wrap.deviceId`, if the management proof verifies. */
  putDeviceWrap(
    wrap: DeviceWrap,
    auth: ManagementRequest,
  ): Promise<DeviceWriteResult>;
  /**
   * Revokes a device, if the management proof verifies: deletes its token,
   * its wrap and the pairing codes it minted.
   */
  deleteDevice(
    deviceId: string,
    auth: ManagementRequest,
  ): Promise<DeviceWriteResult>;
  /** Every vault, oldest first. */
  listVaults(): Promise<VaultRecord[]>;
  /** Adds a vault; `false` if its ID is taken. */
  createVault(record: VaultRecord, createdBy: string): Promise<boolean>;
  /** True if the vault is in the registry. Only those vaults can be used. */
  hasVault(vaultId: string): Promise<boolean>;
  /**
   * Checks the management proof of a request whose write is made elsewhere,
   * and uses up its nonce. `null` if it verifies.
   */
  authorize(auth: ManagementRequest): Promise<ManagementDenial | null>;
}

const MIGRATIONS = [
  [
    `CREATE TABLE devices (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      enrolled_via TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      wrap TEXT
    )`,
    `CREATE TABLE pairing_codes (
      code_hash TEXT PRIMARY KEY,
      created_by TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`,
    `CREATE TABLE keyring (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      version INTEGER NOT NULL,
      keyring TEXT NOT NULL
    )`,
    `CREATE TABLE vaults (
      vault_id TEXT PRIMARY KEY,
      record TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`,
  ],
  [
    // The device whose pairing code a device used, and the X-Wing key and
    // proof it enrolled with (JSON `EnrolmentKey`).
    "ALTER TABLE devices ADD COLUMN paired_by TEXT",
    "ALTER TABLE devices ADD COLUMN enrolment_key TEXT",
  ],
  [
    // The management key (base64url). NULL for accounts made before
    // management proofs, until a device sets it.
    "ALTER TABLE keyring ADD COLUMN management_key TEXT",
    // Nonces of accepted management proofs, kept until the proof's time is
    // out of the allowed skew, so each proof works once.
    `CREATE TABLE management_nonces (
      nonce TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    )`,
  ],
];

interface KeyringRow {
  [column: string]: string | number | null;
  version: number;
  keyring: string;
  management_key: string | null;
}

interface DeviceRow {
  [column: string]: string | number | null;
  id: string;
  enrolled_via: string;
  created_at: number;
  wrap: string | null;
  paired_by: string | null;
  enrolment_key: string | null;
}

export class AccountService implements AccountApi {
  constructor(
    private readonly sql: SqlExecutor,
    private readonly clock: Clock,
  ) {
    migrate(sql, MIGRATIONS);
  }

  async enrollWithAdminSecret(): Promise<EnrollResponse> {
    const enrolment = await newEnrolment();
    this.sql.transaction(() => this.insertDevice(enrolment, "admin"));
    return enrolment.response;
  }

  async enrollWithPairingCode(
    pairingCode: string,
    key: EnrolmentKey,
  ): Promise<EnrollResponse | null> {
    const codeHash = await sha256Hex(normalizePairingCode(pairingCode));
    const enrolment = await newEnrolment();
    // Hashing is async, so it happens first; the check, the use and the insert
    // then run in one transaction with no await between them.
    return this.sql.transaction(() => {
      const now = this.clock.now();
      this.deleteExpiredPairingCodes(now);
      const used = this.sql.exec<{ created_by: string }>(
        "DELETE FROM pairing_codes WHERE code_hash = ? AND expires_at > ? RETURNING created_by",
        codeHash,
        now,
      )[0];
      if (!used) return null;
      this.insertDevice(enrolment, "pairing", used.created_by, key);
      return enrolment.response;
    });
  }

  async authenticate(deviceToken: string): Promise<string | null> {
    const tokenHash = await sha256Hex(deviceToken);
    const row = this.sql.exec<{ id: string }>(
      "SELECT id FROM devices WHERE token_hash = ?",
      tokenHash,
    )[0];
    return row?.id ?? null;
  }

  async createPairingCode(
    createdBy: string,
  ): Promise<CreatePairingCodeResponse> {
    const pairingCode = newPairingCode();
    const codeHash = await sha256Hex(normalizePairingCode(pairingCode));
    const now = this.clock.now();
    const expiresAt = now + PAIRING_CODE_TTL_MS;
    this.sql.transaction(() => {
      this.deleteExpiredPairingCodes(now);
      this.sql.exec(
        "INSERT INTO pairing_codes (code_hash, created_by, expires_at) VALUES (?, ?, ?)",
        codeHash,
        createdBy,
        expiresAt,
      );
    });
    return { pairingCode, expiresAt };
  }

  async getKeyring(): Promise<GetKeyringResponse> {
    const row = this.keyringRow();
    if (!row) return { version: 0, keyring: null, managementKeySet: false };
    return {
      version: row.version,
      keyring: JSON.parse(row.keyring) as Keyring,
      managementKeySet: row.management_key !== null,
    };
  }

  async putKeyring(
    { expectedVersion, keyring, managementKey }: PutKeyringRequest,
    auth: ManagementRequest,
  ): Promise<PutKeyringResult> {
    return this.sql.transaction((): PutKeyringResult => {
      const row = this.keyringRow();
      // With no management key yet, the request sets one, and its proof
      // must verify under it. Anyone with a device token can do that once;
      // without MK, the keyring and registry they could store are useless.
      const key = row?.management_key ?? managementKey ?? null;
      const denied = this.checkProof(key, auth);
      if (denied) return { ok: false, denied };
      const version = row?.version ?? 0;
      if (version !== expectedVersion) {
        return { ok: false, error: "stale", version };
      }
      const stored = row ? (JSON.parse(row.keyring) as Keyring) : null;
      if (stored?.deviceRegistry && !keyring.deviceRegistry) {
        return { ok: false, error: "registry_required" };
      }
      this.sql.exec(
        "INSERT INTO keyring (id, version, keyring, management_key) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version, keyring = excluded.keyring, management_key = excluded.management_key",
        version + 1,
        JSON.stringify(keyring),
        key,
      );
      return { ok: true, version: version + 1 };
    });
  }

  async rotateKeyring(
    request: RotateKeyringRequest,
    auth: ManagementRequest,
  ): Promise<RotateKeyringResult> {
    return this.sql.transaction((): RotateKeyringResult => {
      const row = this.keyringRow();
      const denied = this.checkProof(row?.management_key ?? null, auth);
      if (denied) return { ok: false, denied };
      const version = row?.version ?? 0;
      if (version === 0 || version !== request.expectedVersion) {
        return { ok: false, mismatch: "version" };
      }

      // Each device that has a wrap now must get exactly one new wrap, to
      // the same public key. A wrap added, removed or re-keyed since the
      // client read them is a mismatch.
      const wrapped = new Map(
        this.sql
          .exec<{ id: string; wrap: string }>(
            "SELECT id, wrap FROM devices WHERE wrap IS NOT NULL",
          )
          .map((row) => [row.id, JSON.parse(row.wrap) as DeviceWrap]),
      );
      const newWraps = new Map(request.devices.map((w) => [w.deviceId, w]));
      if (
        newWraps.size !== request.devices.length ||
        newWraps.size !== wrapped.size ||
        request.devices.some(
          (w) => wrapped.get(w.deviceId)?.xwingPublicKey !== w.xwingPublicKey,
        )
      ) {
        return { ok: false, mismatch: "devices" };
      }

      const records = new Map(
        this.sql
          .exec<{ vault_id: string; record: string }>(
            "SELECT vault_id, record FROM vaults",
          )
          .map((row) => [row.vault_id, JSON.parse(row.record) as VaultRecord]),
      );
      const newVKs = new Map(request.vaults.map((v) => [v.vaultId, v]));
      if (
        newVKs.size !== request.vaults.length ||
        newVKs.size !== records.size ||
        request.vaults.some((v) => !records.has(v.vaultId))
      ) {
        return { ok: false, mismatch: "vaults" };
      }

      this.sql.exec(
        "UPDATE keyring SET version = ?, keyring = ?, management_key = ? WHERE id = 1",
        version + 1,
        JSON.stringify(request.keyring),
        request.managementKey,
      );
      for (const wrap of request.devices) {
        this.sql.exec(
          "UPDATE devices SET wrap = ? WHERE id = ?",
          JSON.stringify(wrap),
          wrap.deviceId,
        );
      }
      for (const { vaultId, wrappedVK } of request.vaults) {
        const record = { ...records.get(vaultId)!, wrappedVK };
        this.sql.exec(
          "UPDATE vaults SET record = ? WHERE vault_id = ?",
          JSON.stringify(record),
          vaultId,
        );
      }
      return { ok: true, version: version + 1 };
    });
  }

  async listDevices(): Promise<DeviceInfo[]> {
    return this.sql
      .exec<DeviceRow>(
        "SELECT id, enrolled_via, created_at, wrap, paired_by, enrolment_key FROM devices ORDER BY created_at, rowid",
      )
      .map((row) => {
        const wrap = row.wrap ? (JSON.parse(row.wrap) as DeviceWrap) : null;
        const key = row.enrolment_key
          ? (JSON.parse(row.enrolment_key) as EnrolmentKey)
          : null;
        return {
          deviceId: row.id,
          enrolledVia: row.enrolled_via === "admin" ? "admin" : "pairing",
          createdAt: row.created_at,
          pairedBy: row.paired_by,
          xwingPublicKey: wrap?.xwingPublicKey ?? key?.xwingPublicKey ?? null,
          keyProof: key?.keyProof ?? null,
          hasWrap: wrap !== null,
        };
      });
  }

  async getDeviceWrap(deviceId: string): Promise<DeviceWrap | null> {
    const row = this.sql.exec<{ wrap: string | null }>(
      "SELECT wrap FROM devices WHERE id = ?",
      deviceId,
    )[0];
    return row?.wrap ? (JSON.parse(row.wrap) as DeviceWrap) : null;
  }

  async putDeviceWrap(
    wrap: DeviceWrap,
    auth: ManagementRequest,
  ): Promise<DeviceWriteResult> {
    return this.sql.transaction((): DeviceWriteResult => {
      const denied = this.checkProof(this.managementKey(), auth);
      if (denied) return { ok: false, denied };
      const updated = this.sql.exec(
        "UPDATE devices SET wrap = ? WHERE id = ? RETURNING id",
        JSON.stringify(wrap),
        wrap.deviceId,
      );
      return updated.length > 0 ? { ok: true } : notFound;
    });
  }

  async deleteDevice(
    deviceId: string,
    auth: ManagementRequest,
  ): Promise<DeviceWriteResult> {
    return this.sql.transaction((): DeviceWriteResult => {
      const denied = this.checkProof(this.managementKey(), auth);
      if (denied) return { ok: false, denied };
      this.sql.exec("DELETE FROM pairing_codes WHERE created_by = ?", deviceId);
      const deleted = this.sql.exec(
        "DELETE FROM devices WHERE id = ? RETURNING id",
        deviceId,
      );
      return deleted.length > 0 ? { ok: true } : notFound;
    });
  }

  async listVaults(): Promise<VaultRecord[]> {
    return this.sql
      .exec<{ record: string }>(
        "SELECT record FROM vaults ORDER BY created_at, rowid",
      )
      .map((row) => JSON.parse(row.record) as VaultRecord);
  }

  async createVault(record: VaultRecord, createdBy: string): Promise<boolean> {
    const inserted = this.sql.exec(
      "INSERT INTO vaults (vault_id, record, created_by, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (vault_id) DO NOTHING RETURNING vault_id",
      record.vaultId,
      JSON.stringify(record),
      createdBy,
      this.clock.now(),
    );
    return inserted.length > 0;
  }

  async hasVault(vaultId: string): Promise<boolean> {
    const rows = this.sql.exec(
      "SELECT 1 AS found FROM vaults WHERE vault_id = ?",
      vaultId,
    );
    return rows.length > 0;
  }

  async authorize(auth: ManagementRequest): Promise<ManagementDenial | null> {
    return this.sql.transaction(() =>
      this.checkProof(this.managementKey(), auth),
    );
  }

  private insertDevice(
    enrolment: Enrolment,
    via: "admin" | "pairing",
    pairedBy: string | null = null,
    key: EnrolmentKey | null = null,
  ) {
    this.sql.exec(
      "INSERT INTO devices (id, token_hash, enrolled_via, created_at, paired_by, enrolment_key) VALUES (?, ?, ?, ?, ?, ?)",
      enrolment.response.deviceId,
      enrolment.tokenHash,
      via,
      this.clock.now(),
      pairedBy,
      key
        ? JSON.stringify({
            xwingPublicKey: key.xwingPublicKey,
            keyProof: key.keyProof,
          })
        : null,
    );
  }

  private keyringRow(): KeyringRow | undefined {
    return this.sql.exec<KeyringRow>(
      "SELECT version, keyring, management_key FROM keyring WHERE id = 1",
    )[0];
  }

  private managementKey(): string | null {
    return this.keyringRow()?.management_key ?? null;
  }

  /**
   * Checks a management proof against `key` (base64url) and uses up its
   * nonce. Returns why it was refused, or `null` if it verifies. Call inside
   * the transaction that makes the write.
   */
  private checkProof(
    key: string | null,
    auth: ManagementRequest,
  ): ManagementDenial | null {
    if (!auth.proof) return "missing";
    if (!key) return "not_set_up";
    const proof = parseManagementProof(auth.proof);
    if (!proof) return "invalid";
    const now = this.clock.now();
    if (Math.abs(now - proof.timestamp) > MANAGEMENT_PROOF_MAX_SKEW_MS) {
      return "expired";
    }
    const expected = hmac(
      sha256,
      base64UrlToBytes(key),
      new TextEncoder().encode(
        managementProofMessage({
          method: auth.method,
          path: auth.path,
          bodySha256: auth.bodySha256,
          timestamp: proof.timestamp,
          nonce: proof.nonce,
        }),
      ),
    );
    if (!constantTimeEqual(bytesToBase64Url(expected), proof.mac)) {
      return "invalid";
    }
    this.sql.exec("DELETE FROM management_nonces WHERE expires_at < ?", now);
    const inserted = this.sql.exec(
      "INSERT INTO management_nonces (nonce, expires_at) VALUES (?, ?) ON CONFLICT (nonce) DO NOTHING RETURNING nonce",
      proof.nonce,
      proof.timestamp + MANAGEMENT_PROOF_MAX_SKEW_MS,
    );
    return inserted.length > 0 ? null : "replayed";
  }

  private deleteExpiredPairingCodes(now: number) {
    this.sql.exec("DELETE FROM pairing_codes WHERE expires_at <= ?", now);
  }
}

const notFound = { ok: false, error: "not_found" } as const;

/** Compares two strings in time that does not depend on where they differ. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

interface Enrolment {
  response: EnrollResponse;
  tokenHash: string;
}

async function newEnrolment(): Promise<Enrolment> {
  const deviceToken = newDeviceToken();
  return {
    response: { deviceId: newDeviceId(), deviceToken },
    tokenHash: await sha256Hex(deviceToken),
  };
}
