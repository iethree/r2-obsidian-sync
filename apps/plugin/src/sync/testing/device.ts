// A simulated device for tests: an in-memory vault wired to a sync engine the
// way the Obsidian plugin wires them, so the engine also sees events for its
// own writes.

import type { VaultSubkeys } from "@privatesync/crypto";
import type { ApiClient } from "../api.ts";
import {
  SyncEngine,
  type SyncEngineOptions,
  type SyncEvent,
} from "../engine.ts";
import { sha256Hex } from "../codec.ts";
import { MemoryIndexStore } from "../index-store.ts";
import { mergeResolver } from "../merge.ts";
import { unpackBase } from "../merge-bases.ts";
import type { Clock, IndexStore } from "../types.ts";
import type { FakeServer } from "./fake-server.ts";
import { MemoryVault } from "./memory-vault.ts";

export interface TestDeviceOptions extends Partial<
  Omit<SyncEngineOptions, "vaultId" | "deviceId" | "keys">
> {
  server: FakeServer;
  vaultId: string;
  deviceId: string;
  keys: VaultSubkeys;
  clock: Clock;
  /** An existing vault, for a device that already has files. */
  vault?: MemoryVault;
  index?: IndexStore;
  api?: ApiClient;
}

export class TestDevice {
  readonly events: SyncEvent[] = [];
  private readonly inflight = new Set<Promise<void>>();

  private constructor(
    readonly vault: MemoryVault,
    readonly engine: SyncEngine,
    readonly index: IndexStore,
  ) {
    vault.on((e) =>
      this.track(
        e.type === "change"
          ? engine.notifyChange(e.path)
          : engine.notifyRename(e.from, e.to),
      ),
    );
    engine.on((e) => this.events.push(e));
  }

  static async create(options: TestDeviceOptions): Promise<TestDevice> {
    const { server, vault, index, api, ...rest } = options;
    const v = vault ?? new MemoryVault(options.clock);
    const store = index ?? new MemoryIndexStore();
    const engine = await SyncEngine.open({
      ...rest,
      vault: v,
      index: store,
      api: api ?? server.client(options.deviceId),
    });
    return new TestDevice(v, engine, store);
  }

  /** Waits for every vault event and engine task in flight. */
  async settle(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.all(this.inflight);
      await this.engine.idle().catch(() => {});
    }
    await this.engine.idle().catch(() => {});
  }

  async sync(options: { scan?: boolean } = {}): Promise<void> {
    await this.settle();
    await this.engine.sync(options);
    await this.settle();
  }

  write(path: string, text: string): Promise<void> {
    return this.vault.writeText(path, text);
  }

  conflicts() {
    return this.events.filter((e) => e.type === "conflict");
  }

  /**
   * The hashes of the merge bases in the index store, each checked against
   * its content, and those the saved records of `mergeResolver` files need.
   */
  async bases(
    isExcluded: (path: string) => boolean = () => false,
  ): Promise<{ stored: string[]; wanted: string[] }> {
    const stored = await this.index.baseKeys();
    for (const sha256 of stored) {
      const base = await this.index.loadBase(sha256);
      if (!base || sha256Hex(await unpackBase(base)) !== sha256) {
        throw new Error(`damaged base ${sha256}`);
      }
    }
    const wanted = new Set<string>();
    for (const f of (await this.index.load()).files) {
      if (f.syncedSha256 === null || isExcluded(f.path)) continue;
      if (mergeResolver().usesBase!(f.path, f.syncedSize)) {
        wanted.add(f.syncedSha256);
      }
    }
    return { stored: stored.sort(), wanted: [...wanted].sort() };
  }

  private track(p: Promise<void>): void {
    const tracked = p.finally(() => this.inflight.delete(tracked));
    this.inflight.add(tracked);
  }
}
