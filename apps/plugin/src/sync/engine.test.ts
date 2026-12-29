import { beforeEach, describe, expect, test } from "bun:test";
import {
  CHUNK_SIZE,
  chunkId,
  DecryptionError,
  deriveVaultSubkeys,
  generateVaultKey,
  type VaultSubkeys,
} from "@privatesync/crypto";
import { type Checkpoint, commitChunks } from "@privatesync/protocol";
import type { ApiClient } from "./api.ts";
import {
  decodeCommit,
  encodeCheckpoint,
  encodeCommit,
  sha256Hex,
} from "./codec.ts";
import type { ConflictInput } from "./conflict.ts";
import { ProtocolError, RollbackError } from "./errors.ts";
import { HttpApiClient } from "./http-api.ts";
import { MemoryIndexStore } from "./index-store.ts";
import { cleanUp } from "./testing/cleanup.ts";
import { TestDevice, type TestDeviceOptions } from "./testing/device.ts";
import { FakeServer } from "./testing/fake-server.ts";
import { ManualClock } from "./testing/manual-clock.ts";
import { MemoryVault } from "./testing/memory-vault.ts";

const vaultId = "vault_0123456789";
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
    ...options,
  });
}

const enc = (text: string) => new TextEncoder().encode(text);

/** A text file with a line per number, for merges. */
const LINES = "one\ntwo\nthree\nfour\nfive\nsix\n";

function commitsOnServer() {
  return server.commits(vaultId).map((c) => decodeCommit(keys, vaultId, c));
}

describe("round trips", () => {
  test("create, modify and delete reach the other device", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");

    await a.write("notes/hello.md", "hello");
    await a.sync();
    await b.sync();
    expect(b.vault.snapshot()).toEqual({ "notes/hello.md": "hello" });

    await a.write("notes/hello.md", "hello, world");
    await a.sync();
    await b.sync();
    expect(b.vault.text("notes/hello.md")).toBe("hello, world");

    await a.vault.delete("notes/hello.md");
    await a.sync();
    await b.sync();
    expect(b.vault.snapshot()).toEqual({});
    expect(b.engine.record("notes/hello.md")).toBeUndefined();

    expect(commitsOnServer().map((c) => c.changes.map((ch) => ch.op))).toEqual([
      ["put"],
      ["put"],
      ["delete"],
    ]);
  });

  test("a put records the previous synced hash", async () => {
    const a = await device("device-A0000");
    await a.write("a.md", "one");
    await a.sync();
    await a.write("a.md", "two");
    await a.sync();
    const [first, second] = commitsOnServer();
    expect(first!.changes[0]).toMatchObject({ op: "put", prevSha256: null });
    expect(second!.changes[0]).toMatchObject({
      op: "put",
      prevSha256: sha256Hex(new TextEncoder().encode("one")),
    });
  });

  test("a rename travels as a rename, without downloading content", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("old.md", "content");
    await a.sync();
    await b.sync();

    await a.vault.rename("old.md", "folder/new.md");
    await a.sync();
    const downloads = server.stats.chunksSent;
    await b.sync();

    expect(b.vault.snapshot()).toEqual({ "folder/new.md": "content" });
    expect(server.stats.chunksSent).toBe(downloads);
    expect(commitsOnServer()[1]!.changes).toEqual([
      expect.objectContaining({
        op: "rename",
        from: "old.md",
        to: "folder/new.md",
      }),
    ]);
    expect(b.engine.pendingPaths).toEqual([]);
  });

  test("a rename chain becomes one rename, and an edit after it a put", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("a.md", "v1");
    await a.sync();
    await b.sync();

    await a.vault.rename("a.md", "b.md");
    await a.vault.rename("b.md", "c.md");
    await a.write("c.md", "v2");
    await a.sync();
    await b.sync();

    expect(commitsOnServer()[1]!.changes.map((c) => c.op)).toEqual([
      "rename",
      "put",
    ]);
    expect(b.vault.snapshot()).toEqual({ "c.md": "v2" });
  });

  test("swapping two files falls back to puts", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("x.md", "X");
    await a.write("y.md", "Y");
    await a.sync();
    await b.sync();

    await a.vault.rename("x.md", "tmp.md");
    await a.vault.rename("y.md", "x.md");
    await a.vault.rename("tmp.md", "y.md");
    await a.sync();
    await b.sync();
    expect(b.vault.snapshot()).toEqual({ "x.md": "Y", "y.md": "X" });
  });

  test("files larger than a chunk round-trip, and equal content is deduplicated", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    const big = new Uint8Array(CHUNK_SIZE * 2 + 1234);
    let x = 1;
    for (let i = 0; i < big.length; i++) {
      x = (x * 1103515245 + 12345) >>> 0;
      big[i] = x >>> 24;
    }
    await a.vault.write("big.bin", big);
    await a.sync();
    expect(server.chunkCount(vaultId)).toBe(3);

    await a.vault.write("copy.bin", big);
    await a.sync();
    expect(server.chunkCount(vaultId)).toBe(3);

    await b.sync();
    expect(await b.vault.read("big.bin")).toEqual(big);
    expect(await b.vault.read("copy.bin")).toEqual(big);
  });

  test("empty files round-trip", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("empty.md", "");
    await a.sync();
    await b.sync();
    expect(b.vault.snapshot()).toEqual({ "empty.md": "" });
  });

  test("the server sees only ciphertext", async () => {
    const a = await device("device-A0000");
    await a.write("secret-name.md", "secret content");
    await a.sync();
    const change = commitsOnServer()[0]!.changes[0]!;
    if (change.op !== "put") throw new Error("expected a put");
    const chunk = server.getChunk(vaultId, change.chunks[0]!);
    expect(new TextDecoder("latin1").decode(chunk)).not.toContain("secret");
    expect(server.commits(vaultId)[0]!.payload).not.toContain("secret");
  });
});

