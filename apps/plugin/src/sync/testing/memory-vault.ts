// An in-memory VaultAdapter that fires events on every change, like
// Obsidian's vault does, including for the engine's own writes.

import type { FileStat, VaultAdapter } from "../types.ts";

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
    const mtime = options.mtime ?? this.nextMtime();
    // A later user edit must still get a later mtime than this write.
    this.lastMtime = Math.max(this.lastMtime, mtime);
    this.files.set(path, { data: data.slice(), mtime });
    this.emit({ type: "change", path });
  }

  async delete(path: string): Promise<void> {
    if (!this.files.delete(path)) throw new Error(`no such file: ${path}`);
    this.emit({ type: "change", path });
  }

  async rename(from: string, to: string): Promise<void> {
    const f = this.files.get(from);
    if (!f) throw new Error(`no such file: ${from}`);
    if (this.files.has(to)) throw new Error(`file exists: ${to}`);
    this.files.delete(from);
    this.files.set(to, f);
    this.emit({ type: "rename", from, to });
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
