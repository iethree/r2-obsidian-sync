// Local edits made while the engine is between deciding to change a file and
// changing it (card #24). The engine reads the local file, waits for remote
// content, then writes; a save in that wait must not be lost.

import { beforeEach, describe, expect, test } from "bun:test";
import {
  deriveVaultSubkeys,
  generateVaultKey,
  type VaultSubkeys,
} from "@privatesync/crypto";
import type { ApiClient } from "./api.ts";
import { decodeCommit, sha256Hex } from "./codec.ts";
import { conflictCopyPath, keepBothResolver } from "./conflict.ts";
import { planGc, runGc } from "./gc.ts";
import { restoreVersion, VersionHistory } from "./history.ts";
import { TestDevice, type TestDeviceOptions } from "./testing/device.ts";
import { FakeServer } from "./testing/fake-server.ts";
import { ManualClock } from "./testing/manual-clock.ts";
import type { GuardedOp, MemoryVault } from "./testing/memory-vault.ts";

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

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/**
 * The fake server's API for one device, with chunk downloads that can be
 * held: after `hold()`, the next `getChunk` signals `started` and waits for
 * `release()`.
 */
function gatedApi(deviceId: string) {
  const inner = server.client(deviceId);
  let gate: Deferred | null = null;
  let started = deferred();
  const api: ApiClient = {
    ...inner,
    getChunk: async (v, id) => {
      const g = gate;
      if (g) {
        gate = null;
        started.resolve();
        await g.promise;
      }
      return inner.getChunk(v, id);
    },
  };
  return {
    api,
    /** Holds the next chunk download. Resolves once it has started. */
    hold(): { started: Promise<void>; release: () => void } {
      const g = deferred();
      gate = g;
      started = deferred();
      return { started: started.promise, release: g.resolve };
    },
  };
}

/** Every put on the server, as SHA-256s. */
function pushedHashes(): Set<string> {
  const out = new Set<string>();
  for (const stored of server.commits(vaultId)) {
    for (const change of decodeCommit(keys, vaultId, stored).changes) {
      if (change.op === "put") out.add(change.sha256);
    }
  }
  return out;
}

/** The three steps of the card: A edits, B saves during the pull, both sync. */
async function raceDownload(options: {
  a: string;
  b: string;
  resolver?: TestDeviceOptions["conflictResolver"];
}) {
  const a = await device("device-A0000");
  const gated = gatedApi("device-B0000");
  const b = await device("device-B0000", {
    api: gated.api,
    ...(options.resolver ? { conflictResolver: options.resolver } : {}),
  });
  await a.write("note.md", LINES);
  await a.sync();
  await b.sync();

  await a.write("note.md", options.a);
  await a.sync();

  const held = gated.hold();
  const pulling = b.engine.pull();
  await held.started;
  await b.write("note.md", options.b);
  held.release();
  await pulling;
  await b.settle();

  await b.sync({ scan: true });
  await a.sync();
  await b.sync({ scan: true });
  return { a, b };
}

const LINES = "one\ntwo\nthree\nfour\nfive\nsix\n";

/**
 * Saves `text` to `path` the first time the engine is about to `op` it,
 * after the engine decided what to do and just before the vault checks the
 * file. `fired()` says whether the save happened.
 */
function saveAt(
  vault: MemoryVault,
  op: GuardedOp,
  target: string,
  path: string,
  text: string,
): { fired: () => boolean } {
  let fired = false;
  vault.beforeGuarded = async (o, p) => {
    if (fired || o !== op || p !== target) return;
    fired = true;
    await vault.writeText(path, text);
  };
  return { fired: () => fired };
}

/** A and B with `note.md` synced as `LINES`. */
async function twoDevices(options: Partial<TestDeviceOptions> = {}) {
  const a = await device("device-A0000", options);
  const b = await device("device-B0000", options);
  await a.write("note.md", LINES);
  await a.sync();
  await b.sync();
  return { a, b };
}

