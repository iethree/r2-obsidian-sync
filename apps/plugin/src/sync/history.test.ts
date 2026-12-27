import { beforeEach, describe, expect, test } from "bun:test";
import {
  deriveVaultSubkeys,
  generateVaultKey,
  randomBytes,
  type VaultSubkeys,
} from "@privatesync/crypto";
import {
  bytesToBase64Url,
  type Checkpoint,
  type Commit,
} from "@privatesync/protocol";
import { ApiError, type GcApiClient } from "./api.ts";
import {
  decodeCommit,
  encodeCheckpoint,
  encodeCommit,
  sha256Hex,
} from "./codec.ts";
import {
  restoreDeleted,
  restoredCopyPath,
  restoreVersion,
  UnsyncedChangesError,
  VersionHistory,
  VersionUnavailableError,
} from "./history.ts";
import { buildCheckpoint } from "./snapshot.ts";
import { TestDevice } from "./testing/device.ts";
import { FakeServer } from "./testing/fake-server.ts";
import { ManualClock } from "./testing/manual-clock.ts";

const vaultId = "vault_0123456789";
let keys: VaultSubkeys;
let clock: ManualClock;
let server: FakeServer;

beforeEach(() => {
  keys = deriveVaultSubkeys(generateVaultKey());
  clock = new ManualClock();
  server = new FakeServer(clock);
});

function device(deviceId: string): Promise<TestDevice> {
  return TestDevice.create({ server, vaultId, deviceId, keys, clock });
}

function history(api: GcApiClient = server.client("device-H0000")) {
  return new VersionHistory({ vaultId, keys, api });
}

const enc = (text: string) => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Writes `text` to `path` on `d`, syncs, and moves the clock on a minute. */
async function commit(d: TestDevice, path: string, text: string) {
  await d.write(path, text);
  await d.sync();
  await clock.advance(60_000);
}

function restoreDeps(d: TestDevice, h: VersionHistory) {
  return { history: h, vault: d.vault, sync: d.engine };
}

