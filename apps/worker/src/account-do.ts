// The account's Durable Object: a thin RPC shell around `AccountService`.

import type {
  CreatePairingCodeResponse,
  DeviceWrap,
  EnrollResponse,
  GetKeyringResponse,
  PutKeyringRequest,
  VaultRecord,
} from "@r2os/protocol";
import { DurableObject } from "cloudflare:workers";
import {
  AccountService,
  type AccountApi,
  type PutKeyringResult,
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
  enrollWithPairingCode(pairingCode: string): Promise<EnrollResponse | null> {
    return this.#account.enrollWithPairingCode(pairingCode);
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
  putKeyring(request: PutKeyringRequest): Promise<PutKeyringResult> {
    return this.#account.putKeyring(request);
  }
  getDeviceWrap(deviceId: string): Promise<DeviceWrap | null> {
    return this.#account.getDeviceWrap(deviceId);
  }
  putDeviceWrap(wrap: DeviceWrap): Promise<boolean> {
    return this.#account.putDeviceWrap(wrap);
  }
  deleteDevice(deviceId: string): Promise<boolean> {
    return this.#account.deleteDevice(deviceId);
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
}
