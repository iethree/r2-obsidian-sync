// The debounced change queue (plan §6.2). A path is ready once it has had no
// change for `quietMs`. The whole queue is due at the latest `maxWaitMs`
// after the oldest change in it. Paths joined by a rename are kept together,
// so a rename is never split across two commits.

import type { Clock, PendingChanges, Rename } from "./types.ts";

export interface DebounceOptions {
  /** A path is ready after this long with no further change. */
  quietMs: number;
  /** The whole queue is pushed at the latest this long after its first change. */
  maxWaitMs: number;
}

export const DEFAULT_DEBOUNCE: DebounceOptions = {
  quietMs: 2_000,
  maxWaitMs: 30_000,
};

/** Paths (and the renames among them) taken from the queue for one push. */
export interface ChangeBatch {
  paths: string[];
  renames: Rename[];
}

interface Entry {
  first: number;
  last: number;
}

export class ChangeQueue {
  private entries = new Map<string, Entry>();
  private renames: Rename[] = [];
  private timer: unknown = null;
  private holdUntil = 0;

  /** `onDue` runs when some paths may be ready; call `takeReady` from it. */
  constructor(
    private readonly options: DebounceOptions,
    private readonly clock: Clock,
    private readonly onDue: () => void,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  has(path: string): boolean {
    return this.entries.has(path);
  }

  /** Records a change to `path`. Returns whether the path was new to the queue. */
  add(path: string): boolean {
    const isNew = this.touch(path, this.clock.now());
    this.schedule();
    return isNew;
  }

  addRename(from: string, to: string): void {
    const now = this.clock.now();
    this.renames.push({ from, to });
    this.touch(from, now);
    this.touch(to, now);
    this.schedule();
  }

  /** Loads a persisted queue. Its paths count as changed now. */
  load(pending: PendingChanges): void {
    const now = this.clock.now();
    for (const p of pending.paths) this.touch(p, now);
    this.renames.push(...pending.renames);
    this.schedule();
  }

  snapshot(): PendingChanges {
    return { paths: [...this.entries.keys()], renames: [...this.renames] };
  }

  /**
   * Takes every path that is ready, or the whole queue if its max wait has
   * passed. Paths linked by renames are only taken together.
   */
  takeReady(): ChangeBatch {
    const now = this.clock.now();
    if (now < this.holdUntil) {
      this.schedule();
      return { paths: [], renames: [] };
    }
    let oldest = Infinity;
    for (const e of this.entries.values()) oldest = Math.min(oldest, e.first);
    if (now - oldest >= this.options.maxWaitMs) return this.takeAll();
    const ready = new Set<string>();
    for (const group of this.groups()) {
      if (
        group.every(
          (p) => now - this.entries.get(p)!.last >= this.options.quietMs,
        )
      ) {
        for (const p of group) ready.add(p);
      }
    }
    const batch = this.take(ready);
    this.schedule();
    return batch;
  }

  /** Takes the whole queue, ready or not (sync now, app going to background). */
  takeAll(): ChangeBatch {
    const batch: ChangeBatch = {
      paths: [...this.entries.keys()],
      renames: this.renames,
    };
    this.entries.clear();
    this.renames = [];
    this.holdUntil = 0;
    this.schedule();
    return batch;
  }

  /**
   * Puts back a batch whose push failed, and holds the timer for `delayMs`
   * so a failing server is not retried in a tight loop.
   */
  restore(batch: ChangeBatch, delayMs: number): void {
    const now = this.clock.now();
    for (const p of batch.paths) {
      if (!this.entries.has(p)) this.entries.set(p, { first: now, last: now });
    }
    this.renames.unshift(...batch.renames);
    this.holdUntil = now + delayMs;
    this.schedule();
  }

  dispose(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  private touch(path: string, now: number): boolean {
    const e = this.entries.get(path);
    if (e) {
      e.last = now;
      return false;
    }
    this.entries.set(path, { first: now, last: now });
    return true;
  }

  private take(paths: Set<string>): ChangeBatch {
    for (const p of paths) this.entries.delete(p);
    const taken: Rename[] = [];
    const kept: Rename[] = [];
    for (const r of this.renames) {
      (paths.has(r.from) || paths.has(r.to) ? taken : kept).push(r);
    }
    this.renames = kept;
    return { paths: [...paths], renames: taken };
  }

  /** The queued paths, grouped by the renames that connect them. */
  private groups(): string[][] {
    const parent = new Map<string, string>();
    const find = (p: string): string => {
      let root = p;
      while (parent.get(root) !== root) root = parent.get(root)!;
      parent.set(p, root);
      return root;
    };
    for (const p of this.entries.keys()) parent.set(p, p);
    for (const r of this.renames) {
      if (parent.has(r.from) && parent.has(r.to)) {
        parent.set(find(r.from), find(r.to));
      }
    }
    const groups = new Map<string, string[]>();
    for (const p of this.entries.keys()) {
      const root = find(p);
      const g = groups.get(root);
      if (g) g.push(p);
      else groups.set(root, [p]);
    }
    return [...groups.values()];
  }

  private schedule(): void {
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
    if (this.entries.size === 0) return;
    let oldest = Infinity;
    let due = Infinity;
    for (const e of this.entries.values()) oldest = Math.min(oldest, e.first);
    for (const group of this.groups()) {
      let last = 0;
      for (const p of group) last = Math.max(last, this.entries.get(p)!.last);
      due = Math.min(due, last + this.options.quietMs);
    }
    due = Math.max(
      Math.min(due, oldest + this.options.maxWaitMs),
      this.holdUntil,
    );
    const delay = Math.max(0, due - this.clock.now());
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.onDue();
    }, delay);
  }
}
