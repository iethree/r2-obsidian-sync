// The Worker's request handling without the Workers runtime: CORS, then the
// router. `index.ts` supplies the real services; tests supply fakes.

import { accountRoutes } from "./account-routes.ts";
import { isPreflight, preflight, withCors } from "./cors.ts";
import { createRouter, type Route, type Services } from "./router.ts";

/** Every API route. VaultDO's routes join this list. */
export const apiRoutes: readonly Route[] = [...accountRoutes];

const router = createRouter(apiRoutes);

export async function handleRequest(
  request: Request,
  services: Services,
): Promise<Response> {
  if (isPreflight(request)) return preflight(request);
  return withCors(request, await router(request, services));
}