describe("echo suppression", () => {
  test("applying remote changes does not queue them to push back", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("a.md", "1");
    await a.write("b.md", "2");
    await a.sync();
    await a.vault.rename("b.md", "c.md");
    await a.vault.delete("a.md");
    await a.sync();

    await b.sync();
    expect(b.vault.snapshot()).toEqual({ "c.md": "2" });
    expect(b.engine.pendingPaths).toEqual([]);
    const head = server.head(vaultId);
    await b.engine.flush();
    expect(server.head(vaultId)).toBe(head);
  });

  test("a user edit right after an engine write is still pushed", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("a.md", "from a");
    await a.sync();
    await b.sync();
    await b.write("a.md", "edited on b");
    await b.sync();
    await a.sync();
    expect(a.vault.text("a.md")).toBe("edited on b");
  });
});

describe("convergence", () => {
  test("two devices editing different files converge", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("shared.md", "base");
    await a.sync();
    await b.sync();

    await a.write("a-only.md", "from a");
    await a.write("shared.md", "edited by a");
    await b.write("b-only.md", "from b");
    await b.vault.rename("shared.md", "renamed-on-b.md");
    await a.sync();
    await b.sync();
    await a.sync();

    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
    expect(a.engine.lastSeq).toBe(server.head(vaultId));
    expect(b.engine.lastSeq).toBe(server.head(vaultId));
    expect(a.engine.pendingPaths).toEqual([]);
    expect(b.engine.pendingPaths).toEqual([]);
  });

  test("a stale push gets a 409, pulls, rebases and retries", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("a.md", "from a");
    await a.sync();
    await b.write("b.md", "from b");
    // b has not pulled: its push is built on seq 0 and must be retried.
    await b.settle();
    await b.engine.flush();

    expect(server.stats.conflicts).toBe(1);
    expect(server.head(vaultId)).toBe(2);
    expect(b.vault.snapshot()).toEqual({ "a.md": "from a", "b.md": "from b" });
    expect(commitsOnServer()[1]).toMatchObject({
      baseSeq: 1,
      deviceId: "device-B0000",
    });
    await a.sync();
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });

  test("a push that loses a race to another device is retried", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("a.md", "a");
    await a.settle();
    let raced = false;
    server.beforePush = async (_v, deviceId) => {
      if (deviceId !== "device-A0000" || raced) return;
      raced = true;
      // b commits between a's planning and a's push.
      await b.write("b.md", "b");
      await b.sync();
    };
    await a.engine.flush();
    server.beforePush = undefined;
    expect(server.stats.conflicts).toBe(1);
    await b.sync();
    expect(a.vault.snapshot()).toEqual({ "a.md": "a", "b.md": "b" });
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
  });

  test("gives up after maxPushAttempts conflicts and keeps the changes queued", async () => {
    const a = await device("device-A0000", { maxPushAttempts: 2 });
    const other = await device("device-Z0000");
    await a.write("a.md", "a");
    await a.settle();
    let n = 0;
    server.beforePush = async (_v, deviceId) => {
      if (deviceId !== "device-A0000") return;
      await other.write(`z${n++}.md`, "z");
      await other.sync();
    };
    await expect(a.engine.flush()).rejects.toThrow("still conflicting");
    server.beforePush = undefined;
    expect(a.engine.pendingPaths).toContain("a.md");
    await a.sync();
    expect(server.commits(vaultId).at(-1)!.deviceId).toBe("device-A0000");
  });
});

