// Checkpoints, and recovery from a pruned log (plan §4.1), against the fake
// server. Cleanup itself is in cleanup.test.ts.

import { beforeEach, describe, expect, test } from "bun:test";
import {
  deriveVaultSubkeys,
  generateVaultKey,
  type VaultSubkeys,
} from "@privatesync/crypto";
import type { Commit } from "@privatesync/protocol";
import { ApiError } from "./api.ts";
import { CheckpointWriter } from "./checkpoints.ts";
import { decodeCheckpoint, sha256Hex } from "./codec.ts";
import { applyToSnapshot, buildCheckpoint } from "./snapshot.ts";
import { cleanUp } from "./testing/cleanup.ts";
import { TestDevice, type TestDeviceOptions } from "./testing/device.ts";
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

const sha = (text: string) => sha256Hex(new TextEncoder().encode(text));

function commit(changes: Commit["changes"]): Commit {
  return {
    v: 1,
    id: "AAAAAAAAAAAAAAAAAAAAAA",
    deviceId: "device-A0000",
    baseSeq: 0,
    ts: 0,
    changes,
  };
}

describe("snapshots", () => {
  test("puts, deletes and renames fold into the file map", () => {
    const files = new Map();
    const v = (n: number) => ({
      chunks: [],
      size: 0,
      sha256: sha(String(n)),
      mtime: n,
    });
    applyToSnapshot(
      files,
      commit([
        { op: "put", path: "a.md", ...v(1), prevSha256: null },
        { op: "put", path: "b.md", ...v(2), prevSha256: null },
      ]),
    );
    applyToSnapshot(
      files,
      commit([
        { op: "rename", from: "a.md", to: "c.md", prevSha256: sha("1") },
        { op: "delete", path: "b.md", prevSha256: sha("2") },
        { op: "rename", from: "gone.md", to: "x.md", prevSha256: sha("9") },
      ]),
    );
    expect([...files.keys()]).toEqual(["c.md"]);
    expect(files.get("c.md").sha256).toBe(sha("1"));
  });
});

describe("checkpoint writing", () => {
  test("the engine writes one at each multiple of the interval", async () => {
    const a = await device("device-A0000", { checkpointInterval: 3 });
    for (let i = 0; i < 7; i++) {
      await a.write(`n${i}.md`, `note ${i}`);
      await a.sync();
    }
    expect(server.listCheckpoints(vaultId).map((c) => c.seq)).toEqual([3, 6]);
    expect(a.events.filter((e) => e.type === "checkpoint")).toEqual([
      { type: "checkpoint", seq: 3 },
      { type: "checkpoint", seq: 6 },
    ]);
    const cp = decodeCheckpoint(
      keys,
      vaultId,
      6,
      server.getCheckpoint(vaultId, 6),
    );
    expect(Object.keys(cp.files).sort()).toEqual([
      "n0.md",
      "n1.md",
      "n2.md",
      "n3.md",
      "n4.md",
      "n5.md",
    ]);
    expect(cp.files["n5.md"]!.sha256).toBe(sha("note 5"));
  });

  test("is off with an interval of 0, and costs no request below it", async () => {
    const off = await device("device-A0000", { checkpointInterval: 0 });
    for (let i = 0; i < 3; i++) {
      await off.write(`n${i}.md`, `note ${i}`);
      await off.sync();
    }
    expect(server.listCheckpoints(vaultId)).toEqual([]);

    let asked = 0;
    const api = server.client("device-B0000");
    const counting = {
      ...api,
      latestCheckpoint: async (v: string) => {
        asked++;
        return api.latestCheckpoint(v);
      },
    };
    const writer = new CheckpointWriter({
      api: counting,
      keys,
      vaultId,
      interval: 10,
    });
    expect(await writer.maybeWrite(3)).toBeNull();
    expect(asked).toBe(0);
  });

  test("includes paths the writing device excludes", async () => {
    const a = await device("device-A0000", {
      checkpointInterval: 2,
      isExcluded: (p) => p.startsWith("private/"),
    });
    const b = await device("device-B0000", { checkpointInterval: 0 });
    await b.write("private/secret.md", "from b");
    await b.sync();
    await a.write("shared.md", "from a");
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "shared.md": "from a" });
    const cp = decodeCheckpoint(
      keys,
      vaultId,
      2,
      server.getCheckpoint(vaultId, 2),
    );
    expect(Object.keys(cp.files).sort()).toEqual([
      "private/secret.md",
      "shared.md",
    ]);
  });

  test("two devices crossing the same multiple write it once, without errors", async () => {
    const a = await device("device-A0000", { checkpointInterval: 2 });
    const b = await device("device-B0000", { checkpointInterval: 2 });
    await a.write("a.md", "a");
    await a.sync();
    await b.write("b.md", "b");
    // b pushes seq 2 and writes the checkpoint; a pulls seq 2 and finds it.
    await b.sync();
    await a.sync();
    expect(server.listCheckpoints(vaultId).map((c) => c.seq)).toEqual([2]);
    expect(
      [...a.events, ...b.events].filter((e) => e.type === "error"),
    ).toEqual([]);

    // A writer that does not know about it races and loses with 409.
    const late = new CheckpointWriter({
      api: {
        ...server.client("device-C0000"),
        latestCheckpoint: async () => null,
      },
      keys,
      vaultId,
      interval: 2,
    });
    expect(await late.maybeWrite(2)).toBeNull();
  });

  test("gives way to a cleanup that goes past it", async () => {
    const a = await device("device-A0000", { checkpointInterval: 0 });
    for (let i = 0; i < 6; i++) {
      await a.write(`n${i}.md`, `note ${i}`);
      await a.sync();
    }
    server.putCheckpoint(vaultId, 2, new Uint8Array([1]));
    // The cleanup lands before each request the writer makes in turn.
    for (const at of ["getCheckpoint", "listCommits", "putCheckpoint"]) {
      const api = server.client("device-W0000");
      const racing = {
        ...api,
        latestCheckpoint: async () =>
          at === "getCheckpoint" ? { seq: 2, size: 1, createdAt: 0 } : null,
        [at]: async (...args: never[]) => {
          await cleanUp(server, vaultId, keys);
          return (api[at as keyof typeof api] as Function)(...args);
        },
      };
      const o = { api: racing, keys, vaultId, interval: 5 };
      expect(await new CheckpointWriter(o).maybeWrite(6)).toBeNull();
    }
  });

  test("buildCheckpoint starts from a stored checkpoint", async () => {
    const a = await device("device-A0000", { checkpointInterval: 2 });
    await a.write("x.md", "1");
    await a.sync();
    await a.write("y.md", "2");
    await a.sync();
    await a.vault.rename("x.md", "z.md");
    await a.sync();
    const cp = await buildCheckpoint(
      { api: server.client("c"), keys, vaultId },
      2,
      3,
    );
    expect(Object.keys(cp.files).sort()).toEqual(["y.md", "z.md"]);
    expect(cp.seq).toBe(3);
  });

  test("a fresh device starts from a checkpoint the engine wrote", async () => {
    const a = await device("device-A0000", { checkpointInterval: 4 });
    for (let i = 0; i < 5; i++) {
      await a.write(`n${i % 3}.md`, `note ${i}`);
      await a.sync();
    }
    const c = await device("device-C0000");
    const listed = server.stats.listCommits;
    await c.sync({ scan: true });
    expect(c.vault.snapshot()).toEqual(a.vault.snapshot());
    expect(server.stats.listCommits - listed).toBe(1);
    expect(c.engine.lastSeq).toBe(5);
  });
});

