// One unlocked sync session: the engine plus the triggers around it (plan
// §6.2, §6.3). `main.ts` forwards Obsidian's events and timers here; this
// class decides what each means. It has no Obsidian dependency, so tests
// drive it against the in-memory vault and fake server.

import type { AutoCleanup } from "./sync/auto-cleanup.ts";
import type { SyncEngine, SyncEvent } from "./sync/engine.ts";
import { describeProblem, type Problem } from "./status.ts";

/** The head socket as the session sees it. */
export interface HeadNotifier {
  start(): void;
  stop(): void;
  /** Reconnect now if the socket dropped (for example in the background). */
  wake(): void;
}

export interface SyncSessionOptions {
  engine: SyncEngine;
  socket?: HeadNotifier | null;
  /** Removes old versions from the server, in the background. */
  cleanup?: Pick<AutoCleanup, "poke" | "stop"> | null;
  /**
   * Whether the 60 s tick should also scan the vault. On when config sync is
   * on, since vault events do not cover the config folder (plan §6.4).
   */
  scanOnTick?: () => boolean;
  /** Called whenever busy, pending, or the problem may have changed. */
  onChange?: () => void;
  /** Every engine event, for conflict notices and the like. */
  onEvent?: (event: SyncEvent) => void;
  /** Called with each failure, after it is recorded as the problem. */
  onError?: (error: unknown, problem: Problem) => void;
  /**
   * Gives up on every pending HTTP request, so it fails with a network error.
   * Called when the app returns to the foreground after `hidden`: a request
   * that was in flight while the app was in the background may never finish
   * (the OS can drop its connection), and would block the engine until its
   * timeout.
   */
  abandonRequests?: () => void;
}

export class SyncSession {
  readonly engine: SyncEngine;
  private busyCount = 0;
  private problemValue: Problem | null = null;
  private pulling: Promise<void> | null = null;
  private stopped = false;
  /** `hidden` was called and `visible` has not been since. */
  private backgrounded = false;
  private readonly unsubscribe: () => void;

  constructor(private readonly o: SyncSessionOptions) {
    this.engine = o.engine;
    this.unsubscribe = this.engine.on((event) => this.onEngineEvent(event));
  }

  get busy(): boolean {
    return this.busyCount > 0;
  }

  get problem(): Problem | null {
    return this.problemValue;
  }

  get pending(): number {
    return this.engine.pendingPaths.length;
  }

  /** On unlock or layout ready: pull, scan for offline edits, push. */
  async start(): Promise<void> {
    this.o.socket?.start();
    await this.run(() => this.engine.sync({ scan: true }));
  }

  /** The "sync now" command. */
  syncNow(): Promise<void> {
    return this.run(() => this.engine.sync({ scan: true }));
  }

  /** Pulls, joining a pull already waiting to run. */
  pull(): Promise<void> {
    if (this.pulling) return this.pulling;
    const p = this.run(() => this.engine.pull()).finally(() => {
      if (this.pulling === p) this.pulling = null;
    });
    this.pulling = p;
    return p;
  }

  /** Pushes everything pending now. */
  flush(): Promise<void> {
    return this.run(() => this.engine.flush());
  }

  /** A head notification from the WebSocket. */
  onHead(head: number): void {
    // A lower head is pulled too, so the engine can detect the rollback.
    if (head !== this.engine.lastSeq) void this.pull();
  }

  /** Vault `create`, `modify` or `delete` of a file. */
  async fileChanged(path: string): Promise<void> {
    if (this.stopped) return;
    await this.engine.notifyChange(path);
    this.changed();
  }

  /** Vault `rename` of a file. */
  async fileRenamed(from: string, to: string): Promise<void> {
    if (this.stopped) return;
    await this.engine.notifyRename(from, to);
    this.changed();
  }

  /**
   * A folder was deleted or renamed. Obsidian reports the files inside too,
   * but a scan makes sure nothing is missed.
   */
  folderChanged(): Promise<void> {
    return this.run(() => this.engine.scan());
  }

  /**
   * The app went to the background (or is about to quit): push now. A phone
   * may suspend the app before this finishes; the changes stay queued (and
   * saved in the index), and `visible` or the next start pushes them.
   */
  hidden(): Promise<void> {
    this.backgrounded = true;
    return this.flush();
  }

  /**
   * The app returned to the foreground, or the network came back (plan §6.6:
   * sync on resume). Reconnects the socket, pulls, then pushes whatever is
   * still pending, such as a background flush the OS cut short. Without that
   * push, those changes would wait for the engine's retry timer.
   *
   * After `hidden`, requests still pending are abandoned first: they were in
   * flight while the app was in the background, so they may be hung. The
   * engine work waiting on them fails as offline, and the pull and push here
   * run again at once.
   */
  async visible(): Promise<void> {
    if (this.backgrounded) {
      this.backgrounded = false;
      if (this.o.abandonRequests) {
        // A pull already running may be waiting on an abandoned request, so
        // queue a new one instead of joining it.
        this.pulling = null;
        this.o.abandonRequests();
      }
    }
    this.o.socket?.wake();
    await this.pull();
    if (!this.stopped && this.pending > 0) await this.flush();
  }

  /** The 60 s fallback timer. */
  async tick(): Promise<void> {
    if (this.o.scanOnTick?.()) await this.run(() => this.engine.scan());
    await this.pull();
  }

  /** Stops the socket and the engine's timers. Pending changes stay queued. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubscribe();
    this.o.socket?.stop();
    this.o.cleanup?.stop();
    this.engine.close();
  }

  private async run(task: () => Promise<void>): Promise<void> {
    if (this.stopped) return;
    this.busyCount++;
    this.changed();
    try {
      await task();
      this.problemValue = null;
      // Not while the app is in the background, where it may be suspended.
      if (!this.stopped && !this.backgrounded) this.o.cleanup?.poke();
    } catch (e) {
      this.fail(e);
    } finally {
      this.busyCount--;
      this.changed();
    }
  }

  private fail(error: unknown): void {
    const problem = describeProblem(error);
    this.problemValue = problem;
    this.o.onError?.(error, problem);
  }

  private onEngineEvent(event: SyncEvent): void {
    if (event.type === "error") this.fail(event.error);
    else if (event.type === "pushed" || event.type === "pulled") {
      this.problemValue = null;
    }
    this.o.onEvent?.(event);
    this.changed();
  }

  private changed(): void {
    this.o.onChange?.();
  }
}