describe("conflicts", () => {
  test("both sides edit a file: keep local, write the remote as a conflict copy", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("note.md", "base");
    await a.sync();
    await b.sync();

    await a.write("note.md", "a's edit");
    await a.sync();
    await b.write("note.md", "b's edit");
    await b.sync();

    const [event] = b.conflicts();
    expect(event).toMatchObject({
      kind: "both-modified",
      path: "note.md",
      deviceId: "device-A0000",
    });
    const copyPath = (event as { copyPath: string }).copyPath;
    expect(copyPath).toMatch(
      /^note \(conflict device-A0000 \d{4}-\d\d-\d\d \d\d\.\d\d\)\.md$/,
    );
    expect(b.vault.snapshot()).toEqual({
      "note.md": "b's edit",
      [copyPath]: "a's edit",
    });

    await a.sync();
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
    expect(b.engine.pendingPaths).toEqual([]);
  });

  test("a local edit beats a remote delete", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("note.md", "base");
    await a.sync();
    await b.sync();

    await a.vault.delete("note.md");
    await a.sync();
    await b.write("note.md", "b kept editing");
    await b.sync();
    expect(b.conflicts()).toEqual([
      expect.objectContaining({ kind: "delete-vs-modify", kept: "local" }),
    ]);
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "note.md": "b kept editing" });
  });

  test("a remote edit beats a local delete", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("note.md", "base");
    await a.sync();
    await b.sync();

    await a.write("note.md", "a edited");
    await a.sync();
    await b.vault.delete("note.md");
    await b.sync();
    expect(b.vault.snapshot()).toEqual({ "note.md": "a edited" });
    expect(b.conflicts()).toEqual([
      expect.objectContaining({ kind: "delete-vs-modify", kept: "remote" }),
    ]);
    expect(server.commits(vaultId)).toHaveLength(2);
  });

  test("a remote rename of a locally edited file takes the edit along", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("old.md", "base");
    await a.sync();
    await b.sync();

    await a.vault.rename("old.md", "new.md");
    await a.sync();
    await b.write("old.md", "edited");
    await b.sync();
    await a.sync();
    expect(b.vault.snapshot()).toEqual({ "new.md": "edited" });
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
    expect(b.conflicts()).toEqual([]);
    expect(commitsOnServer()[2]!.changes).toEqual([
      expect.objectContaining({ op: "put", path: "new.md" }),
    ]);
  });

  test("a resolver can merge instead of copying", async () => {
    const seen: ConflictInput[] = [];
    const resolver = {
      async resolve(input: ConflictInput) {
        seen.push(input);
        const dec = (x: Uint8Array) => new TextDecoder().decode(x);
        const merged = `${dec(await input.remote.load())}+${dec(input.local)}`;
        return {
          kind: "merged" as const,
          data: new TextEncoder().encode(merged),
        };
      },
    };
    const a = await device("device-A0000");
    const b = await device("device-B0000", { conflictResolver: resolver });
    await a.write("n.md", "base");
    await a.sync();
    await b.sync();
    await a.write("n.md", "A");
    await a.sync();
    await b.write("n.md", "B");
    await b.sync();

    expect(seen).toHaveLength(1);
    expect(new TextDecoder().decode(await seen[0]!.base!.load())).toBe("base");
    expect(b.vault.snapshot()).toEqual({ "n.md": "A+B" });
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "n.md": "A+B" });
  });

  test("edits to different lines of a text file merge cleanly", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("note.md", LINES);
    await a.sync();
    await b.sync();

    await a.write("note.md", LINES.replace("one", "ONE"));
    await a.sync();
    await b.write("note.md", LINES.replace("five", "FIVE"));
    await b.sync();

    const merged = LINES.replace("one", "ONE").replace("five", "FIVE");
    expect(b.vault.snapshot()).toEqual({ "note.md": merged });
    expect(b.conflicts()).toEqual([
      {
        type: "conflict",
        kind: "merged",
        path: "note.md",
        deviceId: "device-A0000",
      },
    ]);
    // The merge goes up as a normal edit on top of A's version.
    expect(commitsOnServer()[2]!.changes).toEqual([
      expect.objectContaining({
        op: "put",
        path: "note.md",
        prevSha256: sha256Hex(enc(LINES.replace("one", "ONE"))),
        sha256: sha256Hex(enc(merged)),
      }),
    ]);
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "note.md": merged });
    expect(a.conflicts()).toEqual([]);
    expect(b.engine.pendingPaths).toEqual([]);
  });

  test("a push that loses a race merges during the rebase", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("list.txt", LINES);
    await a.sync();
    await b.sync();

    await a.write("list.txt", LINES.replace("two", "TWO"));
    await a.sync();
    await b.write("list.txt", LINES.replace("six", "SIX"));
    await b.settle();
    await b.engine.flush(); // pushes first, gets a 409, pulls, merges, retries

    const merged = LINES.replace("two", "TWO").replace("six", "SIX");
    expect(b.vault.text("list.txt")).toBe(merged);
    expect(b.conflicts()).toEqual([
      expect.objectContaining({ kind: "merged", path: "list.txt" }),
    ]);
    expect(server.head(vaultId)).toBe(3);
    await a.sync();
    expect(a.vault.text("list.txt")).toBe(merged);
  });

  test("a binary file gets a conflict copy even when a merge would work", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("data.bin", LINES);
    await a.sync();
    await b.sync();

    await a.write("data.bin", LINES.replace("one", "ONE"));
    await a.sync();
    await b.write("data.bin", LINES.replace("five", "FIVE"));
    await b.sync();

    const [event] = b.conflicts();
    expect(event).toMatchObject({ kind: "both-modified", path: "data.bin" });
    const copyPath = (event as { copyPath: string }).copyPath;
    expect(copyPath).toMatch(
      /^data \(conflict device-A0000 \d{4}-\d\d-\d\d \d\d\.\d\d\)\.bin$/,
    );
    expect(b.vault.snapshot()).toEqual({
      "data.bin": LINES.replace("five", "FIVE"),
      [copyPath]: LINES.replace("one", "ONE"),
    });
    await a.sync();
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });

  test("a canvas merges like any text file", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    const node = (id: string, x: number) =>
      `\t\t{"id":"${id}","type":"text","text":"${id}","x":${x},"y":0}`;
    const canvas = (...nodes: string[]) =>
      `{\n\t"nodes":[\n${nodes.join(",\n")}\n\t],\n\t"edges":[]\n}\n`;
    await a.write(
      "board.canvas",
      canvas(node("n1", 0), node("n2", 0), node("n3", 0)),
    );
    await a.sync();
    await b.sync();

    await a.write(
      "board.canvas",
      canvas(node("n1", 50), node("n2", 0), node("n3", 0)),
    );
    await a.sync();
    await b.write(
      "board.canvas",
      canvas(node("n1", 0), node("n2", 0), node("n3", 90)),
    );
    await b.sync();
    expect(b.vault.text("board.canvas")).toBe(
      canvas(node("n1", 50), node("n2", 0), node("n3", 90)),
    );
    expect(b.conflicts()).toEqual([
      expect.objectContaining({ kind: "merged", path: "board.canvas" }),
    ]);
  });

  test("a file new on both sides gets a conflict copy", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("new.md", "from A\n");
    await a.sync();
    await b.write("new.md", "from B\n");
    await b.sync();
    expect(b.conflicts()).toEqual([
      expect.objectContaining({ kind: "both-modified", path: "new.md" }),
    ]);
    expect(Object.values(b.vault.snapshot()).sort()).toEqual([
      "from A\n",
      "from B\n",
    ]);
  });

  test("a remote rename and edit merge with a local edit at the new path", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("old.md", LINES);
    await a.sync();
    await b.sync();

    await a.vault.rename("old.md", "dir/new.md");
    await a.write("dir/new.md", LINES.replace("one", "ONE"));
    await a.sync();
    await b.write("old.md", LINES.replace("six", "SIX"));
    await b.sync();
    await a.sync();

    const merged = LINES.replace("one", "ONE").replace("six", "SIX");
    expect(b.vault.snapshot()).toEqual({ "dir/new.md": merged });
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
    expect(b.conflicts()).toEqual([
      expect.objectContaining({ kind: "merged", path: "dir/new.md" }),
    ]);
  });

  test("a remote edit follows a local rename not yet pushed", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("old.md", "base");
    await a.sync();
    await b.sync();

    await a.write("old.md", "a's edit");
    await a.sync();
    await b.vault.rename("old.md", "new.md");
    await b.sync();
    await a.sync();

    expect(b.vault.snapshot()).toEqual({ "new.md": "a's edit" });
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
    expect(b.conflicts()).toEqual([]);
    // B's commit is still a rename, of A's version.
    expect(commitsOnServer()[2]!.changes).toEqual([
      expect.objectContaining({
        op: "rename",
        from: "old.md",
        to: "new.md",
        prevSha256: sha256Hex(enc("a's edit")),
      }),
    ]);
  });

  test("a local rename and edit merge with a remote edit", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("old.md", LINES);
    await a.sync();
    await b.sync();

    await a.write("old.md", LINES.replace("one", "ONE"));
    await a.sync();
    await b.vault.rename("old.md", "new.md");
    await b.write("new.md", LINES.replace("six", "SIX"));
    await b.sync();
    await a.sync();

    const merged = LINES.replace("one", "ONE").replace("six", "SIX");
    expect(b.vault.snapshot()).toEqual({ "new.md": merged });
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
    expect(b.conflicts()).toEqual([
      expect.objectContaining({ kind: "merged", path: "new.md" }),
    ]);
    expect(commitsOnServer()[2]!.changes.map((c) => c.op)).toEqual([
      "rename",
      "put",
    ]);
  });

  test("a local rename and edit that clash with a remote edit keep both", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("old.md", "base");
    await a.sync();
    await b.sync();

    await a.write("old.md", "a's edit");
    await a.sync();
    await b.vault.rename("old.md", "new.md");
    await b.write("new.md", "b's edit");
    await b.sync();
    await a.sync();

    const [event] = b.conflicts();
    expect(event).toMatchObject({ kind: "both-modified", path: "new.md" });
    const copyPath = (event as { copyPath: string }).copyPath;
    expect(copyPath).toStartWith("new (conflict device-A0000 ");
    expect(b.vault.snapshot()).toEqual({
      "new.md": "b's edit",
      [copyPath]: "a's edit",
    });
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });

  test("a remote rename of a locally deleted file restores it at the new path", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("old.md", "base");
    await a.sync();
    await b.sync();

    await a.vault.rename("old.md", "new.md");
    await a.write("new.md", "renamed and edited");
    await a.sync();
    await b.vault.delete("old.md");
    await b.sync();
    await a.sync();
    expect(b.vault.snapshot()).toEqual({ "new.md": "renamed and edited" });
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });
});

