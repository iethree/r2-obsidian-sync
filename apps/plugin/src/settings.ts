// The plugin's data.json (plan §6.1, §6.5). Each Obsidian vault has its own
// copy, which is how one account syncs several vaults. data.json holds the
// device token, so the plugin's folder is never synced. It never holds keys;
// the vault key commitments in it are one-way and safe to reveal.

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
  /**
   * Base64url HKDF(VK, "r2os/v1/vk-commit") per vault ID, recorded when the
   * device got the vault key from a source the server cannot forge. An unlock
   * from the device's wrap must give a vault key that matches (devices.ts).
   */
  vaultKeyCommitments: Record<string, string>;
  /**
   * The highest device registry version this device has seen (registry.ts).
   * Not secret. A registry from the server with a lower version is a
   * rollback, and is refused.
   */
  deviceRegistryVersion: number;
  /** Remember the unlock in Obsidian's secret storage, where available. */
  rememberUnlock: boolean;
  /**
   * A device was revoked but the master key has not been rotated since.
   * Settings > Devices warns until a rotation succeeds.
   */
  rotationPending: boolean;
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
}

export const DEFAULT_SETTINGS: Readonly<PluginSettings> = Object.freeze({
  serverUrl: "",
  deviceId: "",
  deviceToken: "",
  vaultId: "",
  vaultName: "",
  wrappedVK: "",
  vaultKeyCommitments: Object.freeze({}) as Record<string, string>,
  deviceRegistryVersion: 0,
  rememberUnlock: true,
  rotationPending: false,
  debounceQuietMs: DEFAULT_DEBOUNCE.quietMs,
  debounceMaxWaitMs: DEFAULT_DEBOUNCE.maxWaitMs,
  excludePatterns: [],
  syncConfig: false,
  padding: false,
});

/**
 * Settings of earlier versions: how much history to keep, and how often to
 * write a checkpoint. The server now always keeps the latest versions only.
 */
const REMOVED_SETTINGS = [
  "checkpointInterval",
  "retentionMode",
  "retentionDays",
];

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
    vaultKeyCommitments: {},
  };
  for (const key of Object.keys(DEFAULT_SETTINGS) as (keyof PluginSettings)[]) {
    const value = d[key];
    const def = DEFAULT_SETTINGS[key];
    if (Array.isArray(def)) {
      if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
        (out as unknown as Record<string, unknown>)[key] = [...value];
      }
    } else if (typeof def === "object") {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        (out as unknown as Record<string, unknown>)[key] = Object.fromEntries(
          Object.entries(value).filter(([, v]) => typeof v === "string"),
        );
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
  out.deviceRegistryVersion =
    Number.isSafeInteger(out.deviceRegistryVersion) &&
    out.deviceRegistryVersion > 0
      ? out.deviceRegistryVersion
      : 0;
  return out;
}

/**
 * Whether stored data still has settings that no longer exist. `loadSettings`
 * leaves them out, so saving once removes them.
 */
export function hasRemovedSettings(data: unknown): boolean {
  return (
    data !== null &&
    typeof data === "object" &&
    REMOVED_SETTINGS.some((key) => key in data)
  );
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
