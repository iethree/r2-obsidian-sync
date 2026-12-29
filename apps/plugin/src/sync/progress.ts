// Progress for long syncs (plan §6.6: "show progress for long first syncs").
// The meter wraps the engine's ApiClient and VaultAdapter and counts what
// passes through them, so the engine needs no progress code of its own:
//
// - files read (hashed or read to push) and files written by a pull;
// - chunks the server asked for, chunks uploaded, and their bytes;
// - chunks downloaded and their bytes.
//
// A "run" is one stretch of activity. The plugin calls `settle(active)` each
// time its status changes; when activity stops, `settle` returns the run's
// totals and starts the next run from zero.

import type { ApiClient } from "./api.ts";
import type { VaultAdapter } from "./types.ts";

export interface ProgressSnapshot {
  /** Distinct files read this run (hashed by a scan, or read to push). */
  filesRead: number;
  bytesRead: number;
  /** Files written by pulls this run. */
  filesWritten: number;
  bytesWritten: number;
  /** Chunks the server said it lacked, so far this run. */
  chunksToUpload: number;
  chunksUploaded: number;
  /** Encrypted bytes uploaded. */
  bytesUploaded: number;
  chunksDownloaded: number;
  /** Encrypted bytes downloaded. */
  bytesDownloaded: number;
}

export interface ProgressMeterOptions {
  /** Called when the counts change, at most once per `throttleMs`. */
  onChange?: () => void;
  clock?: { now(): number };
  /** Default 250 ms. */
  throttleMs?: number;
}

const MiB = 1024 * 1024;

function empty(): ProgressSnapshot {
  return {
    filesRead: 0,
    bytesRead: 0,
    filesWritten: 0,
    bytesWritten: 0,
    chunksToUpload: 0,
    chunksUploaded: 0,
    bytesUploaded: 0,
    chunksDownloaded: 0,
    bytesDownloaded: 0,
  };
}

export class ProgressMeter {
  private s = empty();
  private readonly seen = new Set<string>();
  private lastNotify = Number.NEGATIVE_INFINITY;
  private readonly clock: { now(): number };

  constructor(private readonly o: ProgressMeterOptions = {}) {
    this.clock = o.clock ?? Date;
  }

  snapshot(): ProgressSnapshot {
    return { ...this.s };
  }

  /** Whether anything was counted this run. */
  get started(): boolean {
    return Object.values(this.s).some((n) => n > 0);
  }

  /**
   * Call whenever the sync status may have changed. While `active`, counting
   * goes on. Once activity stops, returns the finished run's totals (`null`
   * if nothing was counted) and starts the next run from zero.
   */
  settle(active: boolean): ProgressSnapshot | null {
    if (active || !this.started) return null;
    const done = this.snapshot();
    this.s = empty();
    this.seen.clear();
    return done;
  }

  /** The ApiClient with chunk traffic counted. */
  api(inner: ApiClient): ApiClient {
    return withOverrides<ApiClient>(inner, {
      missingChunks: async (vaultId, ids) => {
        const missing = await inner.missingChunks(vaultId, ids);
        this.bump(() => (this.s.chunksToUpload += missing.length));
        return missing;
      },
      putChunk: async (vaultId, id, envelope) => {
        const res = await inner.putChunk(vaultId, id, envelope);
        this.bump(() => {
          this.s.chunksUploaded++;
          this.s.bytesUploaded += envelope.length;
        });
        return res;
      },
      getChunk: async (vaultId, id) => {
        const data = await inner.getChunk(vaultId, id);
        this.bump(() => {
          this.s.chunksDownloaded++;
          this.s.bytesDownloaded += data.length;
        });
        return data;
      },
      getChunks: async (vaultId, ids) => {
        const batch = await inner.getChunks(vaultId, ids);
        this.bump(() => {
          for (const data of batch.chunks.values()) {
            this.s.chunksDownloaded++;
            this.s.bytesDownloaded += data.length;
          }
        });
        return batch;
      },
    });
  }

