// The account's Durable Object: a thin RPC shell around `AccountService`.

import type {
  CreatePairingCodeResponse,
  DeviceInfo,
  DeviceWrap,
  EnrollResponse,
  GetKeyringResponse,
  PutKeyringRequest,
  RotateKeyringRequest,
  VaultRecord,
} from "@privatesync/protocol";
import { DurableObject } from "cloudflare:workers";
import {
  AccountService,
  type AccountApi,
  type DeviceWriteResult,
  type EnrolmentKey,
  type ManagementDenial,
  type ManagementRequest,
  type PutKeyringResult,
  type RotateKeyringResult,
} from "./account.ts";
import type { Env } from "./env.ts";
import { durableObjectSql, systemClock } from "./sql.ts";

/** The one AccountDO instance's name. */
export const ACCOUNT_OBJECT_NAME = "account";

export class AccountDO extends DurableObject<Env> implements AccountApi {
  readonly #account: AccountService;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#account = new AccountService(
      durableObjectSql(ctx.storage),
      systemClock,
    );
  }

  enrollWithAdminSecret(): Promise<EnrollResponse> {
    return this.#account.enrollWithAdminSecret();
  }
  enrollWithPairingCode(
    pairingCode: string,
    key: EnrolmentKey,
  ): Promise<EnrollResponse | null> {
    return this.#account.enrollWithPairingCode(pairingCode, key);
  }
  authenticate(deviceToken: string): Promise<string | null> {
    return this.#account.authenticate(deviceToken);
  }
  createPairingCode(createdBy: string): Promise<CreatePairingCodeResponse> {
    return this.#account.createPairingCode(createdBy);
  }
  getKeyring(): Promise<GetKeyringResponse> {
    return this.#account.getKeyring();
  }
  putKeyring(
    request: PutKeyringRequest,
    auth: ManagementRequest,
  ): Promise<PutKeyringResult> {
    return this.#account.putKeyring(request, auth);
  }
  rotateKeyring(
    request: RotateKeyringRequest,
    auth: ManagementRequest,
  ): Promise<RotateKeyringResult> {
    return this.#account.rotateKeyring(request, auth);
  }
  listDevices(): Promise<DeviceInfo[]> {
    return this.#account.listDevices();
  }
  getDeviceWrap(deviceId: string): Promise<DeviceWrap | null> {
    return this.#account.getDeviceWrap(deviceId);
  }
  putDeviceWrap(
    wrap: DeviceWrap,
    auth: ManagementRequest,
  ): Promise<DeviceWriteResult> {
    return this.#account.putDeviceWrap(wrap, auth);
  }
  deleteDevice(
    deviceId: string,
    auth: ManagementRequest,
  ): Promise<DeviceWriteResult> {
    return this.#account.deleteDevice(deviceId, auth);
  }
  listVaults(): Promise<VaultRecord[]> {
    return this.#account.listVaults();
  }
  createVault(record: VaultRecord, createdBy: string): Promise<boolean> {
    return this.#account.createVault(record, createdBy);
  }
  hasVault(vaultId: string): Promise<boolean> {
    return this.#account.hasVault(vaultId);
  }
  authorize(auth: ManagementRequest): Promise<ManagementDenial | null> {
    return this.#account.authorize(auth);
  }
}