describe("fresh devices", () => {
  test("replays the whole log when there is no checkpoint", async () => {
    const a = await device("device-A0000");
    for (let i = 0; i < 5; i++) {
      await a.write(`n${i}.md`, `note ${i}`);
      await a.sync();
    }
    await a.vault.delete("n0.md");
    await a.vault.rename("n1.md", "renamed.md");
    await a.sync();

    server.pageSize = 2; // force several pages
    const c = await device("device-C0000");
    await c.sync({ scan: true });
    expect(c.vault.snapshot()).toEqual(a.vault.snapshot());
    expect(c.engine.lastSeq).toBe(server.head(vaultId));
  });

  test("starts from the latest checkpoint and replays what follows", async () => {
    const a = await device("device-A0000");
    await a.write("keep.md", "kept");
    await a.write("same.md", "same everywhere");
    await a.write("differs.md", "server version");
    await a.sync();
    // Publish a checkpoint at the current head, built from a's index.
    const seq = server.head(vaultId);
    const files: Checkpoint["files"] = {};
    for (const path of ["keep.md", "same.md", "differs.md"]) {
      const r = a.engine.record(path)!;
      files[path] = {
        chunks: r.syncedChunks,
        size: r.syncedSize,
        sha256: r.syncedSha256!,
        mtime: r.syncedMtime,
      };
    }
    server.putCheckpoint(
      vaultId,
      seq,
      encodeCheckpoint(keys, vaultId, { v: 1, seq, files }),
    );
    await a.write("after.md", "after the checkpoint");
    await a.sync();

    // The new device already has two of the files locally.
    const vault = new MemoryVault(clock);
    await vault.writeText("same.md", "same everywhere");
    await vault.writeText("differs.md", "local version");
    const c = await device("device-C0000", { vault });
    const listed = server.stats.listCommits;
    await c.sync({ scan: true });

    // Only the commit after the checkpoint was listed and applied.
    expect(server.stats.listCommits - listed).toBe(1);
    const copy = (c.conflicts()[0] as { copyPath: string }).copyPath;
    expect(c.vault.snapshot()).toEqual({
      "after.md": "after the checkpoint",
      "differs.md": "local version",
      [copy]: "server version",
      "keep.md": "kept",
      "same.md": "same everywhere",
    });
    await a.sync();
    expect(a.vault.snapshot()).toEqual(c.vault.snapshot());
  });

  test("a scan on start pushes files made while the engine was not running", async () => {
    const vault = new MemoryVault(clock);
    await vault.writeText("offline.md", "written offline");
    const index = new MemoryIndexStore();
    const a = await device("device-A0000", { vault, index });
    await a.sync({ scan: true });
    a.engine.close();

    // Edit and delete while closed, then reopen on the same index.
    const quiet = new MemoryVault(clock);
    for (const [p, t] of Object.entries(vault.snapshot()))
      await quiet.writeText(p, t);
    await quiet.writeText("offline.md", "edited offline");
    await quiet.writeText("new.md", "new");
    const a2 = await device("device-A0000", { vault: quiet, index });
    await a2.sync({ scan: true });

    const b = await device("device-B0000");
    await b.sync();
    expect(b.vault.snapshot()).toEqual({
      "new.md": "new",
      "offline.md": "edited offline",
    });
  });
});

