// Interfaces between the sync engine and the world around it: the vault, the
// local index store and the clock. Nothing here depends on Obsidian, Node or
// Bun, so tests can run the engine against in-memory versions.

/** What the engine needs from `stat`. */
export interface FileStat {
  size: number;
  /** Milliseconds since the Unix epoch. */
  mtime: number;
}

/**
 * The vault as the engine sees it. Paths are vault-relative with `/`
 * separators, as Obsidian reports them. The Obsidian implementation maps these
 * onto `vault.readBinary`, `vault.process`/`createBinary`/`modifyBinary`,
 * `fileManager.trashFile` and `vault.rename` (plan §6.3).
 *
 * The engine decides what to do with a file from a read, then waits (for a
 * download, say) before it acts, and the user can save in between. So every
 * write and delete is conditional: it names the SHA-256 the file must still
 * have, and does nothing if the file changed. See `ObsidianVaultAdapter` for
 * how close to atomic Obsidian lets the check and the write be.
 */
export interface VaultAdapter {
  /** Every file in the vault. Folders are not listed. */
  list(): Promise<string[]>;
  /** `null` if there is no file at `path`. */
  stat(path: string): Promise<FileStat | null>;
  /**
   * `background`: a read the user is not waiting for, which progress shown
   * to them should leave out.
   */
  read(path: string, options?: { background?: boolean }): Promise<Uint8Array>;
  /**
   * Writes `data` to `path` if the file there still has the SHA-256
   * `expected` (`null`: if there is no file), creating parent folders as
   * needed. Returns the stat of the written file, or `null` if the file had
   * changed and nothing was written.
   */
  writeIfUnchanged(
    path: string,
    expected: string | null,
    data: Uint8Array,
    options?: { mtime?: number },
  ): Promise<FileStat | null>;
  /**
   * Deletes `path` if the file there still has the SHA-256 `expected`.
   * Returns false if it had changed (or was gone) and nothing was deleted.
   */
  deleteIfUnchanged(path: string, expected: string): Promise<boolean>;
  /**
   * Moves a file, creating parent folders as needed. Throws, moving nothing,
   * if `to` exists. The content moves as it is, so a save just before the
   * move is not lost; the caller hashes `to` afterwards.
   */
  rename(from: string, to: string): Promise<void>;
}

/** A version of a file as the server knows it. */
export interface SyncedVersion {
  /** The seq of the commit (or checkpoint) that produced this version. */
  seq: number;
  sha256: string;
  size: number;
  chunks: string[];
  mtime: number;
}

/**
 * The index entry for one path (plan §4.2).
 *
 * `sha256`, `size` and `mtime` describe the local file the last time the
 * engine hashed it. They are a cache: when `stat` still reports the same size
 * and mtime, the engine trusts `sha256` instead of reading the file again.
 *
 * The `synced*` fields describe the version the server has for this path, as
 * of the device's last pull or push. `syncedSha256` is `null` for a file the
 * server does not have yet. The file has a local change exactly when its
 * current hash differs from `syncedSha256` (an absent file counts as `null`).
 */
export interface FileRecord {
  path: string;
  sha256: string;
  size: number;
  mtime: number;
  syncedSeq: number;
  syncedSha256: string | null;
  syncedSize: number;
  syncedChunks: string[];
  syncedMtime: number;
}

/** The version the server has for a record's path, or `null` if it has none. */
export function syncedOf(rec: FileRecord | undefined): SyncedVersion | null {
  if (!rec || rec.syncedSha256 === null) return null;
  return {
    seq: rec.syncedSeq,
    sha256: rec.syncedSha256,
    size: rec.syncedSize,
    chunks: rec.syncedChunks,
    mtime: rec.syncedMtime,
  };
}

/** Where a remote change came from. */
export interface Origin {
  seq: number;
  deviceId: string;
  ts: number;
}

/** A file that pending commits rename. */
export interface MovedFile {
  /** Its final version. */
  version: SyncedVersion;
  /** Who wrote or moved it, if the log tells. */
  origin: Origin | null;
  /**
   * The index path that holds the file now: its old path until it is moved,
   * then its new one. `null`: the device has to download it.
   */
  from: string | null;
}

/** A pull that started changing files. Its commits are not all applied yet. */
export interface UnfinishedPull {
  /** The seq the pull is heading for. */
  seq: number;
  /** The renamed files, by final path. */
  moved: Map<string, MovedFile>;
}

export interface SyncState {
  /** Everything up to this commit is applied locally. 0: nothing yet. */
  lastSeq: number;
  /** The highest head the server has reported. Used for rollback detection. */
  highestSeq: number;
  /** Set while a pull that renames files is being applied. */
  unfinished?: UnfinishedPull | undefined;
}

export interface Rename {
  from: string;
  to: string;
}

/** The change queue not yet pushed. Renames are hints for building commits. */
export interface PendingChanges {
  paths: string[];
  renames: Rename[];
}

export interface StoredIndex {
  state: SyncState;
  files: FileRecord[];
  pending: PendingChanges;
}

/** The content of a synced version, kept to merge against (plan §4.3). */
export interface StoredBase {
  /** Of the content itself, not of `data`. */
  sha256: string;
  /** How `data` holds the content. */
  encoding: "raw" | "deflate";
  data: Uint8Array;
}

/** One atomic update of the index. */
export interface IndexBatch {
  putFiles?: FileRecord[];
  deleteFiles?: string[];
  putBases?: StoredBase[];
  /** Hashes of the bases to remove. */
  deleteBases?: string[];
  state?: SyncState;
  pending?: PendingChanges;
}

/**
 * Persistent storage for one vault's local index (plan §4.2). The engine
 * loads it once and then writes through it. Each `write` must be atomic.
 *
 * Merge bases are the exception: `load` leaves them out, since together they
 * are as big as all the notes, and they are read one at a time.
 */
export interface IndexStore {
  load(): Promise<StoredIndex>;
  /** The hashes of the stored bases, without their contents. */
  baseKeys(): Promise<string[]>;
  loadBase(sha256: string): Promise<StoredBase | undefined>;
  write(batch: IndexBatch): Promise<void>;
}

export function emptyIndex(): StoredIndex {
  return {
    state: { lastSeq: 0, highestSeq: 0 },
    files: [],
    pending: { paths: [], renames: [] },
  };
}

/** Time and timers, injectable so tests can control them. */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (handle) =>
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};
