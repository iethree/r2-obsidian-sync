import { beforeEach, describe, expect, test } from "bun:test";
import {
  type CleanupStatusResponse,
  LEFTOVER_CHUNK_MIN_AGE_MS,
} from "@privatesync/protocol";
import {
  deriveVaultSubkeys,
  generateVaultKey,
  type VaultSubkeys,
} from "@privatesync/crypto";
import { ApiError, type CleanupApiClient } from "./api.ts";
import {
  AutoCleanup,
  type AutoCleanupOptions,
  CHECK_INTERVAL_MS,
  FIRST_CHECK_MS,
  REFUSED_INTERVAL_MS,
} from "./auto-cleanup.ts";
import { TestDevice } from "./testing/device.ts";
import { FakeServer } from "./testing/fake-server.ts";
import { ManualClock } from "./testing/manual-clock.ts";

const vaultId = "vault_0123456789";
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
let keys: VaultSubkeys;
let clock: ManualClock;
let server: FakeServer;
let a: TestDevice;
let problems: string[];
let errors: unknown[];
/** Status requests so far. */
let asked: number;

beforeEach(async () => {
  keys = deriveVaultSubkeys(generateVaultKey());
  clock = new ManualClock();
  server = new FakeServer(clock);
  problems = [];
  errors = [];
  asked = 0;
  a = await TestDevice.create({
    server,
    vaultId,
    deviceId: "device-A0000",
    keys,
    clock,
  });
  await a.write("a.md", "one");
  await a.sync();
  await a.write("a.md", "two");
  await a.sync();
});

function auto(
  api: Partial<CleanupApiClient> = {},
  options: Partial<AutoCleanupOptions> = {},
) {
  const client = server.client("device-A0000");
  return new AutoCleanup({
    engine: a.engine,
    api: {
      ...client,
      cleanupStatus: async (v) => {
        asked++;
        return client.cleanupStatus(v);
      },
      ...api,
    },
    keys: { meta: keys.meta.slice() },
    vaultId,
    managementKey: () => server.managementKey.slice(),
    isExcluded: () => false,
    clock,
    random: () => 0.5,
    onProblem: (m) => problems.push(m),
    onError: (e) => errors.push(e),
    ...options,
  });
}

/** Pokes once a minute, as the session's pull timer does. */
async function run(cleanup: AutoCleanup, ms: number) {
  for (let t = 0; t < ms; t += MINUTE) {
    cleanup.poke();
    await cleanup.idle();
    await clock.advance(MINUTE);
  }
}

test("waits a little at first, then looks about twice an hour", async () => {
  const cleanup = auto();
  cleanup.poke();
  await cleanup.idle();
  expect(asked).toBe(0);
  await clock.advance(FIRST_CHECK_MS.max);
  cleanup.poke();
  await cleanup.idle();
  expect(asked).toBe(1);
  await run(cleanup, 5 * 60 * MINUTE);
  expect(asked).toBeGreaterThan(8);
  expect(asked).toBeLessThan(12);
  expect(server.gcRequests).toEqual([]);
});

test("devices look at different times", () => {
  const at = (random: number, range: { min: number; max: number }) =>
    range.min + random * (range.max - range.min);
  for (const range of [FIRST_CHECK_MS, CHECK_INTERVAL_MS]) {
    expect(at(1, range) - at(0, range)).toBeGreaterThan(range.min / 2);
  }
});

test("a vault edited once is cleaned up a day later, and only once", async () => {
  const cleanup = auto();
  await run(cleanup, DAY - 2 * MINUTE);
  expect(server.gcRequests).toEqual([]);
  await run(cleanup, 60 * MINUTE);
  expect(server.gcRequests.map((r) => r.step)).toEqual([
    "prune",
    "delete",
    "finish",
  ]);
  expect(server.chunkCount(vaultId)).toBe(1);
  await run(cleanup, 3 * DAY);
  expect(server.gcRequests).toHaveLength(3);
  expect(problems).toEqual([]);
  expect(errors).toEqual([]);
});

