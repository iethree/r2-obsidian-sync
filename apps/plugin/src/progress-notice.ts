// Notices for long syncs (plan §6.6). Obsidian on phones has no status bar,
// so there a long run gets a live notice with its counts. On every platform,
// a run that was long and took a while ends with a summary notice. Obsidian's
// `Notice` is passed in, so this is tested without Obsidian.

import {
  describeProgress,
  isLongRun,
  type ProgressSnapshot,
} from "./sync/progress.ts";

export interface NoticeLike {
  setMessage(message: string): unknown;
  hide(): void;
}

export interface ProgressNoticesOptions {
  /** `new Notice(message, durationMs)`; 0 keeps it up until hidden. */
  show: (message: string, durationMs: number) => NoticeLike;
  /** Show the live notice (on phones, which have no status bar). */
  live: boolean;
  clock?: { now(): number };
  /** A long run must last this long to earn a summary. Default 10 s. */
  summaryAfterMs?: number;
}

export class ProgressNotices {
  private notice: NoticeLike | null = null;
  /** When the current run first counted as long. */
  private longSince: number | null = null;
  private readonly clock: { now(): number };

  constructor(private readonly o: ProgressNoticesOptions) {
    this.clock = o.clock ?? Date;
  }

  /**
   * Call on every status refresh with the current run's counts (`null` when
   * idle) and, when a run just ended, its totals.
   */
  update(
    current: ProgressSnapshot | null,
    finished: ProgressSnapshot | null,
  ): void {
    if (current && isLongRun(current)) {
      this.longSince ??= this.clock.now();
      if (this.o.live) {
        const message = ["Syncing…", ...describeProgress(current).lines].join(
          "\n",
        );
        if (this.notice) this.notice.setMessage(message);
        else this.notice = this.o.show(message, 0);
      }
    }
    if (!finished) return;
    const wasLive = this.notice !== null;
    const since = this.longSince;
    this.notice?.hide();
    this.notice = null;
    this.longSince = null;
    const lasted =
      since !== null &&
      this.clock.now() - since >= (this.o.summaryAfterMs ?? 10_000);
    if (isLongRun(finished) && (wasLive || lasted)) {
      const message = [
        "Sync finished.",
        ...describeProgress(finished).lines,
      ].join("\n");
      this.o.show(message, 8000);
    }
  }

  /** Hides the live notice, for example when the session stops. */
  dispose(): void {
    this.notice?.hide();
    this.notice = null;
    this.longSince = null;
  }
}
