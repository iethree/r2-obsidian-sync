// Merge bases kept on the device (card #36): merging must work once the
// server has deleted every version but the latest.

import { beforeEach, describe, expect, test } from "bun:test";
import {
  deriveVaultSubkeys,
  generateVaultKey,
  type VaultSubkeys,
} from "@privatesync/crypto";
import { IDBFactory } from "fake-indexeddb";
import type { ApiClient } from "./api.ts";
import { sha256Hex } from "./codec.ts";
import { keepBothResolver } from "./conflict.ts";
import { planGc, runGc } from "./gc.ts";
import { IndexedDbIndexStore, MemoryIndexStore } from "./index-store.ts";
import { packBase, unpackBase } from "./merge-bases.ts";
import { TestDevice, type TestDeviceOptions } from "./testing/device.ts";
import { FakeServer } from "./testing/fake-server.ts";
import { ManualClock } from "./testing/manual-clock.ts";
import type { IndexBatch, IndexStore, StoredIndex } from "./types.ts";

const vaultId = "vault_0123456789";
const LINES = "one\ntwo\nthree\nfour\nfive\nsix\n";
const FROM_A = LINES.replace("one", "one (A)");
const FROM_B = LINES.replace("six", "six (B)");
const MERGED = FROM_A.replace("six", "six (B)");
const enc = (text: string) => new TextEncoder().encode(text);
const sha = (text: string) => sha256Hex(enc(text));

let keys: VaultSubkeys;
let clock: ManualClock;
let server: FakeServer;

beforeEach(() => {
  keys = deriveVaultSubkeys(generateVaultKey());
  clock = new ManualClock();
  server = new FakeServer(clock);
});

function device(
  deviceId: string,
  options: Partial<TestDeviceOptions> = {},
): Promise<TestDevice> {
  return TestDevice.create({
    server,
    vaultId,
    deviceId,
    keys,
    clock,
    checkpointInterval: 0,
    ...options,
  });
}

async function twoDevices(
  files: Record<string, string> = { "note.md": LINES },
  options: Partial<TestDeviceOptions> = {},
) {
  const a = await device("device-A0000");
  const b = await device("device-B0000", options);
  for (const [path, text] of Object.entries(files)) await a.write(path, text);
  await a.sync();
  await b.sync();
  return { a, b };
}

/** Leaves only the latest version of each file on the server. */
async function keepLatestOnly(): Promise<void> {
  const o = { api: server.client("device-G0000"), keys, vaultId };
  const later = clock.now() + 2 * 24 * 60 * 60 * 1000;
  const plan = await planGc(o, { mode: "days", days: 1 }, later);
  await runGc(o, plan, server.adminSecret);
}

async function expectMerged(d: TestDevice, path: string, text: string) {
  expect(d.vault.snapshot()).toEqual({ [path]: text });
  expect(d.conflicts()).toEqual([
    expect.objectContaining({ kind: "merged", path }),
  ]);
}

/** Stops `d` as if the app was closed, and opens it again on its stores. */
async function reopen(
  d: TestDevice,
  index: IndexStore = d.index,
  options: Partial<TestDeviceOptions> = {},
): Promise<TestDevice> {
  d.engine.close();
  await d.settle();
  return device("device-B0000", { vault: d.vault, index, ...options });
}

/** The same index as `d` has, but made before merge bases were kept. */
async function withoutBases(d: TestDevice): Promise<MemoryIndexStore> {
  return new MemoryIndexStore(await d.index.load());
}