test("a vault edited all day is cleaned up a few times", async () => {
  const cleanup = auto();
  for (let i = 0; i < 12 * 60; i++) {
    await a.write("a.md", `edit ${i}`);
    await a.sync();
    await run(cleanup, MINUTE);
  }
  const runs = server.gcRequests.filter((r) => r.step === "finish").length;
  expect(runs).toBeGreaterThanOrEqual(2);
  expect(runs).toBeLessThanOrEqual(4);
  // What is stored stays bounded meanwhile.
  expect(server.chunkCount(vaultId)).toBeLessThan(300);
});

test("does nothing while the device has not caught up", async () => {
  await clock.advance(2 * DAY);
  const cleanup = auto({}, { engine: { syncedState: async () => null } });
  expect(await cleanup.check()).toEqual({ kind: "not-ready" });
  expect(server.gcRequests).toEqual([]);
});

test("one check at a time", async () => {
  await clock.advance(2 * DAY);
  const cleanup = auto();
  const [x, y] = [cleanup.check(), cleanup.check()];
  expect(x).toBe(y);
  cleanup.poke();
  expect(await x).toMatchObject({ kind: "done" });
  expect(server.gcRequests).toHaveLength(3);
});

describe("problems", () => {
  beforeEach(() => clock.advance(2 * DAY));

  test("a refusal is told once, in plain words, and tried again a day later", async () => {
    server.loseChunk(vaultId, a.engine.record("a.md")!.syncedChunks[0]!);
    const cleanup = auto();
    expect(await cleanup.check()).toEqual({ kind: "refused" });
    expect(problems).toEqual([
      "Old versions were not cleaned up, and nothing was deleted: the server has lost part of the content of a.md.",
    ]);
    const before = asked;
    await run(cleanup, REFUSED_INTERVAL_MS - 5 * MINUTE);
    expect(asked).toBe(before);
    await run(cleanup, 10 * MINUTE);
    expect(asked).toBeGreaterThan(before);
    expect(problems).toHaveLength(1);
    expect(server.gcRequests).toEqual([]);
  });

  test("being offline is not told, and is tried again soon", async () => {
    const cleanup = auto({
      listChunks: async () => {
        throw new Error("offline");
      },
    });
    expect(await cleanup.check()).toEqual({ kind: "failed" });
    expect(errors).toHaveLength(1);
    expect(problems).toEqual([]);
    const before = asked;
    await run(cleanup, 40 * MINUTE);
    expect(asked).toBeGreaterThan(before);
  });

  test("a wrong clock is told; a rotated or missing key waits for the next unlock", async () => {
    const refusing = (code: string) =>
      auto({
        gc: async () => {
          throw new ApiError(403, code, "");
        },
      });
    expect(await refusing("management_proof_expired").check()).toEqual({
      kind: "failed",
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("date or time is wrong");
    for (const code of ["invalid_management_proof", "management_not_set_up"]) {
      const cleanup = refusing(code);
      expect(await cleanup.check()).toEqual({ kind: "off" });
      const before = asked;
      await run(cleanup, 2 * 60 * MINUTE);
      expect(asked).toBe(before);
    }
    expect(problems).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test("a Worker without the cleanup route turns it off", async () => {
    const cleanup = auto({
      cleanupStatus: async (): Promise<CleanupStatusResponse> => {
        throw new ApiError(404, "not_found", "no route");
      },
    });
    expect(await cleanup.check()).toEqual({ kind: "off" });
    expect(await cleanup.check()).toEqual({ kind: "off" });
    expect(problems).toEqual([]);
  });
});

test("stopping wipes the key, after what runs has ended", async () => {
  await clock.advance(LEFTOVER_CHUNK_MIN_AGE_MS);
  const meta = keys.meta.slice();
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const client = server.client("device-A0000");
  const cleanup = auto(
    {
      listCommits: async (v, after) => {
        reached.resolve();
        await gate.promise;
        return client.listCommits(v, after);
      },
    },
    { keys: { meta } },
  );
  const running = cleanup.check();
  await reached.promise;
  cleanup.stop();
  expect(meta.some((b) => b !== 0)).toBe(true);
  gate.resolve();
  expect(await running).toEqual({ kind: "off" });
  await cleanup.idle();
  await Promise.resolve();
  expect(meta.every((b) => b === 0)).toBe(true);
  expect(server.gcRequests).toEqual([]);
  expect(problems).toEqual([]);
});
