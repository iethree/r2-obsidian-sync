import type { VaultSubkeys } from "@privatesync/crypto";
import {
  type CleanupOptions,
  type CleanupResult,
  runCleanup,
} from "../cleanup.ts";
import type { FakeServer } from "./fake-server.ts";

/** A cleanup by a device that has everything up to the server's head. */
export function cleanUp(
  server: FakeServer,
  vaultId: string,
  keys: VaultSubkeys,
  options: Partial<CleanupOptions> = {},
): Promise<CleanupResult> {
  return runCleanup(
    {
      api: server.client("device-G0000"),
      keys,
      vaultId,
      managementKey: () => server.managementKey.slice(),
      isExcluded: () => false,
      ...options,
    },
    { seq: server.head(vaultId), files: [] },
  );
}
