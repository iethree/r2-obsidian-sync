// An in-memory VaultAdapter that fires events on every change, like
// Obsidian's vault does, including for the engine's own writes.
//
// `write`, `delete` and `writeText` are the user's actions in tests; the
// engine uses the conditional `writeIfUnchanged` and `deleteIfUnchanged`.
// Their check and change happen in one synchronous step, so they are atomic.

import { sha256Hex } from "../codec.ts";
import type { FileStat, VaultAdapter } from "../types.ts";

/** A change the engine asked for, checked against the file first. */
export type GuardedOp = "write" | "delete" | "rename";

export type VaultEvent =
  | { type: "change"; path: string }
  | { type: "rename"; from: string; to: string };

interface StoredFile {
  data: Uint8Array;
  mtime: number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class MemoryVault implements VaultAdapter {
  private readonly files = new Map<string, StoredFile>();
  private readonly listeners = new Set<(event: VaultEvent) => void>();
  private lastMtime = 0;
  /**
   * Runs at the start of every conditional write, conditional delete and
   * rename, just before the vault checks the file and acts. A test can save
   * here to land an edit at the last possible moment.
   */
  beforeGuarded:
    ((op: GuardedOp, path: string) => void | Promise<void>) | undefined;

  constructor(private readonly clock: { now(): number } = Date) {}

  on(listener: (event: VaultEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async list(): Promise<string[]> {
    return [...this.files.keys()].sort();
  }

  async stat(path: string): Promise<FileStat | null> {
    const f = this.files.get(path);
    return f ? { size: f.data.length, mtime: f.mtime } : null;
  }

  async read(path: string): Promise<Uint8Array> {
    const f = this.files.get(path);
    if (!f) throw new Error(`no such file: ${path}`);
    return f.data.slice();
  }

  async write(
    path: string,
    data: Uint8Array,
    options: { mtime?: number } = {},
  ): Promise<void> {
    this.put(path, data, options.mtime);
  }

  async delete(path: string): Promise<void> {
    if (!this.files.delete(path)) throw new Error(`no such file: ${path}`);
    this.emit({ type: "change", path });
  }

  async writeIfUnchanged(
    path: string,
    expected: string | null,
    data: Uint8Array,
    options: { mtime?: number } = {},
  ): Promise<FileStat | null> {
    await this.guard("write", path);
    if (this.hashOf(path) !== expected) return null;
    return this.put(path, data, options.mtime);
  }

  async deleteIfUnchanged(path: string, expected: string): Promise<boolean> {
    await this.guard("delete", path);
    if (this.hashOf(path) !== expected) return false;
    this.files.delete(path);
    this.emit({ type: "change", path });
    return true;
  }

  async rename(from: string, to: string): Promise<void> {
    await this.guard("rename", from);
    const f = this.files.get(from);
    if (!f) throw new Error(`no such file: ${from}`);
    if (this.files.has(to)) throw new Error(`file exists: ${to}`);
    this.files.delete(from);
    this.files.set(to, f);
    this.emit({ type: "rename", from, to });
  }

  private async guard(op: GuardedOp, path: string): Promise<void> {
    if (this.beforeGuarded) await this.beforeGuarded(op, path);
  }

  private hashOf(path: string): string | null {
    const f = this.files.get(path);
    return f ? sha256Hex(f.data) : null;
  }

  private put(path: string, data: Uint8Array, mtime?: number): FileStat {
    const t = mtime ?? this.nextMtime();
    // A later user edit must still get a later mtime than this write.
    this.lastMtime = Math.max(this.lastMtime, t);
    this.files.set(path, { data: data.slice(), mtime: t });
    this.emit({ type: "change", path });
    return { size: data.length, mtime: t };
  }

  // --- helpers for tests ------------------------------------------------

  writeText(path: string, text: string): Promise<void> {
    return this.write(path, encoder.encode(text));
  }

  text(path: string): string | undefined {
    const f = this.files.get(path);
    return f && decoder.decode(f.data);
  }

  /** Every file as text, keyed by path. */
  snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const path of [...this.files.keys()].sort()) {
      out[path] = decoder.decode(this.files.get(path)!.data);
    }
    return out;
  }

  /** Every write gets a later mtime, so the engine's stat cache sees it. */
  private nextMtime(): number {
    this.lastMtime = Math.max(this.clock.now(), this.lastMtime + 1);
    return this.lastMtime;
  }

  private emit(event: VaultEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
