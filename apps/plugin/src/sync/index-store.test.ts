import { describe, expect, test } from "bun:test";
import { IDBFactory } from "fake-indexeddb";
import { IndexedDbIndexStore, MemoryIndexStore } from "./index-store.ts";
import type { FileRecord, IndexStore } from "./types.ts";

const record = (path: string, seq = 1): FileRecord => ({
  path,
  sha256: "a".repeat(64),
  size: 3,
  mtime: 10,
  syncedSeq: seq,
  syncedSha256: "a".repeat(64),
  syncedSize: 3,
  syncedChunks: ["c".repeat(52)],
  syncedMtime: 10,
});

const stores: [string, () => Promise<IndexStore>][] = [
  ["MemoryIndexStore", async () => new MemoryIndexStore()],
  [
    "IndexedDbIndexStore",
    () => IndexedDbIndexStore.open("vault_0123456789", new IDBFactory()),
  ],
];

for (const [name, make] of stores) {
  describe(name, () => {
    test("starts empty", async () => {
      const store = await make();
      expect(await store.load()).toEqual({
        state: { lastSeq: 0, highestSeq: 0 },
        files: [],
        pending: { paths: [], renames: [] },
      });
    });

    test("applies batches", async () => {
      const store = await make();
      await store.write({
        putFiles: [record("a.md"), record("b.md")],
        state: { lastSeq: 1, highestSeq: 1 },
        pending: { paths: ["c.md"], renames: [{ from: "x", to: "c.md" }] },
      });
      await store.write({
        putFiles: [record("a.md", 2)],
        deleteFiles: ["b.md"],
        state: { lastSeq: 2, highestSeq: 3 },
      });
      const loaded = await store.load();
      expect(loaded.files).toEqual([record("a.md", 2)]);
      expect(loaded.state).toEqual({ lastSeq: 2, highestSeq: 3 });
      expect(loaded.pending).toEqual({
        paths: ["c.md"],
        renames: [{ from: "x", to: "c.md" }],
      });
    });

    test("does not share objects with the caller", async () => {
      const store = await make();
      const r = record("a.md");
      await store.write({ putFiles: [r] });
      r.syncedSeq = 99;
      const loaded = await store.load();
      expect(loaded.files[0]!.syncedSeq).toBe(1);
    });
  });
}

test("IndexedDbIndexStore persists across connections", async () => {
  const factory = new IDBFactory();
  const first = await IndexedDbIndexStore.open("vault_0123456789", factory);
  await first.write({
    putFiles: [record("a.md")],
    state: { lastSeq: 5, highestSeq: 5 },
  });
  first.close();
  const second = await IndexedDbIndexStore.open("vault_0123456789", factory);
  expect((await second.load()).state.lastSeq).toBe(5);
  const other = await IndexedDbIndexStore.open("vault_other0000", factory);
  expect((await other.load()).files).toEqual([]);
});
