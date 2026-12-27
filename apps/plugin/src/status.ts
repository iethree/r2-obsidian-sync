// What the status bar shows (plan §6.5). Pure, so it is tested without
// Obsidian.

import { ApiError } from "./sync/api.ts";
import { RollbackError } from "./sync/errors.ts";
import {
  describeProgress,
  isLongRun,
  type ProgressSnapshot,
} from "./sync/progress.ts";
import { NetworkError } from "./transport.ts";

export type SyncStatus =
  "setup" | "locked" | "syncing" | "synced" | "offline" | "conflict" | "error";

/** Why the last sync attempt failed. */
export interface Problem {
  kind: "offline" | "error";
  message: string;
}

export interface StatusInput {
  configured: boolean;
  unlocked: boolean;
  /** A pull or push the plugin started is running. */
  busy: boolean;
  /** Paths with changes not yet pushed. */
  pending: number;
  problem: Problem | null;
  /** Conflict copies the user has not looked at yet. */
  conflicts: number;
  /** Counts for the current run; shown while syncing, once it is long. */
  progress?: ProgressSnapshot | null;
}

export interface StatusView {
  status: SyncStatus;
  /** Short text for the status bar. */
  text: string;
  /** Longer text for the tooltip. */
  tooltip: string;
}

const TEXT: Record<SyncStatus, string> = {
  setup: "Sync: set up",
  locked: "Sync: locked",
  syncing: "Sync: syncing",
  synced: "Sync: synced",
  offline: "Sync: offline",
  conflict: "Sync: conflict",
  error: "Sync: error",
};

/**
 * Order of precedence: setup, locked, error, offline, syncing, conflict,
 * synced. A failure outranks activity because a failed push leaves changes
 * pending, which would otherwise read as "syncing" forever.
 */
export function statusView(i: StatusInput): StatusView {
  const status: SyncStatus = !i.configured
    ? "setup"
    : !i.unlocked
      ? "locked"
      : i.problem
        ? i.problem.kind
        : i.busy || i.pending > 0
          ? "syncing"
          : i.conflicts > 0
            ? "conflict"
            : "synced";
  const tooltip = {
    setup: "Not set up. Click to connect this vault.",
    locked: "Locked. Click to unlock.",
    error: `Sync failed: ${i.problem?.message ?? ""}. Click to retry.`,
    offline: `Cannot reach the server: ${i.problem?.message ?? ""}. Click to retry.`,
    syncing:
      i.pending > 0
        ? `${i.pending} change${i.pending === 1 ? "" : "s"} waiting to upload.`
        : "Syncing…",
    conflict: `${i.conflicts} conflict${i.conflicts === 1 ? "" : "s"}. Click to review.`,
    synced: "Up to date. Click to sync now.",
  }[status];
  if (status === "syncing" && i.progress && isLongRun(i.progress)) {
    const p = describeProgress(i.progress);
    return {
      status,
      text: `Sync: ${p.short}`,
      tooltip: [...p.lines, tooltip].join("\n"),
    };
  }
  return { status, text: TEXT[status], tooltip };
}

/** Classifies a sync failure for the status bar. */
export function describeProblem(error: unknown): Problem {
  if (error instanceof NetworkError) {
    return { kind: "offline", message: error.message };
  }
  if (error instanceof RollbackError) {
    return {
      kind: "error",
      message: `the server reports fewer commits than before (${error.head} < ${error.highestSeq}). Syncing is stopped`,
    };
  }
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return {
        kind: "error",
        message: "the server rejected this device's token (revoked?)",
      };
    }
    if (
      error.status === 403 &&
      /^(management_|invalid_management_proof$)/.test(error.code)
    ) {
      // The token is fine; the server refused the management proof. Its
      // message says what to do (update the plugin, check the clock...).
      const prefix = `${error.status} ${error.code}: `;
      return {
        kind: "error",
        message: error.message.startsWith(prefix)
          ? error.message.slice(prefix.length)
          : error.message,
      };
    }
    if ([502, 503, 504].includes(error.status)) {
      return {
        kind: "offline",
        message: `server unavailable (${error.status})`,
      };
    }
  }
  return {
    kind: "error",
    message: error instanceof Error ? error.message : String(error),
  };
}