describe("a device behind a cleanup", () => {
  test("reloads the latest checkpoint on 410 and keeps its unpushed changes", async () => {
    const a = await device("device-A0000", { checkpointInterval: 0 });
    const b = await device("device-B0000", { checkpointInterval: 0 });
    await a.write("edited.md", "v1");
    await a.write("deleted.md", "doomed");
    await a.write("renamed.md", "moves");
    await a.write("conflict.md", "one\ntwo\nthree\n");
    await a.write("untouched.md", "same");
    await a.sync();
    await b.sync();
    expect(b.engine.lastSeq).toBe(1);

    // a moves on; b does not pull.
    await a.write("edited.md", "v2");
    await a.sync();
    await a.vault.delete("deleted.md");
    await a.vault.rename("renamed.md", "moved.md");
    await a.write("conflict.md", "ONE\ntwo\nthree\n");
    await a.write("new.md", "new on a");
    await a.sync();
    await a.write("edited.md", "v3");
    await a.sync();

    // b edits offline: an edit a also made, and a new file.
    await b.write("conflict.md", "one\ntwo\nTHREE\n");
    await b.write("offline.md", "made on b");
    await b.settle();

    // Checkpoint at the head and prune everything before it.
    expect(await cleanUp(server, vaultId, keys)).toMatchObject({ seq: 4 });
    expect(() => server.listCommits(vaultId, 1)).toThrow(ApiError);

    await b.sync();
    expect(b.events).toContainEqual({ type: "reloaded", seq: 4, fromSeq: 1 });
    // Cleanup deleted the version both edits started from, but b still has it.
    expect(b.conflicts()).toEqual([
      {
        type: "conflict",
        kind: "merged",
        path: "conflict.md",
        deviceId: "remote",
      },
    ]);
    const merged = "ONE\ntwo\nTHREE\n";
    const expected = {
      "conflict.md": merged,
      "edited.md": "v3",
      "moved.md": "moves",
      "new.md": "new on a",
      "offline.md": "made on b",
      "untouched.md": "same",
    };
    expect(b.vault.snapshot()).toEqual(expected);
    await a.sync();
    expect(a.vault.snapshot()).toEqual(expected);
    expect(b.engine.record("conflict.md")?.syncedSha256).toBe(sha(merged));
  });

  test("a local edit of a file deleted behind the checkpoint is kept", async () => {
    const a = await device("device-A0000", { checkpointInterval: 0 });
    const b = await device("device-B0000", { checkpointInterval: 0 });
    await a.write("f.md", "v1");
    await a.sync();
    await b.sync();
    await a.vault.delete("f.md");
    await a.sync();
    await a.write("g.md", "g");
    await a.sync();
    await b.write("f.md", "edited on b");
    await b.settle();

    await cleanUp(server, vaultId, keys);
    await b.sync();
    expect(b.conflicts()).toContainEqual({
      type: "conflict",
      kind: "delete-vs-modify",
      path: "f.md",
      deviceId: "remote",
      kept: "local",
    });
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "f.md": "edited on b", "g.md": "g" });
  });

  test("fails clearly when the log is pruned past every checkpoint", async () => {
    const a = await device("device-A0000", { checkpointInterval: 0 });
    await a.write("f.md", "v1");
    await a.sync();
    const b = await device("device-B0000", {
      api: {
        ...server.client("device-B0000"),
        listCommits: async () => {
          throw new ApiError(410, "commits_pruned", "pruned");
        },
      },
    });
    await expect(b.engine.sync()).rejects.toThrow(/no later checkpoint/);
  });
});
