// AccountDO's logic (§5.1): device enrolment and tokens, pairing codes, the
// keyring, device wraps and the vault registry. There is one account, so one
// AccountDO instance holds all of it. Written against `SqlExecutor` and
// `Clock` so it runs under `bun test` with `bun:sqlite`.

import type {
  CreatePairingCodeResponse,
  DeviceInfo,
  DeviceWrap,
  EnrollResponse,
  GetKeyringResponse,
  Keyring,
  PutKeyringRequest,
  RotateKeyringRequest,
  VaultRecord,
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

/** `ok: false` means `expectedVersion` was stale; `version` is the stored one. */
export type PutKeyringResult = { ok: boolean; version: number };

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
  | { ok: false; mismatch: "version" | "devices" | "vaults" };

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
  /** Stores the keyring if the stored version equals `expectedVersion`. */
  putKeyring(request: PutKeyringRequest): Promise<PutKeyringResult>;
  /**
   * Replaces the keyring, every device wrap and every vault's `wrappedVK` in
   * one transaction, if the version, the set of wrapped devices and the set
   * of vaults all still match the request.
   */
  rotateKeyring(request: RotateKeyringRequest): Promise<RotateKeyringResult>;
  /** Every enrolled device, oldest first. */
  listDevices(): Promise<DeviceInfo[]>;
  /** `null` if the device has no wrap or does not exist. */
  getDeviceWrap(deviceId: string): Promise<DeviceWrap | null>;
  /** Stores the wrap of `wrap.deviceId`; `false` if no such device is enrolled. */
  putDeviceWrap(wrap: DeviceWrap): Promise<boolean>;
  /**
   * Revokes a device: deletes its token, its wrap and the pairing codes it
   * minted. `false` if no such device is enrolled.
   */
  deleteDevice(deviceId: string): Promise<boolean>;
  /** Every vault, oldest first. */
  listVaults(): Promise<VaultRecord[]>;
  /** Adds a vault; `false` if its ID is taken. */
  createVault(record: VaultRecord, createdBy: string): Promise<boolean>;
  /** True if the vault is in the registry. Only those vaults can be used. */
  hasVault(vaultId: string): Promise<boolean>;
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
];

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
    const row = this.sql.exec<{ version: number; keyring: string }>(
      "SELECT version, keyring FROM keyring WHERE id = 1",
    )[0];
    if (!row) return { version: 0, keyring: null };
    return {
      version: row.version,
      keyring: JSON.parse(row.keyring) as Keyring,
    };
  }

  async putKeyring({
    expectedVersion,
    keyring,
  }: PutKeyringRequest): Promise<PutKeyringResult> {
    return this.sql.transaction(() => {
      const version =
        this.sql.exec<{ version: number }>(
          "SELECT version FROM keyring WHERE id = 1",
        )[0]?.version ?? 0;
      if (version !== expectedVersion) return { ok: false, version };
      this.sql.exec(
        "INSERT INTO keyring (id, version, keyring) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET version = excluded.version, keyring = excluded.keyring",
        version + 1,
        JSON.stringify(keyring),
      );
      return { ok: true, version: version + 1 };
    });
  }

  async rotateKeyring(
    request: RotateKeyringRequest,
  ): Promise<RotateKeyringResult> {
    return this.sql.transaction((): RotateKeyringResult => {
      const version =
        this.sql.exec<{ version: number }>(
          "SELECT version FROM keyring WHERE id = 1",
        )[0]?.version ?? 0;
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
        "UPDATE keyring SET version = ?, keyring = ? WHERE id = 1",
        version + 1,
        JSON.stringify(request.keyring),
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

  async putDeviceWrap(wrap: DeviceWrap): Promise<boolean> {
    const updated = this.sql.exec(
      "UPDATE devices SET wrap = ? WHERE id = ? RETURNING id",
      JSON.stringify(wrap),
      wrap.deviceId,
    );
    return updated.length > 0;
  }

  async deleteDevice(deviceId: string): Promise<boolean> {
    return this.sql.transaction(() => {
      this.sql.exec("DELETE FROM pairing_codes WHERE created_by = ?", deviceId);
      const deleted = this.sql.exec(
        "DELETE FROM devices WHERE id = ? RETURNING id",
        deviceId,
      );
      return deleted.length > 0;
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

  private deleteExpiredPairingCodes(now: number) {
    this.sql.exec("DELETE FROM pairing_codes WHERE expires_at <= ?", now);
  }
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
