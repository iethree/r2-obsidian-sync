// Two IndexStore implementations: in memory (tests) and IndexedDB (the
// plugin, plan §4.2).

import {
  emptyIndex,
  type FileRecord,
  type IndexBatch,
  type IndexStore,
  type PendingChanges,
  type StoredBase,
  type StoredIndex,
  type SyncState,
} from "./types.ts";

/** Keeps the index in memory. Copies values in and out, like real storage. */
export class MemoryIndexStore implements IndexStore {
  private state: SyncState;
  private files = new Map<string, FileRecord>();
  private pending: PendingChanges;
  private readonly bases = new Map<string, StoredBase>();
  /** Number of `write` calls, for tests. */
  writes = 0;

  constructor(initial: StoredIndex = emptyIndex()) {
    this.state = structuredClone(initial.state);
    this.pending = structuredClone(initial.pending);
    for (const f of initial.files) this.files.set(f.path, structuredClone(f));
  }

  async load(): Promise<StoredIndex> {
    return structuredClone({
      state: this.state,
      files: [...this.files.values()],
      pending: this.pending,
    });
  }

  async baseKeys(): Promise<string[]> {
    return [...this.bases.keys()];
  }

  async loadBase(sha256: string): Promise<StoredBase | undefined> {
    return structuredClone(this.bases.get(sha256));
  }

  async write(batch: IndexBatch): Promise<void> {
    this.writes++;
    const b = structuredClone(batch);
    for (const path of b.deleteFiles ?? []) this.files.delete(path);
    for (const f of b.putFiles ?? []) this.files.set(f.path, f);
    for (const sha256 of b.deleteBases ?? []) this.bases.delete(sha256);
    for (const base of b.putBases ?? []) this.bases.set(base.sha256, base);
    if (b.state) this.state = b.state;
    if (b.pending) this.pending = b.pending;
  }
}

const FILES = "files";
const META = "meta";
const BASES = "bases";
const STATE_KEY = "state";
const PENDING_KEY = "pending";
/** 1: `files` and `meta`. 2: adds `bases`. */
const DB_VERSION = 2;

/**
 * Keeps the index in IndexedDB, one database per `vaultId`: the plugin passes
 * `<vaultId>.<deviceId>`, so its database is `r2os-sync-<vaultId>.<deviceId>`.
 * It has a `files` store keyed by path, a `meta` store holding the sync state
 * and the pending-change queue, and a `bases` store with the merge bases,
 * keyed by the SHA-256 of their content. The bases are note text, so they are
 * removed when the user leaves the vault (`remove`, `clearBases`). Nothing
 * here is encrypted, and no key is ever stored.
 */
export class IndexedDbIndexStore implements IndexStore {
  private constructor(private readonly db: IDBDatabase) {}

  static databaseName(vaultId: string): string {
    return `r2os-sync-${vaultId}`;
  }

  static async open(
    vaultId: string,
    factory: IDBFactory = globalThis.indexedDB,
  ): Promise<IndexedDbIndexStore> {
    const request = factory.open(
      IndexedDbIndexStore.databaseName(vaultId),
      DB_VERSION,
    );
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(FILES)) {
        db.createObjectStore(FILES, { keyPath: "path" });
      }
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
      if (!db.objectStoreNames.contains(BASES)) {
        db.createObjectStore(BASES, { keyPath: "sha256" });
      }
    };
    return new IndexedDbIndexStore(await promisify(request));
  }

  /**
   * Deletes a vault's database. If it is still open, this waits until it is
   * closed.
   */
  static async remove(
    vaultId: string,
    factory: IDBFactory = globalThis.indexedDB,
  ): Promise<void> {
    await promisify(
      factory.deleteDatabase(IndexedDbIndexStore.databaseName(vaultId)),
    );
  }

  /** Removes a vault's merge bases but keeps its index. */
  static async clearBases(
    vaultId: string,
    factory: IDBFactory = globalThis.indexedDB,
  ): Promise<void> {
    const store = await IndexedDbIndexStore.open(vaultId, factory);
    try {
      const tx = store.db.transaction(BASES, "readwrite");
      tx.objectStore(BASES).clear();
      await committed(tx);
    } finally {
      store.close();
    }
  }

  close(): void {
    this.db.close();
  }

  async load(): Promise<StoredIndex> {
    const tx = this.db.transaction([FILES, META], "readonly");
    const meta = tx.objectStore(META);
    const [files, state, pending] = await Promise.all([
      promisify(tx.objectStore(FILES).getAll() as IDBRequest<FileRecord[]>),
      promisify(meta.get(STATE_KEY) as IDBRequest<SyncState | undefined>),
      promisify(
        meta.get(PENDING_KEY) as IDBRequest<PendingChanges | undefined>,
      ),
    ]);
    const empty = emptyIndex();
    return {
      state: state ?? empty.state,
      files,
      pending: pending ?? empty.pending,
    };
  }

  async baseKeys(): Promise<string[]> {
    const tx = this.db.transaction(BASES, "readonly");
    const keys = await promisify(tx.objectStore(BASES).getAllKeys());
    return keys as string[];
  }

  async loadBase(sha256: string): Promise<StoredBase | undefined> {
    const tx = this.db.transaction(BASES, "readonly");
    return promisify(
      tx.objectStore(BASES).get(sha256) as IDBRequest<StoredBase | undefined>,
    );
  }

  async write(batch: IndexBatch): Promise<void> {
    const tx = this.db.transaction([FILES, META, BASES], "readwrite");
    const done = committed(tx);
    try {
      const files = tx.objectStore(FILES);
      const bases = tx.objectStore(BASES);
      const meta = tx.objectStore(META);
      for (const path of batch.deleteFiles ?? []) files.delete(path);
      for (const f of batch.putFiles ?? []) files.put(f);
      for (const sha256 of batch.deleteBases ?? []) bases.delete(sha256);
      for (const base of batch.putBases ?? []) bases.put(base);
      if (batch.state) meta.put(batch.state, STATE_KEY);
      if (batch.pending) meta.put(batch.pending, PENDING_KEY);
    } catch (e) {
      // Else the requests made so far would still be committed.
      done.catch(() => {});
      tx.abort();
      throw e;
    }
    await done;
  }
}

function committed(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    // Not onerror: the transaction is over, and its error known, on abort.
    tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
  });
}

function promisify<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