describe("a merge when the server no longer has the base", () => {
  test("of a file this device pulled", async () => {
    const { a, b } = await twoDevices();
    await a.write("note.md", FROM_A);
    await a.sync();
    await keepLatestOnly();
    await b.write("note.md", FROM_B);
    await b.sync();
    await expectMerged(b, "note.md", MERGED);
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "note.md": MERGED });
  });

  test("of a file this device pushed", async () => {
    const { a, b } = await twoDevices();
    await b.write("note.md", FROM_B);
    await b.sync();
    await keepLatestOnly();
    await a.write("note.md", FROM_A);
    await a.sync();
    await expectMerged(a, "note.md", MERGED);
  });

  test("edited while Obsidian was closed", async () => {
    const { a, b } = await twoDevices();
    await a.write("note.md", FROM_A);
    await a.sync();
    await keepLatestOnly();
    b.engine.close();
    await b.vault.writeText("note.md", FROM_B);
    const again = await reopen(b);
    await again.sync({ scan: true });
    await expectMerged(again, "note.md", MERGED);
  });

  test("renamed by the other device, then edited by both", async () => {
    const { a, b } = await twoDevices();
    await a.vault.rename("note.md", "moved.md");
    await a.sync();
    await b.sync();
    await a.write("moved.md", FROM_A);
    await a.sync();
    await keepLatestOnly();
    await b.write("moved.md", FROM_B);
    await b.sync();
    await expectMerged(b, "moved.md", MERGED);
  });

  test("renamed and edited here, and edited by the other device", async () => {
    const { a, b } = await twoDevices();
    await a.write("note.md", FROM_A);
    await a.sync();
    await keepLatestOnly();
    await b.vault.rename("note.md", "moved.md");
    await b.write("moved.md", FROM_B);
    await b.sync();
    await expectMerged(b, "moved.md", MERGED);
    const bases = await b.bases();
    expect(bases.stored).toEqual(bases.wanted);
  });

  test("renamed here, with the rename not pushed yet", async () => {
    // Unedited, edited, and edited to what the other device made of it.
    for (const edit of [LINES, FROM_B, FROM_A]) {
      server = new FakeServer(clock);
      const { a, b } = await twoDevices();
      await a.write("note.md", FROM_A);
      await a.sync();
      await b.vault.rename("note.md", "moved.md");
      if (edit !== LINES) await b.write("moved.md", edit);
      await b.settle();
      await b.engine.pull();
      // Only `note.md` is synced, and there is no such file here any more.
      expect((await b.bases()).stored).toEqual([sha(FROM_A)]);
      await a.write("note.md", FROM_A.replace("three", "three (A)"));
      await a.sync();
      await keepLatestOnly();
      await b.write("moved.md", MERGED);
      b.events.length = 0;
      await b.sync();
      const text = MERGED.replace("three", "three (A)");
      await expectMerged(b, "moved.md", text);
    }
  });

  test("merged before, then edited by both again", async () => {
    const { a, b } = await twoDevices();
    await a.write("note.md", FROM_A);
    await a.sync();
    await b.write("note.md", FROM_B);
    await b.sync();
    await a.sync();
    expect(await b.bases()).toEqual({
      stored: [sha(MERGED)],
      wanted: [sha(MERGED)],
    });
    await a.write("note.md", MERGED.replace("two", "two (A)"));
    await a.sync();
    await keepLatestOnly();
    await b.write("note.md", MERGED.replace("five", "five (B)"));
    b.events.length = 0;
    await b.sync();
    const text = MERGED.replace("two", "two (A)").replace("five", "five (B)");
    await expectMerged(b, "note.md", text);
  });

  test("after a merge or a conflict copy whose push failed", async () => {
    for (const [edit, kind] of [
      [FROM_B, "merged"],
      [LINES.replace("one", "one (B)"), "both-modified"],
    ] as const) {
      server = new FakeServer(clock);
      const { a, b } = await twoDevices();
      await a.write("note.md", FROM_A);
      await a.sync();
      await b.write("note.md", edit);
      // Only the pull: the result is not pushed yet.
      await b.engine.pull();
      expect(b.conflicts()).toEqual([expect.objectContaining({ kind })]);
      // The base is now the version both edits meet on, not the local file.
      expect((await b.bases()).stored).toEqual([sha(FROM_A)]);
      const local = b.vault.text("note.md")!;
      await a.write("note.md", FROM_A.replace("three", "three (A)"));
      await a.sync();
      await keepLatestOnly();
      b.events.length = 0;
      await b.sync();
      expect(b.vault.text("note.md")).toBe(local.replace("three", "three (A)"));
      expect(b.conflicts()).toEqual([
        expect.objectContaining({ kind: "merged" }),
      ]);
    }
  });
});

