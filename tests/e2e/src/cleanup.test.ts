// Cleanup (plan §4.4) end to end: real devices against the real Worker. It
// permanently deletes data, so besides single cases this has random histories
// with several devices, lost requests and cleanups at any moment. The rule
// they check: every device can always rebuild the latest version of every
// file, and no edit is lost.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setSystemTime } from "bun:test";
import { chunkId, generateMasterKey } from "@privatesync/crypto";
import {
  checkpointsPrefix,
  chunkKey,
  chunksPrefix,
  ErrorResponse,
  LEFTOVER_CHUNK_MIN_AGE_MS,
  PushCommitRequest,
  PushCommitResponse,
  routes,
} from "@privatesync/protocol";
import { decodeCommit } from "../../../apps/plugin/src/sync/codec.ts";
import {
  applyToSnapshot,
  type SnapshotFiles,
} from "../../../apps/plugin/src/sync/snapshot.ts";
import { ManualClock } from "../../../apps/plugin/src/sync/testing/manual-clock.ts";
import {
  createAccount,
  createVault,
  openVault,
  type OpenVault,
  pairDevice,
} from "./account.ts";
import { Device } from "./device.ts";
import { ADMIN_SECRET, BASE_URL, InProcessWorker } from "./worker.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 0, 5, 9);

const enc = (text: string) => new TextEncoder().encode(text);

let worker: InProcessWorker;
let clock: ManualClock;
let now: number;

beforeEach(() => {
  now = T0;
  setSystemTime(now);
  worker = new InProcessWorker();
  clock = new ManualClock(now);
});

afterEach(() => {
  setSystemTime();
});

/** Moves the server's clock, and the one management proofs carry. */
function pass(ms: number) {
  now += ms;
  setSystemTime(now);
}

interface Setup {
  devices: Device[];
  vault: OpenVault;
}

/** `n` devices of one account. Cleanup alone writes checkpoints. */
async function setup(n: number, checkpointInterval = 0): Promise<Setup> {
  const first = await createAccount(worker, "correct horse battery staple");
  const vault = await createVault(first, "Notes");
  const devices: Device[] = [];
  for (let i = 0; i < n; i++) {
    const account = i === 0 ? first : await pairDevice(worker, first);
    devices.push(
      await Device.create({
        worker,
        account,
        vault: i === 0 ? vault : await openVault(account, "Notes"),
        clock,
        checkpointInterval,
      }),
    );
  }
  return { devices, vault };
}

/** What a new device gets from the server. */
async function rebuild({
  devices,
  vault,
}: Setup): Promise<Record<string, string>> {
  const { account } = devices[0]!;
  const fresh = await Device.create({ worker, account, vault, clock });
  await fresh.engine.pull();
  return fresh.vault.snapshot();
}

/** The names of the objects in R2 under `prefix`. */
function objects(prefix: string): string[] {
  return [...worker.bucket.objects.keys()]
    .filter((k) => k.startsWith(prefix))
    .map((k) => k.slice(k.lastIndexOf("/") + 1))
    .sort();
}

const chunksIn = (vault: OpenVault) => objects(chunksPrefix(vault.vaultId));

/** The chunks these texts are stored as, one each. */
function chunksOf(vault: OpenVault, texts: Iterable<string>): string[] {
  const ids = [...new Set(texts)].filter((t) => t !== "");
  return ids.map((t) => chunkId(vault.keys.id, enc(t))).sort();
}

/** Everything the server stores, to compare before and after. */
async function stored({ devices, vault }: Setup) {
  const { vaultId } = vault;
  const { prunedBefore } = await devices[0]!.api.cleanupStatus(vaultId);
  const { commits } = await devices[0]!.api.listCommits(vaultId, prunedBefore);
  return { chunks: chunksIn(vault), prunedBefore, commits };
}

/** Only the newest version of each file is left: `files`. */
async function expectOnlyLatest(s: Setup, files: Record<string, string>) {
  expect(chunksIn(s.vault)).toEqual(chunksOf(s.vault, Object.values(files)));
  const { vaultId } = s.vault;
  const status = await s.devices[0]!.api.cleanupStatus(vaultId);
  expect(status).toMatchObject({
    prunedBefore: status.head,
    cleanedSeq: status.head,
    unfinished: false,
  });
  expect(objects(checkpointsPrefix(vaultId))).toHaveLength(1);
  expect(await rebuild(s)).toEqual(files);
}