describe("a local save during a download", () => {
  test("the save is kept, as a conflict copy of the remote version", async () => {
    const fromA = LINES.replace("three", "three (A)");
    const fromB = LINES.replace("three", "three (B)");
    const { a, b } = await raceDownload({ a: fromA, b: fromB });

    expect(b.vault.text("note.md")).toBe(fromB);
    const copies = b.conflicts();
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ kind: "both-modified", path: "note.md" });
    const copyPath = (copies[0] as { copyPath: string }).copyPath;
    expect(b.vault.text(copyPath)).toBe(fromA);
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
    expect(pushedHashes().has(sha256Hex(enc(fromB)))).toBe(true);
    expect(b.engine.pendingPaths).toEqual([]);
  });

  test("the save is merged with the remote edit", async () => {
    const fromA = LINES.replace("one", "one (A)");
    const fromB = LINES.replace("six", "six (B)");
    const merged = LINES.replace("one", "one (A)").replace("six", "six (B)");
    const { a, b } = await raceDownload({ a: fromA, b: fromB });

    expect(b.vault.snapshot()).toEqual({ "note.md": merged });
    expect(a.vault.snapshot()).toEqual({ "note.md": merged });
    expect(b.conflicts()).toEqual([
      expect.objectContaining({ kind: "merged", path: "note.md" }),
    ]);
    expect(pushedHashes().has(sha256Hex(enc(merged)))).toBe(true);
  });

  test("with the keep-both resolver, both versions survive", async () => {
    const fromA = LINES.replace("one", "one (A)");
    const fromB = LINES.replace("six", "six (B)");
    const { a, b } = await raceDownload({
      a: fromA,
      b: fromB,
      resolver: keepBothResolver,
    });
    expect(b.vault.text("note.md")).toBe(fromB);
    expect(Object.values(b.vault.snapshot()).sort()).toEqual(
      [fromA, fromB].sort(),
    );
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });
});