describe("a missing base", () => {
  test("is downloaded if the server still has it", async () => {
    const { a, b } = await twoDevices();
    await a.write("note.md", FROM_A);
    await a.sync();
    b.engine.close();
    await b.vault.writeText("note.md", FROM_B);
    const old = await reopen(b, await withoutBases(b));
    const before = server.stats.getChunk;
    await old.sync({ scan: true });
    await expectMerged(old, "note.md", MERGED);
    expect(server.stats.getChunk - before).toBe(2);
  });

  test("gives a conflict copy if the server does not have it either", async () => {
    const { a, b } = await twoDevices();
    await a.write("note.md", FROM_A);
    await a.sync();
    await keepLatestOnly();
    b.engine.close();
    await b.vault.writeText("note.md", FROM_B);
    const old = await reopen(b, await withoutBases(b));
    await old.sync({ scan: true });
    expect(old.conflicts()).toEqual([
      expect.objectContaining({ kind: "both-modified", path: "note.md" }),
    ]);
    expect(Object.values(old.vault.snapshot()).sort()).toEqual(
      [FROM_A, FROM_B].sort(),
    );
    await a.sync();
    expect(a.vault.snapshot()).toEqual(old.vault.snapshot());
  });

  test("a damaged base counts as missing", async () => {
    for (const damaged of [
      // Merging against this one would work, but be wrong.
      { encoding: "raw", data: enc(LINES.replace("three", "3")) },
      { encoding: "deflate", data: enc("not deflate") },
    ] as const) {
      server = new FakeServer(clock);
      const { a, b } = await twoDevices();
      await b.index.write({ putBases: [{ sha256: sha(LINES), ...damaged }] });
      await a.write("note.md", FROM_A);
      await a.sync();
      await keepLatestOnly();
      await b.write("note.md", FROM_B);
      await b.sync();
      expect(b.conflicts()).toEqual([
        expect.objectContaining({ kind: "both-modified" }),
      ]);
      const bases = await b.bases();
      expect(bases.stored).toEqual(bases.wanted);
    }
  });
});

describe("what is stored", () => {
  test("text files up to 2 MiB, and nothing for a resolver without merges", async () => {
    const big = "x".repeat(2 * 1024 * 1024 + 1);
    const files = {
      "a.md": "a",
      "b.canvas": "{}",
      "c.png": "c",
      "big.txt": big,
      "limit.txt": big.slice(1),
      noext: "n",
    };
    const { a, b } = await twoDevices(files, {
      conflictResolver: keepBothResolver,
    });
    expect((await a.bases()).stored).toEqual(
      [sha("a"), sha("{}"), sha(big.slice(1))].sort(),
    );
    expect((await b.bases()).stored).toEqual([]);
  });

  test("the pushed content, not what is on disk by then", async () => {
    const a = await device("device-A0000");
    await a.write("note.md", LINES);
    let saved = false;
    server.beforePush = async () => {
      if (saved) return;
      saved = true;
      await a.vault.writeText("note.md", FROM_B);
    };
    await a.engine.flush();
    expect(a.vault.text("note.md")).toBe(FROM_B);
    expect((await a.bases()).stored).toEqual([sha(LINES)]);
  });

  test("entries go when a file is edited, deleted or renamed to another type", async () => {
    const { a, b } = await twoDevices({
      "edited.md": "1",
      "deleted.md": "2",
      "renamed.md": "3",
      "moved.md": "4",
      "copy 1.md": "same",
      "copy 2.md": "same",
    });
    expect((await b.bases()).stored).toHaveLength(5);
    await a.write("edited.md", "5");
    await a.vault.delete("deleted.md");
    await a.vault.rename("renamed.md", "renamed.bin");
    await a.vault.rename("moved.md", "dir/moved.md");
    await a.vault.delete("copy 1.md");
    await a.sync();
    await b.sync();
    const left = ["4", "5", "same"].map(sha).sort();
    expect((await a.bases()).stored).toEqual(left);
    expect((await b.bases()).stored).toEqual(left);
    await b.vault.delete("copy 2.md");
    await b.sync();
    expect((await b.bases()).stored).toEqual(["4", "5"].map(sha).sort());
  });

  test("entries of a path go once it is excluded, and come back", async () => {
    let excluded = false;
    const isExcluded = (p: string) => excluded && p.startsWith("private/");
    const { b } = await twoDevices(
      { "private/a.md": "secret", "b.md": "b" },
      { isExcluded },
    );
    excluded = true;
    await b.engine.scan();
    await b.settle();
    expect((await b.bases()).stored).toEqual([sha("b")]);
    excluded = false;
    await b.engine.scan();
    await b.settle();
    expect((await b.bases()).stored).toEqual([sha("b"), sha("secret")].sort());

    // Excluded while the plugin was not running.
    excluded = true;
    const again = await reopen(b, b.index, { isExcluded });
    await again.sync();
    expect((await again.bases()).stored).toEqual([sha("b")]);
  });

  test("each base is written once, not with every index save", async () => {
    const index = new RecordingStore();
    const { b } = await twoDevices({ "a.md": "a", "b.md": "b" }, { index });
    expect(index.basesWritten).toBe(2);
    await b.vault.rename("a.md", "c.md");
    await b.sync({ scan: true });
    expect(index.basesWritten).toBe(2);
    await b.write("b.md", "b2");
    await b.sync();
    expect(index.basesWritten).toBe(3);
  });
});