describe("rollback detection", () => {
  test("a head below one seen before stops syncing", async () => {
    const a = await device("device-A0000");
    await a.write("a.md", "1");
    await a.sync();
    await a.write("a.md", "2");
    await a.sync();
    server.rollback(vaultId, 1);

    await expect(a.engine.pull()).rejects.toBeInstanceOf(RollbackError);
    expect(a.events).toContainEqual({
      type: "rollback",
      head: 1,
      highestSeq: 2,
    });
    await expect(a.engine.sync()).rejects.toBeInstanceOf(RollbackError);
  });

  test("is remembered across restarts through the index", async () => {
    const index = new MemoryIndexStore();
    const a = await device("device-A0000", { index });
    await a.write("a.md", "1");
    await a.sync();
    await a.write("a.md", "2");
    await a.sync();
    a.engine.close();
    server.rollback(vaultId, 0);
    const again = await device("device-A0000", { index, vault: a.vault });
    await expect(again.engine.pull()).rejects.toBeInstanceOf(RollbackError);
  });

  test("a commit moved to another seq fails to decrypt", async () => {
    const a = await device("device-A0000");
    await a.write("a.md", "1");
    await a.sync();
    const first = server.commits(vaultId)[0]!;
    // Re-append the first commit's payload as commit 2.
    server.appendRaw(vaultId, "device-A0000", first.payload);
    const b = await device("device-B0000");
    await expect(b.engine.pull()).rejects.toBeInstanceOf(DecryptionError);
  });
});

