// The plugin's data.json (plan §6.1, §6.5). Each Obsidian vault has its own
// copy, which is how one account syncs several vaults. data.json holds the
// device token, so the plugin's folder is never synced; it never holds keys.

import { DEFAULT_CHECKPOINT_INTERVAL } from "./sync/checkpoints.ts";
import type { RetentionPolicy } from "./sync/gc.ts";
import { DEFAULT_DEBOUNCE } from "./sync/queue.ts";

export interface PluginSettings {
  /** The Worker URL, without a trailing slash. Empty until setup. */
  serverUrl: string;
  /** Set by enrolment. */
  deviceId: string;
  deviceToken: string;
  /** The remote vault this Obsidian vault syncs with. Empty until setup. */
  vaultId: string;
  /** Its decrypted name, for display. */
  vaultName: string;
  /**
   * The vault key wrapped under MK, from the registry. Not secret; kept so
   * unlocking works offline.
   */
  wrappedVK: string;
  /** Remember the unlock in Obsidian's secret storage, where available. */
  rememberUnlock: boolean;
  /** A file is pushed after this long with no further edits. */
  debounceQuietMs: number;
  /** The queue is pushed at the latest this long after its first change. */
  debounceMaxWaitMs: number;
  /** Glob patterns of paths not to sync, one per entry. */
  excludePatterns: string[];
  /** Sync the config folder (`.obsidian/`). Off by default (plan §9.2). */
  syncConfig: boolean;
  /** Pad chunks to Padmé lengths (plan §3.5). */
  padding: boolean;
  /** The engine writes a checkpoint every this many commits (plan §4.1). */
  checkpointInterval: number;
  /**
   * What GC keeps (plan §4.4): every version (`all`, the default) or every
   * version from the last `retentionDays` days (`days`).
   */
  retentionMode: RetentionPolicy["mode"];
  retentionDays: number;
}

export const DEFAULT_SETTINGS: Readonly<PluginSettings> = Object.freeze({
  serverUrl: "",
  deviceId: "",
  deviceToken: "",
  vaultId: "",
  vaultName: "",
  wrappedVK: "",
  rememberUnlock: true,
  debounceQuietMs: DEFAULT_DEBOUNCE.quietMs,
  debounceMaxWaitMs: DEFAULT_DEBOUNCE.maxWaitMs,
  excludePatterns: [],
  syncConfig: false,
  padding: false,
  checkpointInterval: DEFAULT_CHECKPOINT_INTERVAL,
  retentionMode: "all",
  retentionDays: 30,
});

/** Bounds for the checkpoint interval, in commits. */
export const CHECKPOINT_INTERVAL_LIMITS = Object.freeze({
  min: 10,
  max: 100_000,
});

/** Bounds for `retentionDays`. */
export const RETENTION_DAYS_LIMITS = Object.freeze({ min: 1, max: 3650 });

/** Bounds for the debounce settings, in milliseconds. */
export const DEBOUNCE_LIMITS = Object.freeze({
  quiet: { min: 500, max: 60_000 },
  maxWait: { min: 5_000, max: 10 * 60_000 },
});

/**
 * Merges stored data over the defaults, dropping fields of the wrong type and
 * clamping numbers, so a hand-edited data.json cannot break the plugin.
 */
export function loadSettings(data: unknown): PluginSettings {
  const d = (data && typeof data === "object" ? data : {}) as Record<
    string,
    unknown
  >;
  const out: PluginSettings = {
    ...DEFAULT_SETTINGS,
    excludePatterns: [],
  };
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof PluginSettings)[]) {
    const value = d[key];
    const def = DEFAULT_SETTINGS[key];
    if (Array.isArray(def)) {
      if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
        (out as unknown as Record<string, unknown>)[key] = [...value];
      }
    } else if (typeof value === typeof def) {
      (out as unknown as Record<string, unknown>)[key] = value;
    }
  }
  out.debounceQuietMs = clamp(
    out.debounceQuietMs,
    DEBOUNCE_LIMITS.quiet,
    DEFAULT_SETTINGS.debounceQuietMs,
  );
  out.debounceMaxWaitMs = clamp(
    Math.max(out.debounceMaxWaitMs, out.debounceQuietMs),
    DEBOUNCE_LIMITS.maxWait,
    DEFAULT_SETTINGS.debounceMaxWaitMs,
  );
  out.checkpointInterval = clamp(
    out.checkpointInterval,
    CHECKPOINT_INTERVAL_LIMITS,
    DEFAULT_SETTINGS.checkpointInterval,
  );
  if (out.retentionMode !== "all" && out.retentionMode !== "days") {
    out.retentionMode = DEFAULT_SETTINGS.retentionMode;
  }
  out.retentionDays = clamp(
    out.retentionDays,
    RETENTION_DAYS_LIMITS,
    DEFAULT_SETTINGS.retentionDays,
  );
  return out;
}

/** The retention policy the settings describe. */
export function retentionPolicy(s: PluginSettings): RetentionPolicy {
  return s.retentionMode === "days"
    ? { mode: "days", days: s.retentionDays }
    : { mode: "all" };
}

/** True once the device is enrolled and connected to a remote vault. */
export function isConfigured(s: PluginSettings): boolean {
  return s.serverUrl !== "" && s.deviceToken !== "" && s.vaultId !== "";
}

/** True once the device is enrolled, whether or not a vault is chosen. */
export function isEnrolled(s: PluginSettings): boolean {
  return s.serverUrl !== "" && s.deviceToken !== "" && s.deviceId !== "";
}

function clamp(
  n: number,
  { min, max }: { min: number; max: number },
  fallback: number,
): number {
  return Number.isFinite(n)
    ? Math.min(max, Math.max(min, Math.round(n)))
    : fallback;
}