/** Counts the bases it stores. `full` makes storing any fail. */
class RecordingStore extends MemoryIndexStore {
  basesWritten = 0;
  full = false;

  override async write(batch: IndexBatch): Promise<void> {
    const puts = batch.putBases?.length ?? 0;
    if (this.full && puts > 0) throw new Error("QuotaExceededError");
    await super.write(batch);
    this.basesWritten += puts;
  }
}

describe("when a base cannot be stored", () => {
  test("sync goes on, and merges use the server", async () => {
    const index = new RecordingStore();
    const { a, b } = await twoDevices(
      { "note.md": LINES, "old.md": "old" },
      { index },
    );
    index.full = true;
    await a.write("note.md", LINES + "seven\n");
    await a.write("old.md", "new");
    await a.sync();
    await b.sync();
    // The index was saved without the new bases, and the old ones are gone.
    expect(b.engine.lastSeq).toBe(2);
    expect((await index.load()).state.lastSeq).toBe(2);
    expect((await b.bases()).stored).toEqual([]);

    await a.write("note.md", FROM_A + "seven\n");
    await a.sync();
    await b.write("note.md", FROM_B + "seven\n");
    await b.sync();
    expect(b.vault.text("note.md")).toBe(MERGED + "seven\n");
    expect(b.engine.pendingPaths).toEqual([]);

    // Once there is room, the next base that is stored brings back the rest.
    index.full = false;
    await b.write("other.md", "x");
    await b.sync();
    const bases = await b.bases();
    expect(bases.wanted).toHaveLength(3);
    expect(bases.stored).toEqual(bases.wanted);
  });

  test("unreadable bases do not stop the engine from opening", async () => {
    const { a, b } = await twoDevices();
    const index = await withoutBases(b);
    index.baseKeys = () => Promise.reject(new Error("broken"));
    index.loadBase = () => Promise.reject(new Error("broken"));
    const again = await reopen(b, index);
    await a.write("note.md", FROM_A);
    await a.sync();
    await again.write("note.md", FROM_B);
    await again.sync();
    await expectMerged(again, "note.md", MERGED);
  });
});