/** Replaces, renames and deletes files on `a`, one commit each. */
async function edits(a: Device) {
  await a.write("diary.md", "monday");
  await a.write("template.md", "shared text");
  await a.sync();
  await a.write("diary.md", "tuesday");
  await a.write("copy.md", "shared text");
  await a.sync();
  await a.vault.rename("template.md", "archive/template.md");
  await a.write("gone.md", "deleted soon");
  await a.sync();
  await a.vault.delete("gone.md");
  await a.write("diary.md", "wednesday");
  await a.sync();
}

const AFTER_EDITS = {
  "archive/template.md": "shared text",
  "copy.md": "shared text",
  "diary.md": "wednesday",
};

test("leaves only the latest versions; a device offline for long keeps its edits", async () => {
  const s = await setup(2);
  const [a, b] = s.devices as [Device, Device];
  await a.write("shared.md", "one\ntwo\nthree\nfour\n");
  await a.sync();
  await b.sync();
  await b.write("shared.md", "one\ntwo\nthree\nFOUR\n");
  await b.write("mine.md", "written offline");
  await b.settle();

  await edits(a);
  await a.write("shared.md", "ONE\ntwo\nthree\nfour\n");
  await a.sync();
  pass(30 * DAY);
  expect(await a.cleanUp()).toEqual({
    kind: "done",
    seq: 6,
    prunedCommits: 5,
    deletedChunks: 4,
    left: false,
  });
  await expectOnlyLatest(s, a.vault.snapshot());

  await b.sync();
  expect(b.events).toContainEqual({ type: "reloaded", seq: 6, fromSeq: 1 });
  await a.sync();
  const expected = {
    ...AFTER_EDITS,
    "shared.md": "ONE\ntwo\nthree\nFOUR\n",
    "mine.md": "written offline",
  };
  expect(b.vault.snapshot()).toEqual(expected);
  expect(a.vault.snapshot()).toEqual(expected);
  await b.cleanUp();
  await expectOnlyLatest(s, expected);
});