describe("debounced queue", () => {
  test("pushes 2 s after the last edit", async () => {
    const a = await device("device-A0000");
    await a.write("a.md", "1");
    await a.settle();
    await clock.advance(1500);
    await a.write("a.md", "12");
    await a.settle();
    await clock.advance(1900);
    await a.settle();
    expect(server.head(vaultId)).toBe(0);
    await clock.advance(200);
    await a.settle();
    expect(server.head(vaultId)).toBe(1);
    expect(a.engine.pendingPaths).toEqual([]);
  });

  test("pushes at the latest 30 s after the first change", async () => {
    const a = await device("device-A0000");
    for (let t = 0; t < 29_000; t += 1000) {
      await a.write("busy.md", `edit ${t}`);
      await a.settle();
      await clock.advance(1000);
      await a.settle();
    }
    expect(server.head(vaultId)).toBe(0);
    await clock.advance(1000);
    await a.settle();
    expect(server.head(vaultId)).toBe(1);
  });

  test("changes from the quiet window go in one commit", async () => {
    const a = await device("device-A0000", { debounce: { quietMs: 500 } });
    await a.write("x.md", "x");
    await a.write("y.md", "y");
    await a.vault.rename("x.md", "z.md");
    await a.settle();
    await clock.advance(500);
    await a.settle();
    expect(commitsOnServer()).toHaveLength(1);
    expect(
      commitsOnServer()[0]!
        .changes.map((c) => c.op)
        .sort(),
    ).toEqual(["put", "put"]);
  });

  test("a failed push is retried after the retry delay", async () => {
    const api = server.client("device-A0000");
    let fail = true;
    const flaky: ApiClient = {
      ...api,
      pushCommit: async (v, req) => {
        if (fail) throw new Error("offline");
        return api.pushCommit(v, req);
      },
    };
    const a = await device("device-A0000", {
      api: flaky,
      retryDelayMs: 10_000,
    });
    await a.write("a.md", "1");
    await a.settle();
    await clock.advance(2000);
    await a.settle();
    expect(a.events).toContainEqual(expect.objectContaining({ type: "error" }));
    expect(a.engine.pendingPaths).toEqual(["a.md"]);
    fail = false;
    await clock.advance(5000);
    await a.settle();
    expect(server.head(vaultId)).toBe(0);
    await clock.advance(5000);
    await a.settle();
    expect(server.head(vaultId)).toBe(1);
  });

  test("the queue survives a restart", async () => {
    const index = new MemoryIndexStore();
    const a = await device("device-A0000", { index });
    await a.write("a.md", "1");
    await a.vault.rename("a.md", "b.md");
    await a.settle();
    a.engine.close();
    expect((await index.load()).pending.paths.sort()).toEqual(["a.md", "b.md"]);

    const again = await device("device-A0000", { index, vault: a.vault });
    expect(again.engine.pendingPaths.sort()).toEqual(["a.md", "b.md"]);
    await again.engine.flush();
    expect(commitsOnServer()[0]!.changes).toEqual([
      expect.objectContaining({ op: "put", path: "b.md" }),
    ]);
  });
});