describe("an install from before bases were kept", () => {
  test("upgrades the database and fills the bases without downloading", async () => {
    const { a, b } = await twoDevices({
      "note.md": LINES,
      "edited.md": "before",
      "image.png": "png",
    });
    b.engine.close();
    await b.vault.writeText("edited.md", "after");
    const old = await b.index.load();
    old.pending = { paths: ["edited.md"], renames: [{ from: "x", to: "y" }] };
    old.state.unfinished = {
      seq: 1,
      moved: new Map([
        ["note.md", { version: version(LINES), origin: null, from: "note.md" }],
      ]),
    };
    const factory = new IDBFactory();
    await createVersion1(factory, old);

    const index = await IndexedDbIndexStore.open(vaultId, factory);
    const byPath = (s: StoredIndex) => ({
      ...s,
      files: s.files.sort((x, y) => (x.path < y.path ? -1 : 1)),
    });
    expect(byPath(await index.load())).toEqual(byPath(old));
    expect(await index.baseKeys()).toEqual([]);

    // Offline at first: the bases are filled anyway.
    const inner = server.client("device-B0000");
    let online = false;
    const api: ApiClient = {
      ...inner,
      listCommits: async (...args) => {
        if (!online) throw new Error("offline");
        return inner.listCommits(...args);
      },
    };
    const again = await reopen(b, index, { api });
    const before = server.stats.getChunk;
    await expect(again.engine.sync({ scan: true })).rejects.toThrow("offline");
    await again.settle();
    // Not the edited one: its synced content is gone.
    expect((await again.bases()).stored).toEqual([sha(LINES)]);
    expect(server.stats.getChunk).toBe(before);

    online = true;
    await a.write("note.md", FROM_A);
    await a.sync();
    await keepLatestOnly();
    await again.write("note.md", FROM_B);
    await again.sync();
    expect(again.vault.text("note.md")).toBe(MERGED);
    const bases = await again.bases();
    expect(bases.stored).toEqual(bases.wanted);
    expect(bases.stored).toHaveLength(2);
  });

  test("the fill runs in steps after the first sync, and resumes", async () => {
    const files = Object.fromEntries(
      Array.from({ length: 100 }, (_, i) => [`n${i}.md`, `note ${i}`]),
    );
    const { b } = await twoDevices(files);
    const index = new RecordingStore(await b.index.load());
    const first = await device("device-B0000", { vault: b.vault, index });
    await first.engine.pull();
    // The pull did not wait for it.
    expect(index.basesWritten).toBe(0);
    await first.engine.idle();
    first.engine.close();
    await first.engine.idle();
    const done = index.basesWritten;
    expect(done).toBeGreaterThan(0);
    expect(done).toBeLessThan(100);

    const second = await reopen(b, index);
    await second.engine.pull();
    while (index.basesWritten < 100) await second.engine.idle();
    await second.settle();
    // Only the rest was written.
    expect(index.basesWritten).toBe(100);
    expect(await index.baseKeys()).toHaveLength(100);
  });
});

const version = (text: string) => ({
  seq: 1,
  sha256: sha(text),
  size: enc(text).length,
  chunks: [],
  mtime: 1,
});

/** The database as version 1 of the schema had it. */
async function createVersion1(factory: IDBFactory, content: StoredIndex) {
  const request = factory.open(IndexedDbIndexStore.databaseName(vaultId), 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore("files", { keyPath: "path" });
    request.result.createObjectStore("meta");
  };
  await new Promise((r) => (request.onsuccess = r));
  const db = request.result;
  const tx = db.transaction(["files", "meta"], "readwrite");
  for (const f of content.files) tx.objectStore("files").put(f);
  tx.objectStore("meta").put(content.state, "state");
  tx.objectStore("meta").put(content.pending, "pending");
  await new Promise((r) => (tx.oncomplete = r));
  db.close();
}

describe("packBase", () => {
  const long = enc(LINES.repeat(50));

  test("compresses when that helps", async () => {
    const packed = await packBase("x", long);
    expect(packed.encoding).toBe("deflate");
    expect(packed.data.length).toBeLessThan(long.length / 4);
    expect(await unpackBase(packed)).toEqual(long);
    for (const text of ["", "a", "short"]) {
      const raw = await packBase("x", enc(text));
      expect(raw.encoding).toBe("raw");
      expect(await unpackBase(raw)).toEqual(enc(text));
    }
  });

  test("stores the content as it is without CompressionStream", async () => {
    const original = globalThis.CompressionStream;
    // @ts-expect-error: an older web view.
    globalThis.CompressionStream = undefined;
    try {
      const part = long.subarray(10, 20);
      const raw = await packBase("x", part);
      expect(raw.encoding).toBe("raw");
      expect(raw.data).toEqual(part);
      // Not the whole buffer, which storage would copy.
      expect(raw.data.buffer.byteLength).toBe(10);
    } finally {
      globalThis.CompressionStream = original;
    }
  });
});
