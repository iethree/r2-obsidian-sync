// The merge bases kept on this device (plan §4.2, §4.3): the last synced
// content of every file the conflict resolver could merge. The server keeps
// only what it needs, so a merge must not depend on it for the old version.
//
// Bases are stored by the SHA-256 of their content, which is the
// `syncedSha256` of the index records that use them. So a base cannot belong
// to another version than the record says, a rename has nothing to move, and
// files with the same content share one entry. This class counts which hashes
// the index still uses, and which are stored; the contents stay in the
// database until a merge asks for one.
//
// Every synced text file needs its base, not only the edited ones: other apps
// and Obsidian itself overwrite a file without asking first, also while the
// plugin is not running. By the time the engine hears of an edit, the content
// before it is gone.
//
// Not having a base is never an error. The merge then tries the server, and
// else keeps both versions.

import { sha256Hex } from "./codec.ts";
import type { FileRecord, IndexStore, StoredBase } from "./types.ts";
import { syncedOf } from "./types.ts";
import { mapLimit } from "./util.ts";

/** Changes to the stored bases, for an `IndexBatch`. */
export interface BaseChanges {
  putBases: StoredBase[];
  deleteBases: string[];
}

export class MergeBases {
  /** The hash each path uses. Only paths that need a base. */
  private readonly used = new Map<string, string>();
  /** How many paths use each hash. */
  private readonly counts = new Map<string, number>();
  /** Hashes in the store. */
  private stored = new Set<string>();
  /** Contents to store with the next index save, and a path that uses each. */
  private readonly staged = new Map<
    string,
    { path: string; data: Uint8Array }
  >();
  /** Hashes some path stopped using since the last save. */
  private readonly released = new Set<string>();
  /** Paths whose base is neither stored nor staged. */
  private readonly missing = new Set<string>();
  /** The last attempt to store a base failed (storage full, say). */
  private broken = false;
  /** Total size of the staged contents. */
  stagedBytes = 0;

  constructor(
    private readonly store: IndexStore,
    /** Whether a file could ever be merged, by its path and synced size. */
    private readonly wants: (path: string, size: number) => boolean,
  ) {}

  /** Reads which bases are stored, and compares that with the index. */
  async open(files: Iterable<FileRecord>): Promise<void> {
    // Unreadable: carry on without. Bases are then stored again.
    this.stored = new Set(await this.store.baseKeys().catch(() => []));
    for (const rec of files) this.track(rec.path, rec);
    for (const sha256 of this.stored) {
      if (!this.counts.has(sha256)) this.released.add(sha256);
    }
  }

  /** Paths whose base could be read from the vault, if storing works. */
  toFill(): string[] {
    return this.broken ? [] : [...this.missing];
  }

  /** The hash of the base `path` lacks, or `null` if it lacks none. */
  missingAt(path: string): string | null {
    return this.missing.has(path) ? this.used.get(path)! : null;
  }

  /** Stops trying to fill the base of `path`, until its record changes. */
  giveUp(path: string): void {
    this.missing.delete(path);
  }

  /**
   * Call whenever the record of `path` changes (`undefined`: removed), or
   * whether the path is excluded. `content` is the content of the synced
   * version, if at hand; the caller has checked its hash.
   */
  track(path: string, rec: FileRecord | undefined, content?: Uint8Array): void {
    const synced = syncedOf(rec);
    const next =
      synced && this.wants(path, synced.size) ? synced.sha256 : undefined;
    const old = this.used.get(path);
    if (next !== old) {
      this.missing.delete(path);
      if (old !== undefined) this.release(path, old);
      if (next !== undefined) {
        this.used.set(path, next);
        this.counts.set(next, (this.counts.get(next) ?? 0) + 1);
      }
    }
    if (next === undefined || this.has(next)) return;
    if (content) this.stage(path, next, content);
    else this.missing.add(path);
  }

  /** The content with this hash, or `null` if it is missing or damaged. */
  async load(sha256: string): Promise<Uint8Array | null> {
    const staged = this.staged.get(sha256);
    if (staged) return staged.data;
    if (!this.stored.has(sha256)) return null;
    try {
      const base = await this.store.loadBase(sha256);
      const data = base && (await unpackBase(base));
      if (data && sha256Hex(data) === sha256) return data;
    } catch {
      // As good as missing.
    }
    this.stored.delete(sha256);
    return null;
  }

  /** What the next index save should store and remove. */
  async changes(): Promise<BaseChanges> {
    const wanted = [...this.staged].filter(([sha256]) =>
      this.counts.has(sha256),
    );
    return {
      putBases: await mapLimit(wanted, 4, ([sha256, { data }]) =>
        packBase(sha256, data),
      ),
      deleteBases: [...this.released].filter((h) => !this.counts.has(h)),
    };
  }

  /** The index was saved, with the `done` part of what `changes` returned. */
  saved(done: BaseChanges): void {
    for (const { sha256 } of done.putBases) {
      this.stored.add(sha256);
      this.broken = false;
    }
    for (const sha256 of done.deleteBases) {
      this.stored.delete(sha256);
      this.released.delete(sha256);
    }
    // Do not hold on to contents that could not be stored.
    for (const [sha256, { path }] of this.staged) {
      if (this.stored.has(sha256) || !this.counts.has(sha256)) continue;
      this.broken = true;
      if (this.used.get(path) === sha256) this.missing.add(path);
    }
    this.staged.clear();
    this.stagedBytes = 0;
  }

  private has(sha256: string): boolean {
    return this.stored.has(sha256) || this.staged.has(sha256);
  }

  private stage(path: string, sha256: string, data: Uint8Array): void {
    this.missing.delete(path);
    this.staged.set(sha256, { path, data });
    this.stagedBytes += data.length;
  }

  private release(path: string, sha256: string): void {
    this.used.delete(path);
    const left = this.counts.get(sha256)! - 1;
    if (left > 0) this.counts.set(sha256, left);
    else {
      this.counts.delete(sha256);
      this.released.add(sha256);
    }
  }
}

/** Compresses a base, if that makes it smaller and the web view can. */
export async function packBase(
  sha256: string,
  data: Uint8Array,
): Promise<StoredBase> {
  try {
    const packed = await pipe(data, new CompressionStream("deflate"));
    if (packed.length < data.length) {
      return { sha256, encoding: "deflate", data: packed };
    }
  } catch {
    // Older web views (iOS before 16.4) have no CompressionStream.
  }
  // A copy if it is part of a larger buffer, which would be stored whole.
  const whole = data.byteLength === data.buffer.byteLength;
  return { sha256, encoding: "raw", data: whole ? data : data.slice() };
}

export async function unpackBase(base: StoredBase): Promise<Uint8Array> {
  if (base.encoding === "raw") return base.data;
  return pipe(base.data, new DecompressionStream("deflate"));
}

async function pipe(
  data: Uint8Array,
  through: CompressionStream | DecompressionStream,
): Promise<Uint8Array> {
  const stream = new Blob([data as Uint8Array<ArrayBuffer>])
    .stream()
    .pipeThrough(through);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