describe("push pipeline", () => {
  test("uploads at most 3 chunks at once and only the missing ones", async () => {
    const api = server.client("device-A0000");
    let inFlight = 0;
    let peak = 0;
    const counting: ApiClient = {
      ...api,
      putChunk: async (v, id, body) => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight--;
        return api.putChunk(v, id, body);
      },
    };
    const a = await device("device-A0000", { api: counting });
    for (let i = 0; i < 10; i++) await a.write(`f${i}.md`, `file ${i}`);
    await a.write("dup.md", "file 3");
    await a.sync();
    expect(peak).toBe(3);
    expect(server.stats.putChunk).toBe(10);
    expect(commitsOnServer()).toHaveLength(1);
  });

  test("splits big batches into several commits", async () => {
    const a = await device("device-A0000", { maxChangesPerCommit: 4 });
    for (let i = 0; i < 10; i++) await a.write(`f${i}.md`, `file ${i}`);
    await a.sync();
    expect(commitsOnServer().map((c) => c.changes.length)).toEqual([4, 4, 2]);
  });

  test("excluded paths are neither pushed nor applied", async () => {
    const isExcluded = (p: string) =>
      p.startsWith(".obsidian/plugins/privatesync/");
    const a = await device("device-A0000", { isExcluded });
    await a.write(".obsidian/plugins/privatesync/data.json", '{"token":1}');
    await a.write("note.md", "n");
    await a.sync();
    expect(
      commitsOnServer()[0]!.changes.map((c) => c.op === "put" && c.path),
    ).toEqual(["note.md"]);

    // Even if another device pushes such a path, it is not applied.
    const rogue = await device("device-R0000");
    await rogue.write(".obsidian/plugins/privatesync/data.json", "evil");
    await rogue.sync();
    await a.sync();
    expect(a.vault.text(".obsidian/plugins/privatesync/data.json")).toBe(
      '{"token":1}',
    );
  });

  test("a commit from another device with the same content is adopted, not rewritten", async () => {
    const a = await device("device-A0000");
    const b = await device("device-B0000");
    await a.write("same.md", "identical");
    await b.write("same.md", "identical");
    await a.sync();
    await b.sync();
    expect(b.conflicts()).toEqual([]);
    expect(server.head(vaultId)).toBe(1);
    expect(b.engine.record("same.md")?.syncedSeq).toBe(1);
  });
});

