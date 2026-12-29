import { expect, test } from "bun:test";
import { deriveVaultSubkeys, generateVaultKey } from "@privatesync/crypto";
import { decodeCheckpoint, encodeCheckpoint } from "./codec.ts";
import { conflictCopyPath } from "./conflict.ts";
import { composeRenames } from "./engine.ts";
import { ProtocolError } from "./errors.ts";
import { Limiter, mapLimit } from "./util.ts";

test("conflict copy names keep the folder and extension", () => {
  const ts = new Date(2026, 11, 24, 9, 5).getTime();
  expect(conflictCopyPath("dir/sub/note.md", "dev1", ts)).toBe(
    "dir/sub/note (conflict dev1 2026-12-24 09.05).md",
  );
  expect(conflictCopyPath("Makefile", "dev1", ts, 2)).toBe(
    "Makefile (conflict dev1 2026-12-24 09.05 2)",
  );
  expect(conflictCopyPath(".hidden", "dev1", ts)).toBe(
    ".hidden (conflict dev1 2026-12-24 09.05)",
  );
});

test("composeRenames joins chains and drops renames back", () => {
  expect(
    composeRenames([
      { from: "a", to: "b" },
      { from: "b", to: "c" },
      { from: "x", to: "y" },
      { from: "y", to: "x" },
    ]),
  ).toEqual([{ from: "a", to: "c" }]);
});

test("checkpoints are bound to their seq", () => {
  const keys = deriveVaultSubkeys(generateVaultKey());
  const vaultId = "vault_0123456789";
  const cp = { v: 1 as const, seq: 4, files: {} };
  const sealed = encodeCheckpoint(keys, vaultId, cp);
  expect(decodeCheckpoint(keys, vaultId, 4, sealed)).toEqual(cp);
  expect(() => decodeCheckpoint(keys, vaultId, 5, sealed)).toThrow();
});

test("a decrypted commit that is not valid JSON is a ProtocolError", async () => {
  const { seal } = await import("@privatesync/crypto");
  const { bytesToBase64Url } = await import("@privatesync/protocol");
  const { decodeCommit } = await import("./codec.ts");
  const keys = deriveVaultSubkeys(generateVaultKey());
  const vaultId = "vault_0123456789";
  const payload = bytesToBase64Url(
    seal(keys.meta, new TextEncoder().encode("{oops"), {
      vaultId,
      type: "commit",
      id: "1",
    }),
  );
  expect(() =>
    decodeCommit(keys, vaultId, {
      seq: 1,
      deviceId: "device-A0000",
      createdAt: 0,
      payload,
    }),
  ).toThrow(ProtocolError);
});

test("mapLimit keeps order and bounds concurrency", async () => {
  let active = 0;
  let peak = 0;
  const out = await mapLimit([5, 1, 3, 2, 4], 2, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, n));
    active--;
    return n * 10;
  });
  expect(out).toEqual([50, 10, 30, 20, 40]);
  expect(peak).toBe(2);
});

test("mapLimit waits for calls in flight before it rejects", async () => {
  const done: number[] = [];
  const run = mapLimit([1, 2, 3, 4, 5], 3, async (n) => {
    if (n === 2) throw new Error("two failed");
    await new Promise((r) => setTimeout(r, n));
    done.push(n);
  });
  await expect(run).rejects.toThrow("two failed");
  expect(done).toEqual([1, 3]);
});

test("Limiter shares its capacity in order, and runs a big task alone", async () => {
  const limiter = new Limiter(10);
  const log: string[] = [];
  const task = (name: string, amount: number, fail = false) =>
    limiter.run(amount, async () => {
      log.push(`+${name}`);
      await new Promise((r) => setTimeout(r, 1));
      log.push(`-${name}`);
      if (fail) throw new Error(name);
    });
  const results = await Promise.allSettled([
    task("a", 6),
    task("b", 4, true),
    task("big", 25),
    task("c", 1),
    task("d", 9),
  ]);
  expect(log.join(" ")).toBe("+a +b -a -b +big -big +c +d -c -d");
  expect(results.map((r) => r.status)).toEqual([
    "fulfilled",
    "rejected",
    "fulfilled",
    "fulfilled",
    "fulfilled",
  ]);
});