test("a device token alone deletes nothing, nor does an old plugin", async () => {
  const s = await setup(2);
  const [a, b] = s.devices as [Device, Device];
  const { vaultId } = s.vault;
  await edits(a);
  await b.sync();
  const before = await stored(s);

  // A thief has the token, and can upload a checkpoint, but has no MK.
  await a.api.putCheckpoint(vaultId, 3, enc("not a checkpoint"));
  const send = (body: unknown, headers: Record<string, string> = {}) =>
    worker.fetch(
      new Request(BASE_URL + routes.gc(vaultId), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${a.account.deviceToken}`,
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    );
  // What the plugin sent before management proofs, with the right secret.
  const old = { chunks: before.chunks, pruneBefore: 3, head: 4 };
  for (const response of [
    await send({ step: "prune", seq: 3 }),
    await send(old, { "X-R2OS-Admin-Secret": ADMIN_SECRET }),
  ]) {
    expect(response.status).toBe(403);
    const { error } = ErrorResponse.parse(await response.json());
    expect(error.code).toBe("management_proof_required");
    expect(error.message).toContain("Update the PrivateSync plugin");
  }
  const guessed = await a
    .cleanUp({ managementKey: () => generateMasterKey() })
    .catch((e: unknown) => e);
  expect(guessed).toMatchObject({ code: "invalid_management_proof" });
  expect(await stored(s)).toEqual(before);
});

test("garbage in the checkpoint's place stops a cleanup before it deletes", async () => {
  const s = await setup(1);
  const a = s.devices[0]!;
  await edits(a);
  await a.api.putCheckpoint(s.vault.vaultId, 4, enc("garbage"));
  const before = await stored(s);
  await expect(a.cleanUp()).rejects.toThrow("Settings > Devices");
  expect(await stored(s)).toEqual(before);
  await a.write("diary.md", "thursday");
  await a.sync();
  expect(await a.cleanUp()).toMatchObject({ kind: "done" });
  await expectOnlyLatest(s, { ...AFTER_EDITS, "diary.md": "thursday" });
});

test("a chunk lost from R2 stops a cleanup before it deletes", async () => {
  const s = await setup(1);
  const a = s.devices[0]!;
  await edits(a);
  const [lost] = chunksOf(s.vault, ["wednesday"]);
  const key = chunkKey(s.vault.vaultId, lost!);
  const object = worker.bucket.objects.get(key)!;
  worker.bucket.objects.delete(key);
  const before = await stored(s);
  await expect(a.cleanUp()).rejects.toThrow("the content of diary.md");
  expect(await stored(s)).toEqual(before);
  worker.bucket.objects.set(key, object);
  await a.cleanUp();
  await expectOnlyLatest(s, AFTER_EDITS);
});

test("a commit whose chunk is deleted after its missing check uploads it again", async () => {
  const s = await setup(2);
  const [a, b] = s.devices as [Device, Device];
  const { vaultId } = s.vault;
  await a.write("old.md", "shared text");
  await a.sync();
  await a.vault.delete("old.md");
  await a.sync();
  await b.sync();

  // b writes the same bytes again. Its missing check finds the chunk, so it
  // skips the upload. Just as its commit arrives, a's cleanup deletes it.
  await b.write("again.md", "shared text");
  await b.settle();
  let cleaned: unknown;
  worker.beforeFetch = async (request) => {
    const token = `Bearer ${b.account.deviceToken}`;
    const { pathname } = new URL(request.url);
    if (cleaned || request.headers.get("Authorization") !== token) return;
    if (request.method !== "POST" || pathname !== routes.commits(vaultId)) {
      return;
    }
    cleaned = await a.cleanUp();
  };
  const before = worker.requests.length;
  await b.sync();
  worker.beforeFetch = undefined;
  expect(cleaned).toMatchObject({ kind: "done", deletedChunks: 1 });
  const [shared] = chunksOf(s.vault, ["shared text"]);
  expect(
    worker.requests
      .slice(before)
      .filter((r) => r.token === b.account.deviceToken)
      .map((r) => `${r.method} ${r.path} ${r.status}`),
  ).toEqual([
    `GET ${routes.commits(vaultId)}?after=2 200`,
    `POST ${routes.missingChunks(vaultId)} 200`,
    `POST ${routes.commits(vaultId)} 409`,
    `POST ${routes.missingChunks(vaultId)} 200`,
    `PUT ${routes.chunk(vaultId, shared!)} 201`,
    `POST ${routes.commits(vaultId)} 201`,
  ]);
  expect(await rebuild(s)).toEqual({ "again.md": "shared text" });
});

test("two devices cleaning up at once", async () => {
  const s = await setup(2);
  const [a, b] = s.devices as [Device, Device];
  await edits(a);
  await b.sync();
  const results = await Promise.all([a.cleanUp(), b.cleanUp()]);
  expect(results.every((r) => r?.kind === "done")).toBe(true);
  await expectOnlyLatest(s, AFTER_EDITS);
});

test("leftovers of a push that stopped half way go once they are old", async () => {
  const s = await setup(2);
  const [a, b] = s.devices as [Device, Device];
  await edits(a);
  await b.sync();
  await b.write("big.md", "from b");
  await b.settle();
  worker.beforeFetch = async (request) => {
    if (request.url.endsWith("/commits") && request.method === "POST") {
      throw new Error("offline");
    }
  };
  await expect(b.engine.flush()).rejects.toThrow("offline");
  worker.beforeFetch = undefined;
  const [leftover] = chunksOf(s.vault, ["from b"]);

  // The upload may still be going on, so a cleanup now leaves it alone.
  pass(LEFTOVER_CHUNK_MIN_AGE_MS - 1);
  await a.cleanUp();
  expect(chunksIn(s.vault)).toContain(leftover!);
  pass(1);
  await a.cleanUp();
  await expectOnlyLatest(s, AFTER_EDITS);

  // Back online, b finds that the server has lost it, and uploads it again.
  await b.sync();
  await a.sync();
  const expected = { ...AFTER_EDITS, "big.md": "from b" };
  expect(a.vault.snapshot()).toEqual(expected);
  expect(await rebuild(s)).toEqual(expected);
});

test("a vault from before chunk lists: all its history goes", async () => {
  const s = await setup(2, 3);
  const [a, b] = s.devices as [Device, Device];
  const { vaultId } = s.vault;
  // An old plugin: its commits do not list their chunks.
  const { fetch } = worker;
  worker.fetch = async function (request) {
    if (request.method === "POST" && request.url.endsWith("/commits")) {
      const { chunks: _, ...body } =
        (await request.json()) as PushCommitRequest;
      const { method, headers } = request;
      return fetch.call(
        this,
        new Request(request.url, {
          method,
          headers,
          body: JSON.stringify(body),
        }),
      );
    }
    return fetch.call(this, request);
  };
  await edits(a);
  await b.sync();

  // Such a commit after the cleanup's seq: it cannot know what it uses.
  let pushed = false;
  worker.beforeFetch = async (request) => {
    if (pushed || !request.url.endsWith("/gc")) return;
    pushed = true;
    await b.write("late.md", "monday");
    await b.sync();
  };
  pass(LEFTOVER_CHUNK_MIN_AGE_MS);
  expect(await a.cleanUp()).toMatchObject({ deletedChunks: 0, left: true });
  worker.beforeFetch = undefined;
  const files = { ...AFTER_EDITS, "late.md": "monday" };
  expect(await rebuild(s)).toEqual(files);

  await a.sync();
  expect(await a.cleanUp()).toMatchObject({ kind: "done", left: false });
  await expectOnlyLatest(s, files);

  // From now on the old plugin is told to update, and loses nothing.
  await b.write("late.md", "edited on b");
  await expect(b.sync()).rejects.toMatchObject({
    status: 400,
    code: "chunk_list_required",
  });
  worker.fetch = fetch;
  await b.sync();
  expect(await rebuild(s)).toEqual({ ...files, "late.md": "edited on b" });
  expect(await a.api.cleanupStatus(vaultId)).toMatchObject({ head: 6 });
});

describe("a lost request", () => {
  /** The requests of a cleanup after `edits`, and one that is never made. */
  const REQUESTS = 9;

  for (const lost of ["request", "response"] as const) {
    test.each(Array.from({ length: REQUESTS }, (_, i) => i))(
      `the ${lost} of step %d: nothing breaks, and another device finishes`,
      async (at) => {
        const s = await setup(2);
        const [a, b] = s.devices as [Device, Device];
        await edits(a);
        let n = 0;
        const { fetch } = worker;
        worker.fetch = async function (request) {
          const mine = n++ === at;
          if (mine && lost === "request") throw new Error("offline");
          const response = await fetch.call(this, request);
          if (mine) throw new Error("offline");
          return response;
        };
        const result = await a.cleanUp().catch((e: Error) => e.message);
        worker.fetch = fetch;
        expect(n).toBeLessThan(REQUESTS);
        if (at < n) expect(result).toBe("offline");
        expect(await rebuild(s)).toEqual(AFTER_EDITS);

        await b.sync();
        await b.write("diary.md", "from b");
        await b.sync();
        await b.cleanUp();
        await expectOnlyLatest(s, { ...AFTER_EDITS, "diary.md": "from b" });
      },
    );
  }

  test("an R2 delete that fails is repeated later", async () => {
    const s = await setup(1);
    const a = s.devices[0]!;
    await edits(a);
    const error = console.error;
    console.error = () => {};
    worker.bucket.beforeDelete = async (keys) => {
      if (keys[0]!.includes("/chunks/")) throw new Error("R2 is down");
    };
    try {
      await expect(a.cleanUp()).rejects.toMatchObject({ status: 500 });
    } finally {
      console.error = error;
      worker.bucket.beforeDelete = undefined;
    }
    expect(await rebuild(s)).toEqual(AFTER_EDITS);
    pass(6 * HOUR);
    await a.cleanUp();
    await expectOnlyLatest(s, AFTER_EDITS);
  });
});

/** A small seeded generator (mulberry32), so that a failure can be repeated. */
function random(seed: number) {
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

describe("random histories", () => {
  // CLEANUP_SEEDS=500 runs more of them.
  const seeds = Number(process.env.CLEANUP_SEEDS ?? 40);

  test.each(Array.from({ length: seeds }, (_, i) => i + 1))(
    "seed %d: any device can rebuild the latest version, and no edit is lost",
    async (seed) => {
      const rnd = random(seed);
      const s = await setup(3);
      const { vaultId, keys } = s.vault;

      // The server's files, folded from the commits as they are accepted.
      const truth: SnapshotFiles = new Map();
      const { fetch } = worker;
      let chaos = true;
      const wait = async () => {
        for (let i = rnd(4); chaos && i > 0; i--) await Bun.sleep(0);
      };
      worker.fetch = async function (request) {
        const { pathname } = new URL(request.url);
        const push =
          request.method === "POST" && pathname === routes.commits(vaultId)
            ? ((await request.clone().json()) as PushCommitRequest)
            : null;
        await wait();
        if (chaos && rnd(30) === 0) throw new Error("offline");
        const response = await fetch.call(this, request);
        if (push && response.status === 201) {
          const { seq } = PushCommitResponse.parse(
            await response.clone().json(),
          );
          const commit = decodeCommit(keys, vaultId, {
            seq,
            deviceId: "",
            createdAt: 0,
            payload: push.payload,
          });
          applyToSnapshot(truth, commit);
        }
        await wait();
        if (chaos && rnd(30) === 0) throw new Error("offline");
        return response;
      };

      /** Notes only grow by a line, so every line must survive. */
      const lines: string[] = [];
      const edit = async (d: Device) => {
        const files = d.vault.snapshot();
        const notes = Object.keys(files).filter((p) => p.startsWith("note"));
        const pick = notes[rnd(Math.max(1, notes.length))];
        const junk = `junk${rnd(4)}.md`;
        switch (rnd(6)) {
          case 0:
            // One of a few texts, so that deleted chunks come back.
            return d.write(junk, `text ${rnd(5)}`);
          case 1:
            return files[junk] === undefined ? undefined : d.vault.delete(junk);
          case 2: {
            const to = `note-${rnd(1000)}.md`;
            if (!pick || files[to] !== undefined) return;
            return d.vault.rename(pick, to);
          }
          default: {
            const path = pick && rnd(4) > 0 ? pick : `note-${rnd(1000)}.md`;
            const line = `line ${lines.length} on ${d.id}`;
            lines.push(line);
            return d.write(path, `${files[path] ?? ""}${line}\n`);
          }
        }
      };

      const step = async (d: Device) => {
        for (let i = rnd(3); i > 0; i--) await edit(d);
        // Offline: the edits wait on the device.
        if (rnd(3) === 0) return d.settle();
        await d.sync().catch(expectOffline);
        if (rnd(3) === 0) {
          const limits = rnd(2) ? { pruneRequests: 1, chunks: 2 } : undefined;
          await d.cleanUp({ ...(limits && { limits }) }).catch(expectOffline);
        }
      };
      const expectOffline = (e: unknown) => {
        // A stale mark of an interrupted delete keeps a chunk busy for a while.
        if (e instanceof Error && /offline|chunk_busy/.test(e.message)) return;
        if (e instanceof Error && /still missing chunks/.test(e.message))
          return;
        throw e;
      };

      for (let round = 0; round < 12; round++) {
        // All three at once, each request at its own random moment.
        await Promise.all(s.devices.map(step));
        pass([MINUTES, HOUR, DAY, LEFTOVER_CHUNK_MIN_AGE_MS][rnd(4)]!);
        chaos = false;
        const got = await rebuild(s);
        expect(hashes(got)).toEqual(
          Object.fromEntries([...truth].map(([p, f]) => [p, f.sha256])),
        );
        chaos = true;
      }

      chaos = false;
      pass(LEFTOVER_CHUNK_MIN_AGE_MS);
      for (let i = 0; i < 3; i++) {
        for (const d of s.devices) await d.sync({ scan: true });
      }
      const files = s.devices[0]!.vault.snapshot();
      for (const d of s.devices) expect(d.vault.snapshot()).toEqual(files);
      const text = Object.values(files).join("\n");
      expect(lines.filter((l) => !text.includes(`${l}\n`))).toEqual([]);
      expect(await s.devices[rnd(3)]!.cleanUp()).toMatchObject({
        kind: "done",
        left: false,
      });
      await expectOnlyLatest(s, files);
    },
  );
});

const MINUTES = 5 * 60 * 1000;

function hashes(files: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(files).map(([path, text]) => [
      path,
      new Bun.CryptoHasher("sha256").update(text).digest("hex"),
    ]),
  );
}
