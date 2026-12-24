import type { AccountDO } from "./account-do.ts";
import type { VaultDO } from "./vault-do.ts";

/** Bindings declared in `wrangler.jsonc`. */
export interface Env {
  /** Encrypted chunks and checkpoints. */
  BUCKET: R2Bucket;
  ACCOUNT: DurableObjectNamespace<AccountDO>;
  VAULT: DurableObjectNamespace<VaultDO>;
  /** Set with `wrangler secret put ADMIN_SECRET`. */
  ADMIN_SECRET?: string;
}