describe("a local save just before the engine acts", () => {
  test("a remote put that would replace an unchanged file", async () => {
    const { a, b } = await twoDevices();
    const fromA = LINES.replace("three", "three (A)");
    const fromB = LINES.replace("three", "three (B)");
    await a.write("note.md", fromA);
    await a.sync();

    const save = saveAt(b.vault, "write", "note.md", "note.md", fromB);
    await b.sync();
    expect(save.fired()).toBe(true);
    expect(b.vault.text("note.md")).toBe(fromB);
    expect(b.conflicts()).toEqual([
      expect.objectContaining({ kind: "both-modified", path: "note.md" }),
    ]);
    await a.sync();
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
    expect(pushedHashes().has(sha256Hex(enc(fromB)))).toBe(true);
  });

  test("a merge: the save is merged in too", async () => {
    const { a, b } = await twoDevices();
    await a.write("note.md", LINES.replace("one", "one (A)"));
    await a.sync();
    await b.write("note.md", LINES.replace("six", "six (B)"));
    await b.settle();

    // While the merge of the two edits is written, B saves a third one.
    const save = saveAt(
      b.vault,
      "write",
      "note.md",
      "note.md",
      LINES.replace("six", "six (B)").replace("three", "three (B again)"),
    );
    await b.sync();
    expect(save.fired()).toBe(true);
    const all = LINES.replace("one", "one (A)")
      .replace("three", "three (B again)")
      .replace("six", "six (B)");
    expect(b.vault.snapshot()).toEqual({ "note.md": all });
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "note.md": all });
  });

  test("a merge the file keeps changing under falls back to a conflict copy", async () => {
    const { a, b } = await twoDevices();
    await a.write("note.md", LINES.replace("one", "one (A)"));
    await a.sync();
    await b.write("note.md", LINES.replace("six", "six (B)"));
    await b.settle();

    let saves = 0;
    b.vault.beforeGuarded = async (op, path) => {
      if (op === "write" && path === "note.md") {
        saves++;
        await b.vault.writeText(
          "note.md",
          LINES.replace("six", `six (B${saves})`),
        );
      }
    };
    await b.sync();
    b.vault.beforeGuarded = undefined;
    const last = LINES.replace("six", `six (B${saves})`);
    expect(b.vault.text("note.md")).toBe(last);
    const [conflict] = b.conflicts();
    expect(conflict).toMatchObject({ kind: "both-modified" });
    const copyPath = (conflict as { copyPath: string }).copyPath;
    expect(b.vault.text(copyPath)).toBe(LINES.replace("one", "one (A)"));
    await a.sync();
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });

  test("a conflict copy whose name is taken just before it is written", async () => {
    const { a, b } = await twoDevices({ conflictResolver: keepBothResolver });
    await a.write("note.md", "from a");
    await a.sync();
    await b.write("note.md", "from b");
    await b.settle();
    const first = conflictCopyPath("note.md", "device-A0000", clock.now());
    saveAt(b.vault, "write", first, first, "the user's own file");

    await b.sync();
    const second = conflictCopyPath("note.md", "device-A0000", clock.now(), 2);
    expect(b.vault.snapshot()).toEqual({
      "note.md": "from b",
      [first]: "the user's own file",
      [second]: "from a",
    });
    await a.sync();
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });

  test("a remote edit following a local rename", async () => {
    const { a, b } = await twoDevices();
    await b.vault.rename("note.md", "moved.md");
    await b.settle();
    await a.write("note.md", LINES.replace("one", "one (A)"));
    await a.sync();

    const save = saveAt(
      b.vault,
      "write",
      "moved.md",
      "moved.md",
      LINES.replace("six", "six (B)"),
    );
    await b.sync();
    expect(save.fired()).toBe(true);
    const merged = LINES.replace("one", "one (A)").replace("six", "six (B)");
    expect(b.vault.snapshot()).toEqual({ "moved.md": merged });
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "moved.md": merged });
  });

  test("a remote delete: the save wins and is uploaded again", async () => {
    const { a, b } = await twoDevices();
    await a.vault.delete("note.md");
    await a.sync();

    const save = saveAt(b.vault, "delete", "note.md", "note.md", "kept on b");
    await b.sync();
    expect(save.fired()).toBe(true);
    expect(b.vault.snapshot()).toEqual({ "note.md": "kept on b" });
    expect(b.conflicts()).toEqual([
      expect.objectContaining({ kind: "delete-vs-modify", kept: "local" }),
    ]);
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "note.md": "kept on b" });
  });

  test("a remote rename: the save moves with the file and is pushed", async () => {
    const { a, b } = await twoDevices();
    await a.vault.rename("note.md", "moved.md");
    await a.sync();

    const save = saveAt(b.vault, "rename", "note.md", "note.md", "edited on b");
    await b.sync();
    expect(save.fired()).toBe(true);
    expect(b.vault.snapshot()).toEqual({ "moved.md": "edited on b" });
    expect(b.engine.pendingPaths).toEqual([]);
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "moved.md": "edited on b" });
  });

  test("the checkpoint reload after a 410", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const { a, b } = await twoDevices({ checkpointInterval: 0 });
    await a.write("note.md", "from a");
    await a.sync();
    await a.write("other.md", "other");
    await a.sync();
    const gc = { api: server.client("device-A0000"), keys, vaultId };
    const plan = await planGc(
      gc,
      { mode: "days", days: 1 },
      clock.now() + 2 * DAY,
    );
    await runGc(gc, plan, server.adminSecret);

    const save = saveAt(b.vault, "write", "note.md", "note.md", "saved on b");
    await b.sync();
    expect(save.fired()).toBe(true);
    expect(b.events).toContainEqual(
      expect.objectContaining({ type: "reloaded" }),
    );
    expect(b.vault.text("note.md")).toBe("saved on b");
    const [conflict] = b.conflicts();
    const copyPath = (conflict as { copyPath: string }).copyPath;
    expect(b.vault.text(copyPath)).toBe("from a");
    await a.sync();
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
  });

  test("a history restore pushes the save before overwriting it", async () => {
    const a = await device("device-A0000");
    await a.write("note.md", "one");
    await a.sync();
    await a.write("note.md", "two");
    await a.sync();
    const history = new VersionHistory({
      vaultId,
      keys,
      api: server.client("device-H0000"),
    });
    const oldest = (await history.versions("note.md")).at(-1)!;

    const save = saveAt(
      a.vault,
      "write",
      "note.md",
      "note.md",
      "saved meanwhile",
    );
    await restoreVersion({ history, vault: a.vault, sync: a.engine }, oldest);
    await a.settle();
    expect(save.fired()).toBe(true);
    expect(a.vault.text("note.md")).toBe("one");
    expect(pushedHashes().has(sha256Hex(enc("saved meanwhile")))).toBe(true);
    expect(a.engine.pendingPaths).toEqual([]);
  });
});

test("a vault that refuses every change makes the pull fail, not spin", async () => {
  const { a, b } = await twoDevices();
  await a.write("note.md", "from a");
  await a.sync();
  b.vault.writeIfUnchanged = async () => null;
  await expect(b.engine.pull()).rejects.toThrow("kept changing");
  expect(b.engine.lastSeq).toBe(1);
  expect(b.vault.text("note.md")).toBe(LINES);
});