  /** The VaultAdapter with file reads and writes counted. */
  vault(inner: VaultAdapter): VaultAdapter {
    return withOverrides<VaultAdapter>(inner, {
      read: async (path, options) => {
        const data = await inner.read(path, options);
        if (!options?.background && !this.seen.has(path)) {
          this.seen.add(path);
          this.bump(() => {
            this.s.filesRead++;
            this.s.bytesRead += data.length;
          });
        }
        return data;
      },
      writeIfUnchanged: async (path, expected, data, options) => {
        const written = await inner.writeIfUnchanged(
          path,
          expected,
          data,
          options,
        );
        if (!written) return null;
        // The engine reads back what it wrote to spot the vault's echo of
        // the write; that is not a file checked.
        this.seen.add(path);
        this.bump(() => {
          this.s.filesWritten++;
          this.s.bytesWritten += data.length;
        });
        return written;
      },
    });
  }

  private bump(update: () => void): void {
    update();
    const now = this.clock.now();
    if (now - this.lastNotify < (this.o.throttleMs ?? 250)) return;
    this.lastNotify = now;
    this.o.onChange?.();
  }
}

/**
 * `inner` with some methods replaced. Every other member, including any added
 * to the interface later, goes straight to `inner`.
 */
function withOverrides<T extends object>(inner: T, overrides: Partial<T>): T {
  return new Proxy(inner, {
    get(target, key) {
      if (Object.hasOwn(overrides, key)) {
        return overrides[key as keyof T];
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Whether a run is big enough to show progress for. Small edits sync in a
 * moment, and counting them would only flicker.
 */
export function isLongRun(p: ProgressSnapshot): boolean {
  return (
    p.filesRead + p.filesWritten >= 20 ||
    p.chunksToUpload >= 3 ||
    p.chunksDownloaded >= 3 ||
    p.bytesRead + p.bytesWritten >= 8 * MiB
  );
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < MiB) return `${Math.round(n / 1024)} KiB`;
  if (n < 1024 * MiB) {
    const mib = n / MiB;
    return `${mib < 10 ? mib.toFixed(1) : Math.round(mib)} MiB`;
  }
  return `${(n / (1024 * MiB)).toFixed(2)} GiB`;
}

const plural = (n: number, word: string) =>
  `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;

export interface ProgressText {
  /** For the status bar: the most telling count, short. */
  short: string;
  /** Every count, one line each, for a tooltip or notice. */
  lines: string[];
}

/** Describes a run in progress, or a finished one. */
export function describeProgress(p: ProgressSnapshot): ProgressText {
  const lines: string[] = [];
  if (p.chunksToUpload > 0 || p.chunksUploaded > 0) {
    lines.push(
      `Uploaded ${p.chunksUploaded} of ${plural(p.chunksToUpload, "chunk")} (${formatBytes(p.bytesUploaded)})`,
    );
  }
  if (p.filesWritten > 0 || p.chunksDownloaded > 0) {
    lines.push(
      `Downloaded ${plural(p.filesWritten, "file")} (${formatBytes(Math.max(p.bytesWritten, p.bytesDownloaded))})`,
    );
  }
  if (p.filesRead > 0) {
    lines.push(
      `Checked ${plural(p.filesRead, "local file")} (${formatBytes(p.bytesRead)})`,
    );
  }
  let short: string;
  if (p.chunksToUpload > 0 && p.chunksUploaded < p.chunksToUpload) {
    short = `↑ ${p.chunksUploaded}/${p.chunksToUpload} · ${formatBytes(p.bytesUploaded)}`;
  } else if (p.filesWritten > 0 || p.chunksDownloaded > 0) {
    short = `↓ ${plural(p.filesWritten, "file")} · ${formatBytes(Math.max(p.bytesWritten, p.bytesDownloaded))}`;
  } else if (p.chunksUploaded > 0) {
    short = `↑ ${p.chunksUploaded} · ${formatBytes(p.bytesUploaded)}`;
  } else {
    short = `${plural(p.filesRead, "file")} · ${formatBytes(p.bytesRead)}`;
  }
  return { short, lines };
}
