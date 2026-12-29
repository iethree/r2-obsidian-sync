// `Services` for route tests: AccountService and VaultService over
// `bun:sqlite`, and an in-memory bucket.

import { AccountService } from "./account.ts";
import { MemoryBucket } from "./memory-bucket.test-helpers.ts";
import type { Services, VaultStub } from "./router.ts";
import { sqliteExecutor, type FakeClock } from "./sqlite.test-helpers.ts";
import { VaultService } from "./vault.ts";

/** A vault that records its `{head}` broadcasts and the upgrades it gets. */
export class FakeVault extends VaultService implements VaultStub {
  readonly heads: number[];
  readonly upgrades: Request[] = [];

  constructor(clock: FakeClock) {
    const heads: number[] = [];
    super(sqliteExecutor(), clock, (head) => heads.push(head));
    this.heads = heads;
  }

  async fetch(request: Request): Promise<Response> {
    this.upgrades.push(request);
    return new Response(null, { status: 101 });
  }
}

export interface TestServices extends Services {
  account: AccountService;
  bucket: MemoryBucket;
  /** The vaults `vault()` has handed out, by ID. */
  vaults: Map<string, FakeVault>;
}

export function testServices(
  clock: FakeClock,
  adminSecret: string | undefined,
): TestServices {
  const vaults = new Map<string, FakeVault>();
  return {
    account: new AccountService(sqliteExecutor(), clock),
    adminSecret,
    bucket: new MemoryBucket(1000, () => new Date(clock.now())),
    vaults,
    now: () => clock.now(),
    vault(vaultId) {
      let vault = vaults.get(vaultId);
      if (!vault) {
        vault = new FakeVault(clock);
        vaults.set(vaultId, vault);
      }
      return vault;
    },
  };
}
