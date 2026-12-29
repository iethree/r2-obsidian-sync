// A simulated device: an in-memory vault and index wired to a real
// SyncEngine, which talks to the in-process Worker through HttpApiClient.
// Like the plugin, it forwards every vault event to the engine, including
// the events for the engine's own writes.

import { deriveManagementKey } from "@privatesync/crypto";
import {
  type CleanupOptions,
  type CleanupResult,
  runCleanup,
} from "../../../apps/plugin/src/sync/cleanup.ts";
import {
  SyncEngine,
  type SyncEvent,
} from "../../../apps/plugin/src/sync/engine.ts";
import {
  HttpApiClient,
  type HttpTransport,
} from "../../../apps/plugin/src/sync/http-api.ts";
import { MemoryIndexStore } from "../../../apps/plugin/src/sync/index-store.ts";
import type { ManualClock } from "../../../apps/plugin/src/sync/testing/manual-clock.ts";
import { MemoryVault } from "../../../apps/plugin/src/sync/testing/memory-vault.ts";
import type { EnrolledDevice, OpenVault } from "./account.ts";
import { BASE_URL, type InProcessWorker } from "./worker.ts";

export interface DeviceOptions {
  worker: InProcessWorker;
  account: EnrolledDevice;
  vault: OpenVault;
  /** Drives the debounce timers; the tests sync explicitly instead. */
  clock: ManualClock;
  /** Files already on the device before it first syncs. */
  files?: MemoryVault;
  /** Commits between the engine's checkpoints; the engine's default if unset. */
  checkpointInterval?: number;
  /** Wraps the transport to the Worker, so a test can hold requests. */
  wrapTransport?: (inner: HttpTransport) => HttpTransport;
}

export class Device {
  readonly events: SyncEvent[] = [];
  private readonly inflight = new Set<Promise<void>>();

  private constructor(
    readonly account: EnrolledDevice,
    readonly vault: MemoryVault,
    readonly engine: SyncEngine,
    readonly api: HttpApiClient,
    private readonly opened: OpenVault,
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

  static async create(options: DeviceOptions): Promise<Device> {
    const vault = options.files ?? new MemoryVault(options.clock);
    const api = new HttpApiClient({
      baseUrl: BASE_URL,
      deviceToken: options.account.deviceToken,
      transport: (options.wrapTransport ?? ((t) => t))(
        options.worker.transport(),
      ),
    });
    const engine = await SyncEngine.open({
      vaultId: options.vault.vaultId,
      deviceId: options.account.deviceId,
      keys: options.vault.keys,
      vault,
      api,
      index: new MemoryIndexStore(),
      clock: options.clock,
      checkpointInterval: options.checkpointInterval,
    });
    return new Device(options.account, vault, engine, api, options.vault);
  }

  get id(): string {
    return this.account.deviceId;
  }

  /** Waits for every vault event and engine task in flight. */
  async settle(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.all(this.inflight);
      await this.engine.idle().catch(() => {});
    }
    await this.engine.idle().catch(() => {});
  }

  /** Pulls, then pushes everything pending (`scan`: after a vault scan). */
  async sync(options: { scan?: boolean } = {}): Promise<void> {
    await this.settle();
    await this.engine.sync(options);
    await this.settle();
  }

  /**
   * Cleans up the server as the plugin does in the background, whether or not
   * it is due. `null` if this device has not caught up.
   */
  async cleanUp(
    options: Partial<CleanupOptions> = {},
  ): Promise<CleanupResult | null> {
    const state = await this.engine.syncedState();
    if (!state) return null;
    return runCleanup(
      {
        api: this.api,
        keys: this.opened.keys,
        vaultId: this.opened.vaultId,
        managementKey: () => deriveManagementKey(this.account.mk),
        isExcluded: () => false,
        ...options,
      },
      state,
    );
  }

  write(path: string, text: string): Promise<void> {
    return this.vault.writeText(path, text);
  }

  conflicts() {
    return this.events.filter((e) => e.type === "conflict");
  }

  private track(p: Promise<void>): void {
    const tracked = p.finally(() => this.inflight.delete(tracked));
    this.inflight.add(tracked);
  }
}