describe("chunk lists and GC", () => {
  test("each commit lists exactly the chunks it references", async () => {
    const a = await device("device-A0000");
    await a.write("a.md", "same");
    await a.write("b.md", "same");
    await a.write("c.md", "other");
    await a.sync();
    await a.vault.rename("c.md", "d.md");
    await a.vault.delete("a.md");
    await a.sync();
    const stored = server.commits(vaultId);
    expect(stored).toHaveLength(2);
    for (const c of stored) {
      expect(c.chunks).toEqual(commitChunks(decodeCommit(keys, vaultId, c)));
    }
    expect(stored[0]!.chunks).toHaveLength(2);
    expect(stored[1]!.chunks).toEqual([]);
  });

  test("a chunk GC deletes between the missing check and the commit is uploaded again", async () => {
    const a = await device("device-A0000");
    await a.write("old.md", "shared bytes");
    await a.sync();
    await a.vault.delete("old.md");
    await a.sync();
    const shared = chunkId(keys.id, enc("shared bytes"));

    // b reuses the chunk: the server still has it, so b skips the upload.
    // GC, which read the whole log, deletes it before b's commit arrives.
    const b = await device("device-B0000");
    await b.write("new.md", "shared bytes");
    await b.settle();
    let ran = false;
    server.beforePush = async (v, deviceId) => {
      if (ran || deviceId !== "device-B0000") return;
      ran = true;
      const result = await cleanUp(server, v, keys);
      expect(result).toMatchObject({ deletedChunks: 1 });
    };
    await b.sync();
    server.beforePush = undefined;

    expect(server.stats.missingChunkPushes).toBe(1);
    expect(server.hasChunk(vaultId, shared)).toBe(true);
    expect(b.events.filter((e) => e.type === "error")).toEqual([]);
    expect(server.commits(vaultId).at(-1)!.chunks).toEqual([shared]);
    const c = await device("device-C0000");
    await c.sync();
    expect(c.vault.snapshot()).toEqual({ "new.md": "shared bytes" });
  });

  test("gives up after maxPushAttempts if chunks keep going missing", async () => {
    const a = await device("device-A0000", { maxPushAttempts: 2 });
    await a.write("a.md", "a");
    await a.settle();
    server.beforePush = (v) => {
      for (const id of server.chunkIds(v)) server.loseChunk(v, id);
    };
    await expect(a.engine.flush()).rejects.toThrow("still missing chunks");
    server.beforePush = undefined;
    expect(server.stats.missingChunkPushes).toBe(2);
    expect(a.engine.pendingPaths).toEqual(["a.md"]);
    await a.sync();
    expect(server.head(vaultId)).toBe(1);
  });

  test("a pulled commit whose chunk list differs from its changes is rejected", async () => {
    const a = await device("device-A0000");
    await a.write("a.md", "a");
    await a.sync();
    const stored = server.commits(vaultId)[0]!;
    const listed = stored.chunks;

    stored.chunks = [];
    const b = await device("device-B0000");
    await expect(b.engine.sync()).rejects.toThrow(ProtocolError);
    await expect(b.engine.sync()).rejects.toThrow("lists chunks other");
    expect(b.vault.snapshot()).toEqual({});

    // A commit pushed without a list (an older client) is fine.
    delete stored.chunks;
    await b.engine.sync();
    expect(b.vault.snapshot()).toEqual({ "a.md": "a" });
    expect(listed).toHaveLength(1);
  });
});

describe("over HTTP", () => {
  test("two devices converge through HttpApiClient", async () => {
    const http = (deviceId: string) =>
      new HttpApiClient({
        baseUrl: "https://sync.example/",
        deviceToken: deviceId,
        transport: server.transport(),
      });
    const a = await device("device-A0000", { api: http("device-A0000") });
    const b = await device("device-B0000", { api: http("device-B0000") });
    await a.write("a.md", "from a");
    await a.sync();
    await b.write("b.md", "from b");
    await b.sync(); // 409-free: b pulls first
    await a.write("a.md", "edited");
    await a.vault.rename("a.md", "moved.md");
    await a.sync();
    await b.sync();
    expect(b.vault.snapshot()).toEqual({
      "b.md": "from b",
      "moved.md": "edited",
    });
    expect(a.vault.snapshot()).toEqual({
      "b.md": "from b",
      "moved.md": "edited",
    });
  });
});

test("commit payloads are bound to their seq", () => {
  const commit = {
    v: 1 as const,
    id: "commit-00000001",
    deviceId: "device-A0000",
    baseSeq: 0,
    ts: 1,
    changes: [
      { op: "delete" as const, path: "x.md", prevSha256: "a".repeat(64) },
    ],
  };
  const payload = encodeCommit(keys, vaultId, commit);
  const stored = { seq: 1, deviceId: "device-A0000", createdAt: 1, payload };
  expect(decodeCommit(keys, vaultId, stored)).toEqual(commit);
  expect(() => decodeCommit(keys, vaultId, { ...stored, seq: 2 })).toThrow(
    DecryptionError,
  );
  expect(() => decodeCommit(keys, "vault_other0000", stored)).toThrow(
    DecryptionError,
  );
});