describe("listing versions", () => {
  test("lists every version of a path, newest first, with time, device, size and hash", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    const t0 = clock.now();
    await commit(a, "note.md", "one");
    await b.sync();
    await commit(b, "note.md", "two!");
    await a.sync();
    await commit(a, "other.md", "unrelated");
    await commit(a, "note.md", "three");

    const versions = await history().versions("note.md");
    expect(versions).toEqual([
      expect.objectContaining({
        seq: 4,
        path: "note.md",
        kind: "put",
        deviceId: "device-A0000",
        ts: t0 + 180_000,
        size: 5,
        sha256: sha256Hex(enc("three")),
      }),
      expect.objectContaining({
        seq: 2,
        deviceId: "device-B0000",
        ts: t0 + 60_000,
        size: 4,
        sha256: sha256Hex(enc("two!")),
      }),
      expect.objectContaining({
        seq: 1,
        deviceId: "device-A0000",
        ts: t0,
        size: 3,
        sha256: sha256Hex(enc("one")),
      }),
    ]);
  });

  test("fetches the content of any version", async () => {
    const a = await device("device-A0000");
    await commit(a, "note.md", "one");
    await commit(a, "note.md", "two");
    await commit(a, "empty.md", "");
    const h = history();
    const texts = await Promise.all(
      (await h.versions("note.md")).map(async (v) => dec(await h.content(v))),
    );
    expect(texts).toEqual(["two", "one"]);
    const [empty] = await h.versions("empty.md");
    expect(await h.content(empty!)).toEqual(new Uint8Array(0));
  });

  test("follows a file through renames", async () => {
    const a = await device("device-A0000");
    await commit(a, "old.md", "v1");
    await a.vault.rename("old.md", "dir/new.md");
    await a.sync();
    await commit(a, "dir/new.md", "v2");

    const h = history();
    const versions = await h.versions("dir/new.md");
    expect(versions.map((v) => [v.seq, v.kind, v.path, v.renamedFrom])).toEqual(
      [
        [3, "put", "dir/new.md", undefined],
        [2, "rename", "dir/new.md", "old.md"],
        [1, "put", "old.md", undefined],
      ],
    );
    // The renamed version has the content it had before.
    expect(dec(await h.content(versions[1]!))).toBe("v1");
    expect(await h.versions("old.md")).toEqual([]);
    expect((await h.current("dir/new.md"))?.seq).toBe(3);
    expect(await h.current("old.md")).toBeNull();
  });

  test("lists deleted files with the version a restore brings back", async () => {
    const a = await device("device-A0000");
    await commit(a, "gone.md", "first");
    await commit(a, "gone.md", "last words");
    await commit(a, "back.md", "was deleted");
    await a.vault.delete("gone.md");
    await a.vault.delete("back.md");
    await a.sync();
    const deletedAt = clock.now();
    await clock.advance(60_000);
    await commit(a, "back.md", "recreated");

    const h = history();
    const deleted = await h.deletedFiles();
    expect(deleted).toEqual([
      {
        path: "gone.md",
        deletedSeq: 4,
        deletedTs: deletedAt,
        deletedBy: "device-A0000",
        last: expect.objectContaining({
          seq: 2,
          sha256: sha256Hex(enc("last words")),
        }),
      },
    ]);
    // A recreated path's history includes the file deleted there before.
    expect((await h.versions("back.md")).map((v) => v.seq)).toEqual([5, 3]);
    // So does a deleted one's.
    expect((await h.versions("gone.md")).map((v) => v.seq)).toEqual([2, 1]);
  });

  test("a rename onto an existing file replaces it", async () => {
    const a = await device("device-A0000");
    await commit(a, "a.md", "from a");
    await commit(a, "b.md", "from b");
    // Built by hand: the engine only renames onto a free path.
    const rename: Commit = {
      v: 1,
      id: bytesToBase64Url(randomBytes(16)),
      deviceId: "device-B0000",
      baseSeq: 2,
      ts: clock.now(),
      changes: [
        {
          op: "rename",
          from: "a.md",
          to: "b.md",
          prevSha256: sha256Hex(enc("from a")),
        },
      ],
    };
    server.appendRaw(
      vaultId,
      "device-B0000",
      encodeCommit(keys, vaultId, rename),
    );

    const h = history();
    expect(
      (await h.versions("b.md")).map((v) => [v.seq, v.kind, v.sha256]),
    ).toEqual([
      [3, "rename", sha256Hex(enc("from a"))],
      [2, "put", sha256Hex(enc("from b"))],
      [1, "put", sha256Hex(enc("from a"))],
    ]);
    expect(await h.current("a.md")).toBeNull();
    // b.md was replaced, not deleted: it is not offered for restore.
    expect(await h.deletedFiles()).toEqual([]);
  });

  test("fetches only the commits after the last refresh", async () => {
    const a = await device("device-A0000");
    await commit(a, "note.md", "one");
    const h = history();
    expect(await h.versions("note.md")).toHaveLength(1);
    await commit(a, "note.md", "two");
    const before = server.stats.listCommits;
    expect(await h.versions("note.md")).toHaveLength(2);
    expect(server.stats.listCommits - before).toBe(1);
  });

  test("replays again from scratch when the server's log got shorter", async () => {
    const a = await device("device-A0000");
    await commit(a, "note.md", "one");
    await commit(a, "note.md", "two");
    const h = history();
    expect(await h.versions("note.md")).toHaveLength(2);
    server.rollback(vaultId, 1);
    expect((await h.versions("note.md")).map((v) => v.seq)).toEqual([1]);
  });

  test("starts from the latest checkpoint when GC pruned the log", async () => {
    const a = await device("device-A0000");
    await commit(a, "kept.md", "old");
    await commit(a, "kept.md", "at checkpoint");
    const seq = server.head(vaultId);
    const r = a.engine.record("kept.md")!;
    const files: Checkpoint["files"] = {
      "kept.md": {
        chunks: r.syncedChunks,
        size: r.syncedSize,
        sha256: r.syncedSha256!,
        mtime: r.syncedMtime,
      },
    };
    server.putCheckpoint(
      vaultId,
      seq,
      encodeCheckpoint(keys, vaultId, { v: 1, seq, files }),
    );
    const checkpointAt = clock.now();
    await commit(a, "kept.md", "after");

    // A server that pruned the commits up to the checkpoint.
    const inner = server.client("device-H0000");
    const pruned: GcApiClient = {
      ...inner,
      listCommits: async (v, after, limit) => {
        if (after < seq) {
          throw new ApiError(410, "commits_pruned", "commits were pruned");
        }
        return inner.listCommits(v, after, limit);
      },
    };
    const h = history(pruned);
    const versions = await h.versions("kept.md");
    expect(versions.map((v) => [v.seq, v.kind, v.deviceId])).toEqual([
      [3, "put", "device-A0000"],
      [2, "checkpoint", null],
    ]);
    expect(versions[1]!.ts).toBe(checkpointAt);
    expect(dec(await h.content(versions[1]!))).toBe("at checkpoint");
    expect(h.startSeq).toBe(2);
  });

  test("starts from the oldest stored checkpoint, so every version GC kept shows", async () => {
    const a = await device("device-A0000");
    await commit(a, "note.md", "v1");
    await commit(a, "gone.md", "bye");
    await commit(a, "note.md", "v2");
    await a.vault.delete("gone.md");
    await a.sync();
    await clock.advance(60_000);
    await commit(a, "note.md", "v3");
    await commit(a, "note.md", "v4");
    const api = server.client("device-H0000");
    const checkpointAt = new Map<number, number>();
    for (const [base, seq] of [
      [0, 3],
      [3, 5],
    ] as const) {
      const checkpoint = await buildCheckpoint(
        { api, keys, vaultId },
        base,
        seq,
      );
      server.putCheckpoint(
        vaultId,
        seq,
        encodeCheckpoint(keys, vaultId, checkpoint),
      );
      checkpointAt.set(seq, clock.now());
      await clock.advance(60_000);
    }
    // GC prunes the commits before the first checkpoint and keeps both
    // checkpoints.
    await api.gc(vaultId, { chunks: [], pruneBefore: 3 }, server.adminSecret);
    expect(server.listCheckpoints(vaultId).map((c) => c.seq)).toEqual([3, 5]);

    const h = history();
    const versions = await h.versions("note.md");
    // Starting from checkpoint 5 would hide the commit 3 and 4 versions.
    expect(versions.map((v) => [v.seq, v.kind])).toEqual([
      [6, "put"],
      [5, "put"],
      [3, "checkpoint"],
    ]);
    expect(versions[2]!.ts).toBe(checkpointAt.get(3)!);
    expect(dec(await h.content(versions[2]!))).toBe("v2");
    expect(h.startSeq).toBe(3);
    // A file deleted between the two checkpoints is still offered back.
    const deleted = await h.deletedFiles();
    expect(deleted.map((d) => [d.path, d.deletedSeq, d.last.seq])).toEqual([
      ["gone.md", 4, 3],
    ]);
    expect(dec(await h.content(deleted[0]!.last))).toBe("bye");
  });

  test("lists the checkpoints again if GC deleted the oldest meanwhile", async () => {
    const a = await device("device-A0000");
    for (const text of ["v1", "v2", "v3", "v4"]) {
      await commit(a, "note.md", text);
    }
    const inner = server.client("device-H0000");
    for (const [base, seq] of [
      [0, 2],
      [2, 3],
    ] as const) {
      const checkpoint = await buildCheckpoint(
        { api: inner, keys, vaultId },
        base,
        seq,
      );
      server.putCheckpoint(
        vaultId,
        seq,
        encodeCheckpoint(keys, vaultId, checkpoint),
      );
    }
    await inner.gc(vaultId, { chunks: [], pruneBefore: 2 }, server.adminSecret);
    // A second GC runs between the listing and the download.
    let raced = false;
    const racing = {
      ...inner,
      listCheckpoints: async (v: string) => {
        const list = await inner.listCheckpoints(v);
        if (!raced) {
          raced = true;
          await inner.gc(v, { chunks: [], pruneBefore: 3 }, server.adminSecret);
        }
        return list;
      },
    };
    const h = history(racing);
    expect((await h.versions("note.md")).map((v) => [v.seq, v.kind])).toEqual([
      [4, "put"],
      [3, "checkpoint"],
    ]);
    expect(h.startSeq).toBe(3);
  });

  test("a 410 without a checkpoint is passed on", async () => {
    const pruned: GcApiClient = {
      ...server.client("device-H0000"),
      listCommits: async () => {
        throw new ApiError(410, "commits_pruned", "commits were pruned");
      },
    };
    await expect(history(pruned).versions("x.md")).rejects.toBeInstanceOf(
      ApiError,
    );
  });

  test("reports a version whose chunks GC deleted", async () => {
    const a = await device("device-A0000");
    await commit(a, "note.md", "one");
    const gc: GcApiClient = {
      ...server.client("device-H0000"),
      getChunk: async () => {
        throw new ApiError(404, "not_found", "no such chunk");
      },
    };
    const h = history(gc);
    const [v] = await h.versions("note.md");
    await expect(h.content(v!)).rejects.toBeInstanceOf(VersionUnavailableError);
  });
});

