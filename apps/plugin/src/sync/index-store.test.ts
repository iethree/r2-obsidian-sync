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

    test("keeps merge bases apart from the index", async () => {
      const store = await make();
      const base = (n: number) => ({
        sha256: `${n}`.repeat(64),
        encoding: "raw" as const,
        data: new Uint8Array([n]),
      });
      await store.write({
        putFiles: [record("a.md")],
        putBases: [base(1), base(2)],
      });
      await store.write({
        putBases: [base(3)],
        deleteBases: [base(1).sha256, "none"],
      });
      expect((await store.baseKeys()).sort()).toEqual(
        [2, 3].map((n) => base(n).sha256),
      );
      expect(await store.loadBase(base(2).sha256)).toEqual(base(2));
      expect(await store.loadBase(base(1).sha256)).toBeUndefined();
      expect(Object.keys(await store.load()).sort()).toEqual([
        "files",
        "pending",
        "state",
      ]);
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

describe("leaving a vault", () => {
  const base = {
    sha256: "a".repeat(64),
    encoding: "raw" as const,
    data: new Uint8Array([1]),
  };

  test("clearBases removes the note text and keeps the index", async () => {
    const factory = new IDBFactory();
    const store = await IndexedDbIndexStore.open("vault_0123456789", factory);
    await store.write({ putFiles: [record("a.md")], putBases: [base] });
    store.close();
    await IndexedDbIndexStore.clearBases("vault_0123456789", factory);
    const again = await IndexedDbIndexStore.open("vault_0123456789", factory);
    expect(await again.baseKeys()).toEqual([]);
    expect((await again.load()).files).toEqual([record("a.md")]);
  });

  test("remove deletes the database once it is closed", async () => {
    const factory = new IDBFactory();
    const store = await IndexedDbIndexStore.open("vault_0123456789", factory);
    await store.write({ putFiles: [record("a.md")], putBases: [base] });
    const removed = IndexedDbIndexStore.remove("vault_0123456789", factory);
    store.close();
    await removed;
    expect(await factory.databases()).toEqual([]);
  });
});

test("a write that throws half way changes nothing", async () => {
  const store = await IndexedDbIndexStore.open("v", new IDBFactory());
  const bad = { ...record("b.md"), mtime: (() => {}) as unknown as number };
  await expect(
    store.write({ putFiles: [record("a.md"), bad] }),
  ).rejects.toThrow();
  expect((await store.load()).files).toEqual([]);
});
