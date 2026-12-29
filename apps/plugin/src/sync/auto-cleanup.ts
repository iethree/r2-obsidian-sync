// Runs cleanup (cleanup.ts) by itself, in the background. The session pokes it
// after every successful sync, which includes the pull every minute, and it
// decides whether to do anything. It has no timer of its own.
//
// Whether a cleanup is due is decided from the server's status, which all
// devices share. So that they do not all start together, each looks at its own
// random times, and leaves an unfinished cleanup alone for hours. Two running
// at once would be safe, only wasteful.

import type { VaultSubkeys } from "@privatesync/crypto";
import { ApiError, type CleanupApiClient } from "./api.ts";
import {
  type CleanupOptions,
  type CleanupResult,
  isCleanupDue,
  runCleanup,
} from "./cleanup.ts";
import type { SyncEngine } from "./engine.ts";
import { CleanupRefusedError } from "./errors.ts";
import type { Clock } from "./types.ts";

const MINUTE_MS = 60 * 1000;

/** The first look at the status comes this long after the first sync. */
export const FIRST_CHECK_MS = Object.freeze({ min: 10_000, max: 120_000 });
/** Later ones follow at this distance. */
export const CHECK_INTERVAL_MS = Object.freeze({
  min: 22 * MINUTE_MS,
  max: 38 * MINUTE_MS,
});
/** After a cleanup that found something wrong. */
export const REFUSED_INTERVAL_MS = 24 * 60 * MINUTE_MS;

export interface AutoCleanupOptions {
  engine: Pick<SyncEngine, "syncedState">;
  api: CleanupApiClient;
  /** Its own copy of k_meta, which it wipes when it is done for good. */
  keys: Pick<VaultSubkeys, "meta">;
  vaultId: string;
  managementKey: CleanupOptions["managementKey"];
  isExcluded: CleanupOptions["isExcluded"];
  clock: Pick<Clock, "now">;
  /** From 0 to 1, as `Math.random`. */
  random?: () => number;
  /** A problem the user should know about. Called once per message. */
  onProblem?: (message: string) => void;
  /** Any other failure. The cleanup is tried again later. */
  onError?: (error: unknown) => void;
}

/** What a check did. `off`: it does not run again before the next unlock. */
export type CheckResult =
  | CleanupResult
  | { kind: "not-due" }
  | { kind: "not-ready" }
  | { kind: "off" }
  | { kind: "refused" }
  | { kind: "failed" };

export class AutoCleanup {
  /** When to look again; `null` until the first poke. */
  private nextAt: number | null = null;
  private running: Promise<CheckResult> | null = null;
  private off = false;
  private readonly stopSignal = new AbortController();
  private readonly told = new Set<string>();
  private readonly random: () => number;

  constructor(private readonly o: AutoCleanupOptions) {
    this.random = o.random ?? Math.random;
  }

  /** Call after every sync that worked. Never throws, and does not wait. */
  poke(): void {
    if (this.off || this.running) return;
    const now = this.o.clock.now();
    this.nextAt ??= now + this.between(FIRST_CHECK_MS);
    // A clock that was set back must not hold up cleanup for long.
    this.nextAt = Math.min(this.nextAt, now + REFUSED_INTERVAL_MS);
    if (now >= this.nextAt) void this.check();
  }

  /** Looks at the status now, and cleans up if that is due. Never throws. */
  check(): Promise<CheckResult> {
    if (this.off) return Promise.resolve({ kind: "off" });
    this.running ??= this.runCheck().then((result) => {
      this.running = null;
      this.nextAt =
        this.o.clock.now() +
        (result.kind === "refused"
          ? REFUSED_INTERVAL_MS
          : this.between(CHECK_INTERVAL_MS));
      if (result.kind === "off") this.turnOff();
      return result;
    });
    return this.running;
  }

  /** Makes no further request, and wipes the key. */
  stop(): void {
    this.stopSignal.abort();
    this.turnOff();
  }

  /** Resolves once nothing is running. */
  async idle(): Promise<void> {
    await this.running;
  }

  private turnOff(): void {
    this.off = true;
    // A cleanup that still runs may be using the key.
    void this.idle().then(() => this.o.keys.meta.fill(0));
  }

  private async runCheck(): Promise<CheckResult> {
    const { engine, api, vaultId } = this.o;
    try {
      if (!isCleanupDue(await api.cleanupStatus(vaultId))) {
        return { kind: "not-due" };
      }
      const state = await engine.syncedState();
      if (!state) return { kind: "not-ready" };
      return await runCleanup(
        {
          api,
          vaultId,
          keys: this.o.keys,
          managementKey: this.o.managementKey,
          isExcluded: this.o.isExcluded,
          signal: this.stopSignal.signal,
        },
        state,
      );
    } catch (e) {
      return this.failed(e);
    }
  }

  private failed(e: unknown): CheckResult {
    if (this.stopSignal.signal.aborted) return { kind: "off" };
    if (e instanceof CleanupRefusedError) {
      this.tell(
        `Old versions were not cleaned up, and nothing was deleted: ${e.message}.`,
      );
      return { kind: "refused" };
    }
    if (e instanceof ApiError) {
      switch (e.code) {
        // The Worker is older than this plugin.
        case "not_found":
        // The account's devices are not confirmed yet; the plugin asks for
        // that on its own (registry.ts).
        case "management_not_set_up":
        // The master key was rotated on another device. The next unlock gets
        // the new one.
        case "invalid_management_proof":
          return { kind: "off" };
        case "management_proof_expired":
          this.tell(
            "Old versions could not be cleaned up on the server: this device's date or time is wrong.",
          );
          return { kind: "failed" };
      }
    }
    this.o.onError?.(e);
    return { kind: "failed" };
  }

  private tell(message: string): void {
    if (this.told.has(message)) return;
    this.told.add(message);
    this.o.onProblem?.(message);
  }

  private between({ min, max }: { min: number; max: number }): number {
    return min + this.random() * (max - min);
  }
}
