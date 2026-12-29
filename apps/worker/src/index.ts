// Worker entry point: wires the Workers bindings into `handleRequest`.

import { ACCOUNT_OBJECT_NAME, AccountDO } from "./account-do.ts";
import { handleRequest } from "./app.ts";
import type { Env } from "./env.ts";
import type { Services } from "./router.ts";

export { AccountDO };
export { VaultDO } from "./vault-do.ts";

/** The real services behind the routes, from the Worker's bindings. */
export function servicesFromEnv(env: Env): Services {
  return {
    account: env.ACCOUNT.getByName(ACCOUNT_OBJECT_NAME),
    adminSecret: env.ADMIN_SECRET,
    vault: (vaultId) => env.VAULT.getByName(vaultId),
    bucket: env.BUCKET,
    now: Date.now,
  };
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, servicesFromEnv(env));
  },
} satisfies ExportedHandler<Env>;