describe("restoring", () => {
  test("restoring writes a new version and leaves history as it was", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await commit(a, "note.md", "one");
    await commit(a, "note.md", "two");
    const before = server.commits(vaultId);

    const h = history();
    const oldest = (await h.versions("note.md")).at(-1)!;
    expect(await restoreVersion(restoreDeps(a, h), oldest)).toBe("note.md");
    await a.settle();

    expect(a.vault.text("note.md")).toBe("one");
    const after = server.commits(vaultId);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after).toHaveLength(before.length + 1);
    const restored = decodeCommit(keys, vaultId, after.at(-1)!);
    expect(restored.changes).toEqual([
      expect.objectContaining({
        op: "put",
        path: "note.md",
        sha256: sha256Hex(enc("one")),
        prevSha256: sha256Hex(enc("two")),
      }),
    ]);
    expect((await h.versions("note.md")).map((v) => v.seq)).toEqual([3, 2, 1]);
    expect(a.engine.pendingPaths).toEqual([]);

    await b.sync();
    expect(b.vault.text("note.md")).toBe("one");
  });

  test("restores a version to another path", async () => {
    const a = await device("device-A0000");
    await commit(a, "note.md", "one");
    await commit(a, "note.md", "two");
    const h = history();
    const oldest = (await h.versions("note.md")).at(-1)!;
    await restoreVersion(restoreDeps(a, h), oldest, "copies/note.md");
    await a.settle();
    expect(a.vault.snapshot()).toEqual({
      "note.md": "two",
      "copies/note.md": "one",
    });
    expect(a.engine.record("copies/note.md")?.syncedSeq).toBe(3);
  });

  test("restores a deleted file to its old path", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await commit(a, "dir/gone.md", "remember me");
    await b.sync();
    await b.vault.delete("dir/gone.md");
    await b.sync();
    await a.sync();
    expect(a.vault.snapshot()).toEqual({});

    const h = history();
    const [deleted] = await h.deletedFiles();
    expect(await restoreDeleted(restoreDeps(a, h), deleted!)).toBe(
      "dir/gone.md",
    );
    await a.settle();
    expect(a.vault.text("dir/gone.md")).toBe("remember me");
    expect(await h.deletedFiles()).toEqual([]);
    await b.sync();
    expect(b.vault.text("dir/gone.md")).toBe("remember me");
  });

  test("restores a deleted file next to one that took its path", async () => {
    const a = await device("device-A0000");
    await commit(a, "gone.md", "old");
    await a.vault.delete("gone.md");
    await a.sync();
    const h = history();
    const [deleted] = await h.deletedFiles();
    // A new, not yet synced file now sits at the old path.
    await a.write("gone.md", "new");
    await a.write("gone (restored).md", "taken too");
    const path = await restoreDeleted(restoreDeps(a, h), deleted!);
    await a.settle();
    expect(path).toBe("gone (restored 2).md");
    expect(a.vault.text(path)).toBe("old");
    expect(a.vault.text("gone.md")).toBe("new");
  });

  test("an unsynced local edit is pushed before the restore overwrites it", async () => {
    const a = await device("device-A0000");
    await commit(a, "note.md", "one");
    await commit(a, "note.md", "two");
    const h = history();
    const oldest = (await h.versions("note.md")).at(-1)!;
    // Written straight to the vault: no event, so the engine has not seen it.
    await a.vault.write("note.md", enc("unsaved edit"));
    await restoreVersion(restoreDeps(a, h), oldest);
    await a.settle();
    expect(a.vault.text("note.md")).toBe("one");
    const versions = await h.versions("note.md");
    expect(
      await Promise.all(versions.map(async (v) => dec(await h.content(v)))),
    ).toEqual(["one", "unsaved edit", "two", "one"]);
  });

  test("refuses to overwrite a local edit it could not push", async () => {
    const a = await device("device-A0000");
    await commit(a, "note.md", "one");
    await commit(a, "note.md", "two");
    const h = history();
    const oldest = (await h.versions("note.md")).at(-1)!;
    await a.write("note.md", "offline edit");
    await a.settle();
    // An offline session: the flush fails quietly, the edit stays queued.
    const offline = {
      notifyChange: (p: string) => a.engine.notifyChange(p),
      flush: async () => {},
      get pendingPaths() {
        return a.engine.pendingPaths;
      },
      syncedSha256: (p: string) => a.engine.syncedSha256(p),
    };
    await expect(
      restoreVersion({ history: h, vault: a.vault, sync: offline }, oldest),
    ).rejects.toBeInstanceOf(UnsyncedChangesError);
    expect(a.vault.text("note.md")).toBe("offline edit");
  });

  test("restored copy names", () => {
    expect(restoredCopyPath("a/b/note.md")).toBe("a/b/note (restored).md");
    expect(restoredCopyPath("note.md", 3)).toBe("note (restored 3).md");
    expect(restoredCopyPath("dir/.hidden")).toBe("dir/.hidden (restored)");
    expect(restoredCopyPath("Makefile")).toBe("Makefile (restored)");
  });
});
