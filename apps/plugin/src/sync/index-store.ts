// Two IndexStore implementations: in memory (tests) and IndexedDB (the
// plugin, plan §4.2).

import {
  emptyIndex,
  type FileRecord,
  type IndexBatch,
  type IndexStore,
  type PendingChanges,
  type StoredIndex,
  type SyncState,
} from "./types.ts";

/** Keeps the index in memory. Copies values in and out, like real storage. */
export class MemoryIndexStore implements IndexStore {
  private state: SyncState;
  private files = new Map<string, FileRecord>();
  private pending: PendingChanges;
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

  async write(batch: IndexBatch): Promise<void> {
    this.writes++;
    const b = structuredClone(batch);
    for (const path of b.deleteFiles ?? []) this.files.delete(path);
    for (const f of b.putFiles ?? []) this.files.set(f.path, f);
    if (b.state) this.state = b.state;
    if (b.pending) this.pending = b.pending;
  }
}

const FILES = "files";
const META = "meta";
const STATE_KEY = "state";
const PENDING_KEY = "pending";
const DB_VERSION = 1;

/**
 * Keeps the index in IndexedDB, one database per vault: `r2os-sync-<vaultId>`
 * with a `files` store keyed by path and a `meta` store holding the sync state
 * and the pending-change queue.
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
    };
    return new IndexedDbIndexStore(await promisify(request));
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

  async write(batch: IndexBatch): Promise<void> {
    const tx = this.db.transaction([FILES, META], "readwrite");
    const files = tx.objectStore(FILES);
    const meta = tx.objectStore(META);
    for (const path of batch.deleteFiles ?? []) files.delete(path);
    for (const f of batch.putFiles ?? []) files.put(f);
    if (batch.state) meta.put(batch.state, STATE_KEY);
    if (batch.pending) meta.put(batch.pending, PENDING_KEY);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("transaction aborted"));
    });
  }
}

function promisify<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
