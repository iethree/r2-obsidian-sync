// End-to-end sync (plan §6.7): real sync engines on simulated devices, each
// with an in-memory vault and index, against the real Worker (routes,
// AccountDO, VaultDO) in process. See ../README.md.

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import { chunkId } from "@privatesync/crypto";
import {
  ADMIN_SECRET_HEADER,
  base64UrlToBytes,
  bytesToBase64Url,
  type DeviceInfo,
  MANAGEMENT_PROOF_HEADER,
  chunkKey,
  chunksPrefix,
  GcResponse,
  routes,
} from "@privatesync/protocol";
import { ApiError } from "../../../apps/plugin/src/sync/api.ts";
import type { HttpTransport } from "../../../apps/plugin/src/sync/http-api.ts";
import {
  decodeCheckpoint,
  decodeCommit,
  sha256Hex,
} from "../../../apps/plugin/src/sync/codec.ts";
import {
  type GcOptions,
  planGc,
  runGc,
} from "../../../apps/plugin/src/sync/gc.ts";
import { ManualClock } from "../../../apps/plugin/src/sync/testing/manual-clock.ts";
import { MemoryVault } from "../../../apps/plugin/src/sync/testing/memory-vault.ts";
import {
  deriveManagementKey,
  generateDeviceKeyPair,
  generateMasterKey,
  parseRecoveryKey,
  unwrapMasterKeyWithRecoveryKey,
} from "@privatesync/crypto";
import {
  AccountClient as PluginAccountClient,
  listRemoteVaults,
  openVaultKey,
  unlockAccount,
} from "../../../apps/plugin/src/account.ts";
import {
  checkVaultKey,
  createPairingOffer,
  enrollWithPairingCode,
  prepareRotation,
  registerDeviceKey,
  revokeDevice,
  unlockWithDeviceKey,
} from "../../../apps/plugin/src/devices.ts";
import {
  RegistryRollbackError,
  UntrustedDevicesError,
} from "../../../apps/plugin/src/registry.ts";
import { decodeKeyring } from "../../../apps/plugin/src/keyring.ts";
import {
  accountClient,
  createAccount,
  createVault,
  type EnrolledDevice,
  openVault,
  type OpenVault,
  pairDevice,
} from "./account.ts";
import { Device } from "./device.ts";
import { ADMIN_SECRET, BASE_URL, InProcessWorker } from "./worker.ts";

const PASSPHRASE = "correct horse battery staple";
const VAULT_NAME = "Notes";

/** A text file with a line per number, for merges. */
const LINES = "one\ntwo\nthree\nfour\nfive\nsix\n";

const enc = (text: string) => new TextEncoder().encode(text);

let worker: InProcessWorker;
let clock: ManualClock;

beforeEach(() => {
  worker = new InProcessWorker();
  clock = new ManualClock();
});

interface Setup {
  /** The first device, enrolled with the admin secret; it created the vault. */
  a: Device;
  /** The second device, enrolled with a pairing code from `a`. */
  b: Device;
  vault: OpenVault;
}

/** Enrols a device by pairing with `existing` and opens the vault. */
async function addDevice(
  existing: EnrolledDevice,
  options: {
    files?: MemoryVault;
    checkpointInterval?: number;
    wrapTransport?: (inner: HttpTransport) => HttpTransport;
  } = {},
): Promise<Device> {
  const account = await pairDevice(worker, existing);
  const vault = await openVault(account, VAULT_NAME);
  return Device.create({ worker, account, vault, clock, ...options });
}

async function twoDevices(
  options: { checkpointInterval?: number } = {},
): Promise<Setup> {
  const first = await createAccount(worker, PASSPHRASE);
  const vault = await createVault(first, VAULT_NAME);
  const a = await Device.create({
    worker,
    account: first,
    vault,
    clock,
    ...options,
  });
  const b = await addDevice(first, options);
  return { a, b, vault };
}

/** Every commit on the server, decrypted with the vault's keys. */
async function commits({ a, vault }: Setup) {
  const { commits } = await a.api.listCommits(vault.vaultId, 0);
  return commits.map((c) => decodeCommit(vault.keys, vault.vaultId, c));
}

/** The requests a device made, as `METHOD path`, optionally filtered. */
function requestsBy(device: Device, filter: (path: string) => boolean) {
  return worker.requests
    .filter((r) => r.token === device.account.deviceToken && filter(r.path))
    .map((r) => `${r.method} ${r.path} ${r.status}`);
}

function copyPathOf(event: unknown): string {
  return (event as { copyPath: string }).copyPath;
}

/** `name (conflict <device> <yyyy-mm-dd hh.mm>).ext` */
function conflictCopyPattern(stem: string, deviceId: string, ext: string) {
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `^${escape(stem)} \\(conflict ${escape(deviceId)} \\d{4}-\\d\\d-\\d\\d \\d\\d\\.\\d\\d\\)${escape(ext)}$`,
  );
}

describe("setup", () => {
  test("enrolment, keyring and vault registry give both devices the vault's keys", async () => {
    const first = await createAccount(worker, PASSPHRASE);
    const created = await createVault(first, VAULT_NAME);
    const second = await pairDevice(worker, first);
    const opened = await openVault(second, VAULT_NAME);

    expect(second.deviceId).not.toBe(first.deviceId);
    expect(second.mk).toEqual(first.mk);
    expect(opened.vaultId).toBe(created.vaultId);
    expect(opened.keys).toEqual(created.keys);

    // A pairing code works once.
    const { code } = await createPairingOffer(first.client);
    await enrollWithPairingCode(BASE_URL, worker.transport(), code);
    await expect(
      enrollWithPairingCode(BASE_URL, worker.transport(), code),
    ).rejects.toMatchObject({ status: 401, code: "invalid_pairing_code" });
  });
});

describe("two devices", () => {
  test("edits on both devices converge, including a push that loses the race", async () => {
    const s = await twoDevices();
    const { a, b, vault } = s;

    await a.write("notes/from-a.md", "written on a");
    await b.write("notes/from-b.md", "written on b");
    await a.sync();
    // b pushes without pulling first, so VaultDO rejects its stale baseSeq.
    await b.settle();
    await b.engine.flush();
    await b.settle();
    expect(requestsBy(b, (p) => p.endsWith("/commits"))).toEqual([
      `POST ${routes.commits(vault.vaultId)} 409`,
      `POST ${routes.commits(vault.vaultId)} 201`,
    ]);
    await a.sync();

    const both = {
      "notes/from-a.md": "written on a",
      "notes/from-b.md": "written on b",
    };
    expect(a.vault.snapshot()).toEqual(both);
    expect(b.vault.snapshot()).toEqual(both);

    // More edits on each side, each to the other's file.
    await a.write("notes/from-b.md", "a edited b's note");
    await a.sync();
    await b.vault.delete("notes/from-a.md");
    await b.write("notes/new.md", "new on b");
    await b.sync();
    await a.sync();
    const after = {
      "notes/from-b.md": "a edited b's note",
      "notes/new.md": "new on b",
    };
    expect(a.vault.snapshot()).toEqual(after);
    expect(b.vault.snapshot()).toEqual(after);
    expect(a.engine.lastSeq).toBe(await worker.head(vault.vaultId));
    expect(b.engine.lastSeq).toBe(await worker.head(vault.vaultId));
    expect(a.engine.pendingPaths).toEqual([]);
    expect(b.engine.pendingPaths).toEqual([]);

    expect(
      (await commits(s)).map((c) => [c.deviceId, c.changes.length]),
    ).toEqual([
      [a.id, 1],
      [b.id, 1],
      [a.id, 1],
      [b.id, 2],
    ]);

    // The server holds only ciphertext: no path or content in R2 or commits.
    const { commits: stored } = await a.api.listCommits(vault.vaultId, 0);
    const blobs = [
      ...[...worker.bucket.objects.values()].map((o) => o.bytes),
      ...stored.map((c) => base64UrlToBytes(c.payload)),
    ];
    expect(blobs.length).toBeGreaterThan(stored.length);
    const text = blobs.map((b) => new TextDecoder().decode(b)).join("\n");
    for (const secret of ["notes/", "written on", "edited", VAULT_NAME]) {
      expect(text).not.toContain(secret);
    }
  });

  test("a text conflict merges on both devices", async () => {
    const { a, b } = await twoDevices();
    await a.write("note.md", LINES);
    await a.sync();
    await b.sync();

    await a.write("note.md", LINES.replace("one", "ONE (a)"));
    await a.sync();
    await b.write("note.md", LINES.replace("five", "FIVE (b)"));
    await b.sync();
    await a.sync();

    const merged = LINES.replace("one", "ONE (a)").replace("five", "FIVE (b)");
    expect(b.conflicts()).toEqual([
      { type: "conflict", kind: "merged", path: "note.md", deviceId: a.id },
    ]);
    expect(a.conflicts()).toEqual([]);
    expect(b.vault.snapshot()).toEqual({ "note.md": merged });
    expect(a.vault.snapshot()).toEqual({ "note.md": merged });
  });

  test("many notes arrive in batches; a lost chunk fails only its note (card #34)", async () => {
    const first = await createAccount(worker, PASSPHRASE);
    const vault = await createVault(first, VAULT_NAME);
    const a = await Device.create({ worker, account: first, vault, clock });
    for (let i = 0; i < 200; i++) await a.write(`n/${i}.md`, `note ${i}`);
    await a.vault.write("photo.png", new Uint8Array(300 * 1024).fill(7));
    await a.sync();

    // Answers take a moment, as over a network.
    const wrapTransport = (inner: HttpTransport): HttpTransport => {
      return async (req) => {
        await new Promise((r) => setTimeout(r, 10));
        return inner(req);
      };
    };
    const b = await addDevice(first, { wrapTransport });
    const lost = chunkKey(
      vault.vaultId,
      a.engine.record("n/77.md")!.syncedChunks[0]!,
    );
    const object = worker.bucket.objects.get(lost)!;
    worker.bucket.objects.delete(lost);
    for (let i = 0; i < 2; i++) {
      await expect(b.engine.pull()).rejects.toMatchObject({
        status: 404,
        code: "not_found",
      });
    }
    const { "n/77.md": _, ...rest } = a.vault.snapshot();
    expect(b.vault.snapshot()).toEqual(rest);
    worker.bucket.objects.set(lost, object);
    await b.sync();
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());

    const chunkRequests = requestsBy(b, (p) => p.includes("/chunks/"));
    const batch = `POST ${routes.chunkBatch(vault.vaultId)} 200`;
    expect(chunkRequests).toContain(batch);
    expect(chunkRequests.length).toBeLessThan(25);
    // The photo is too big to share a request.
    const photo = a.engine.record("photo.png")!.syncedChunks[0]!;
    expect(chunkRequests).toContain(
      `GET ${routes.chunk(vault.vaultId, photo)} 200`,
    );
    // An unknown vault does not look like a Worker without the route.
    await expect(
      b.api.getChunks("vault_unknown", ["a".repeat(52)]),
    ).rejects.toMatchObject({ status: 404, code: "vault_not_found" });
  });

  test("a new plugin syncs with a Worker that has no batch route", async () => {
    const first = await createAccount(worker, PASSPHRASE);
    const vault = await createVault(first, VAULT_NAME);
    const a = await Device.create({ worker, account: first, vault, clock });
    for (let i = 0; i < 60; i++) await a.write(`n/${i}.md`, `note ${i}`);
    await a.sync();
    let refused = 0;
    const b = await addDevice(first, {
      wrapTransport: (inner) => async (req) => {
        await new Promise((r) => setTimeout(r, 5));
        if (!req.url.endsWith("/chunks/batch")) return inner(req);
        // The old router: `chunks/:id` has GET and PUT, but no POST. Asking
        // the real one for a method it lacks gives the same answer.
        refused++;
        return inner({ ...req, method: "DELETE" });
      },
    });
    await b.sync();
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
    expect(refused).toBeGreaterThan(0);
    expect(requestsBy(b, (p) => p.endsWith("/batch"))).toEqual(
      Array(refused).fill(`DELETE ${routes.chunkBatch(vault.vaultId)} 405`),
    );
    const before = refused;
    for (let i = 0; i < 20; i++) await a.write(`m/${i}.md`, `more ${i}`);
    await a.sync();
    await b.sync();
    expect(b.vault.snapshot()).toEqual(a.vault.snapshot());
    expect(refused).toBe(before);
  });

  test("a save during a download is kept, not overwritten (card #24)", async () => {
    const first = await createAccount(worker, PASSPHRASE);
    const vault = await createVault(first, VAULT_NAME);
    const a = await Device.create({ worker, account: first, vault, clock });
    // b's chunk downloads wait while `gate` is set.
    let gate: Promise<void> | null = null;
    let release = () => {};
    let started = () => {};
    const downloadStarted = new Promise<void>((r) => (started = r));
    const b = await addDevice(first, {
      wrapTransport: (inner) => async (req) => {
        if (gate && req.method === "GET" && req.url.includes("/chunks/")) {
          const g = gate;
          gate = null;
          started();
          await g;
        }
        return inner(req);
      },
    });
    await a.write("note.md", LINES);
    await a.sync();
    await b.sync();

    const fromA = LINES.replace("three", "three (a)");
    const fromB = LINES.replace("three", "three (b)");
    await a.write("note.md", fromA);
    await a.sync();

    gate = new Promise<void>((r) => (release = r));
    const pulling = b.engine.pull();
    await downloadStarted;
    await b.write("note.md", fromB);
    release();
    await pulling;
    await b.sync({ scan: true });
    await a.sync();

    expect(b.vault.text("note.md")).toBe(fromB);
    const [conflict, ...rest] = b.conflicts();
    expect(rest).toEqual([]);
    expect(conflict).toMatchObject({ kind: "both-modified", path: "note.md" });
    expect(b.vault.text(copyPathOf(conflict))).toBe(fromA);
    expect(a.vault.snapshot()).toEqual(b.vault.snapshot());
    const puts = (await commits({ a, b, vault })).flatMap((c) =>
      c.changes.flatMap((ch) => (ch.op === "put" ? [ch.sha256] : [])),
    );
    expect(puts).toContain(sha256Hex(enc(fromB)));
  });

  test("a binary conflict keeps both versions on both devices", async () => {
    const { a, b } = await twoDevices();
    const base = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
    const fromA = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0xaa, 2, 3]);
    const fromB = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 0xbb, 3]);
    await a.vault.write("img/photo.png", base);
    await a.sync();
    await b.sync();

    await a.vault.write("img/photo.png", fromA);
    await a.sync();
    await b.vault.write("img/photo.png", fromB);
    await b.sync();
    await a.sync();

    const [event] = b.conflicts();
    expect(event).toMatchObject({
      kind: "both-modified",
      path: "img/photo.png",
      deviceId: a.id,
    });
    const copyPath = copyPathOf(event);
    expect(copyPath).toMatch(conflictCopyPattern("img/photo", a.id, ".png"));
    for (const device of [a, b]) {
      expect(await device.vault.list()).toEqual([copyPath, "img/photo.png"]);
      expect(await device.vault.read("img/photo.png")).toEqual(fromB);
      expect(await device.vault.read(copyPath)).toEqual(fromA);
    }
  });

  test("a rename chain arrives as one rename and an edit", async () => {
    const s = await twoDevices();
    const { a, b } = s;
    await a.write("a.md", "v1");
    await a.sync();
    await b.sync();

    await a.vault.rename("a.md", "b.md");
    await a.vault.rename("b.md", "folder/c.md");
    await a.write("folder/c.md", "v2");
    await a.sync();
    await b.sync();
    expect(b.vault.snapshot()).toEqual({ "folder/c.md": "v2" });

    // And back the other way, from b.
    await b.vault.rename("folder/c.md", "d.md");
    await b.vault.rename("d.md", "e.md");
    await b.sync();
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "e.md": "v2" });

    expect(
      (await commits(s)).map((c) =>
        c.changes.map((ch) =>
          ch.op === "rename"
            ? `rename ${ch.from} → ${ch.to}`
            : `${ch.op} ${ch.path}`,
        ),
      ),
    ).toEqual([
      ["put a.md"],
      ["rename a.md → folder/c.md", "put folder/c.md"],
      ["rename folder/c.md → e.md"],
    ]);
  });

  test("a rename chain on one device carries the other device's edit along", async () => {
    const { a, b } = await twoDevices();
    await a.write("draft.md", LINES);
    await a.sync();
    await b.sync();

    await a.vault.rename("draft.md", "wip.md");
    await a.vault.rename("wip.md", "done/final.md");
    await a.sync();
    await b.write("draft.md", LINES.replace("three", "THREE (b)"));
    await b.sync();
    await a.sync();

    const expected = { "done/final.md": LINES.replace("three", "THREE (b)") };
    expect(b.vault.snapshot()).toEqual(expected);
    expect(a.vault.snapshot()).toEqual(expected);
    expect(a.conflicts()).toEqual([]);
    expect(b.conflicts()).toEqual([]);
  });

  test("a deleted file against a modified one: the modify wins either way", async () => {
    const { a, b } = await twoDevices();
    await a.write("deleted-on-a.md", "base 1");
    await a.write("deleted-on-b.md", "base 2");
    await a.sync();
    await b.sync();

    await a.vault.delete("deleted-on-a.md");
    await a.write("deleted-on-b.md", "a edited this");
    await a.sync();
    await b.write("deleted-on-a.md", "b edited this");
    await b.vault.delete("deleted-on-b.md");
    await b.sync();
    await a.sync();

    expect(b.conflicts()).toEqual([
      expect.objectContaining({
        kind: "delete-vs-modify",
        path: "deleted-on-a.md",
        kept: "local",
      }),
      expect.objectContaining({
        kind: "delete-vs-modify",
        path: "deleted-on-b.md",
        kept: "remote",
      }),
    ]);
    const expected = {
      "deleted-on-a.md": "b edited this",
      "deleted-on-b.md": "a edited this",
    };
    expect(b.vault.snapshot()).toEqual(expected);
    expect(a.vault.snapshot()).toEqual(expected);
  });
});

describe("a fresh device", () => {
  test("starts from the latest checkpoint after GC pruned the log before it", async () => {
    // The engine writes a checkpoint every 5 commits.
    const s = await twoDevices({ checkpointInterval: 5 });
    const { a, vault } = s;
    for (let i = 0; i < 4; i++) {
      await a.write(`n${i}.md`, `note ${i}`);
      await a.sync();
    }
    await a.vault.delete("n0.md");
    await a.vault.rename("n1.md", "renamed.md");
    await a.sync();

    const seq = await worker.head(vault.vaultId);
    expect(seq).toBe(5);
    expect(a.events).toContainEqual({ type: "checkpoint", seq });
    expect(
      worker.requests
        .filter((r) => r.method === "PUT" && r.path.includes("/checkpoints/"))
        .map((r) => `${r.path} ${r.status}`),
    ).toEqual([`${routes.checkpoint(vault.vaultId, seq)} 201`]);

    // Prune every commit before the checkpoint, so only it can rebuild them.
    const gc = await worker.fetch(
      new Request(BASE_URL + routes.gc(vault.vaultId), {
        method: "POST",
        headers: {
          Authorization: `Bearer ${a.account.deviceToken}`,
          [ADMIN_SECRET_HEADER]: ADMIN_SECRET,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ pruneBefore: seq }),
      }),
    );
    expect(gc.status).toBe(200);
    expect(GcResponse.parse(await gc.json()).prunedCommits).toBe(seq - 1);

    await a.write("after.md", "after the checkpoint");
    await a.write("n2.md", "edited after the checkpoint");
    await a.sync();

    // The new device already has one file, with other content.
    const files2 = new MemoryVault(clock);
    await files2.writeText("n3.md", "local version");
    const c = await addDevice(a.account, { files: files2 });
    await c.sync({ scan: true });

    expect(
      requestsBy(
        c,
        (p) => p.includes("/checkpoints") || p.includes("/commits"),
      ),
    ).toEqual([
      `GET ${routes.latestCheckpoint(vault.vaultId)} 200`,
      `GET ${routes.checkpoint(vault.vaultId, seq)} 200`,
      `GET ${routes.commits(vault.vaultId)}?after=${seq} 200`,
      `POST ${routes.commits(vault.vaultId)} 201`,
    ]);
    const copyPath = copyPathOf(c.conflicts()[0]);
    expect(copyPath).toMatch(conflictCopyPattern("n3", "remote", ".md"));
    const expected = {
      "after.md": "after the checkpoint",
      "n2.md": "edited after the checkpoint",
      "n3.md": "local version",
      [copyPath]: "note 3",
      "renamed.md": "note 1",
    };
    expect(c.vault.snapshot()).toEqual(expected);

    // The fresh device's index is good enough to keep syncing with.
    await c.write("renamed.md", "edited on c");
    await c.sync();
    await a.sync();
    await s.b.sync();
    const final = { ...expected, "renamed.md": "edited on c" };
    expect(a.vault.snapshot()).toEqual(final);
    expect(s.b.vault.snapshot()).toEqual(final);
    expect(c.engine.record("renamed.md")?.syncedSha256).toBe(
      sha256Hex(enc("edited on c")),
    );
  });
});

describe("retention and GC", () => {
  const DAY = 24 * 60 * 60 * 1000;

  afterEach(() => {
    setSystemTime();
  });

  function gcOptions({ a, vault }: Setup): GcOptions {
    return { api: a.api, keys: vault.keys, vaultId: vault.vaultId };
  }

  /** Chunk object keys in the bucket. */
  function storedChunks(vaultId: string): Set<string> {
    const prefix = chunksPrefix(vaultId);
    return new Set(
      [...worker.bucket.objects.keys()].filter((k) => k.startsWith(prefix)),
    );
  }

  /** Every chunk key the stored commits and checkpoints reference. */
  async function referencedChunks({ a, vault }: Setup): Promise<Set<string>> {
    const { vaultId, keys } = vault;
    const ids = new Set<string>();
    const checkpoints = await a.api.listCheckpoints(vaultId);
    for (const info of checkpoints) {
      const cp = decodeCheckpoint(
        keys,
        vaultId,
        info.seq,
        await a.api.getCheckpoint(vaultId, info.seq),
      );
      for (const f of Object.values(cp.files))
        f.chunks.forEach((id) => ids.add(id));
    }
    const after = checkpoints[0]?.seq ?? 0;
    const { commits } = await a.api.listCommits(vaultId, after);
    for (const stored of commits) {
      for (const c of decodeCommit(keys, vaultId, stored).changes) {
        if (c.op === "put") c.chunks.forEach((id) => ids.add(id));
      }
    }
    return new Set([...ids].map((id) => chunkKey(vaultId, id)));
  }

  test("a lagging device gets 410 after GC and recovers from the engine's checkpoint", async () => {
    const s = await twoDevices({ checkpointInterval: 3 });
    const { a, b, vault } = s;
    await a.write("doc.md", "v0");
    await a.write("old.md", "old");
    await a.sync();
    await b.sync();
    expect(b.engine.lastSeq).toBe(1);
    for (let i = 1; i <= 4; i++) {
      await a.write("doc.md", `v${i}`);
      await a.sync();
    }
    await a.vault.delete("old.md");
    await a.write("new.md", "new");
    await a.sync();
    // The engine wrote checkpoints at 3 and 6 on its own.
    expect(
      (await a.api.listCheckpoints(vault.vaultId)).map((c) => c.seq),
    ).toEqual([3, 6]);

    // b edits while it is behind.
    await b.write("mine.md", "offline on b");
    await b.settle();

    // Keep nothing older than a day: prune up to the checkpoint at the head.
    const plan = await planGc(
      gcOptions(s),
      { mode: "days", days: 1 },
      Date.now() + 2 * DAY,
    );
    expect(plan.pruneBefore).toBe(6);
    expect(plan.checkpoint).toBeNull(); // the engine's checkpoint is used
    expect(await runGc(gcOptions(s), plan, ADMIN_SECRET)).toEqual({
      deleted: plan.chunksToDelete.length,
      kept: 0,
      prunedCommits: 5,
      prunedCheckpoints: 1,
    });

    const before = worker.requests.length;
    await b.sync();
    const { vaultId } = vault;
    expect(
      worker.requests
        .slice(before)
        .filter((r) => r.token === b.account.deviceToken)
        .map((r) => `${r.method} ${r.path} ${r.status}`)
        .filter((r) => r.includes("/checkpoints") || r.includes("/commits")),
    ).toEqual([
      `GET ${routes.commits(vaultId)}?after=1 410`,
      `GET ${routes.latestCheckpoint(vaultId)} 200`,
      `GET ${routes.checkpoint(vaultId, 6)} 200`,
      `GET ${routes.commits(vaultId)}?after=6 200`,
      `POST ${routes.commits(vaultId)} 201`,
      // b's checkpoint writer finds the one at 6 and writes nothing.
      `GET ${routes.latestCheckpoint(vaultId)} 200`,
    ]);
    expect(b.events).toContainEqual({ type: "reloaded", seq: 6, fromSeq: 1 });
    const expected = {
      "doc.md": "v4",
      "mine.md": "offline on b",
      "new.md": "new",
    };
    expect(b.vault.snapshot()).toEqual(expected);
    await a.sync();
    expect(a.vault.snapshot()).toEqual(expected);
  });

  test("GC between a device's missing check and its commit: the device uploads the chunk again", async () => {
    const t0 = Date.UTC(2026, 0, 5, 9);
    setSystemTime(t0);
    const s = await twoDevices({ checkpointInterval: 0 });
    const { a, b, vault } = s;
    const { vaultId } = vault;
    await a.write("old.md", "shared text");
    await a.sync();
    await a.vault.delete("old.md");
    await a.sync();
    await b.sync();
    const shared = chunkId(vault.keys.id, enc("shared text"));
    setSystemTime(t0 + 10 * DAY);

    // b writes the same bytes again. Its missing check finds the chunk, so
    // it skips the upload. Just as its commit arrives, GC (which read the
    // whole log) deletes that chunk, since no retained version uses it.
    await b.write("again.md", "shared text");
    await b.settle();
    let gcResult: GcResponse | undefined;
    worker.beforeFetch = async (request) => {
      const fromB =
        request.headers.get("Authorization") ===
        `Bearer ${b.account.deviceToken}`;
      if (gcResult || !fromB || request.method !== "POST") return;
      if (new URL(request.url).pathname !== routes.commits(vaultId)) return;
      const plan = await planGc(
        gcOptions(s),
        { mode: "days", days: 1 },
        Date.now(),
      );
      expect(plan.chunksToDelete).toEqual([shared]);
      gcResult = await runGc(gcOptions(s), plan, ADMIN_SECRET);
    };
    const before = worker.requests.length;
    await b.sync();
    worker.beforeFetch = undefined;

    expect(gcResult).toEqual({
      deleted: 1,
      kept: 0,
      prunedCommits: 1,
      prunedCheckpoints: 0,
    });
    // The commit was refused instead of pointing at a deleted chunk; b
    // uploaded the chunk again and the retry landed.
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
      `PUT ${routes.chunk(vaultId, shared)} 201`,
      `POST ${routes.commits(vaultId)} 201`,
    ]);
    expect(b.events.filter((e) => e.type === "error")).toEqual([]);
    expect(storedChunks(vaultId).has(chunkKey(vaultId, shared))).toBe(true);
    for (const key of await referencedChunks(s)) {
      expect(storedChunks(vaultId).has(key)).toBe(true);
    }

    // Every device, including a fresh one, can read the file.
    await a.sync();
    expect(a.vault.snapshot()).toEqual({ "again.md": "shared text" });
    const c = await addDevice(a.account);
    await c.sync();
    expect(c.vault.snapshot()).toEqual({ "again.md": "shared text" });
  });

  test("GC deletes only the chunks no retained version uses", async () => {
    const t0 = Date.UTC(2026, 0, 5, 9);
    setSystemTime(t0);
    const s = await twoDevices({ checkpointInterval: 0 });
    const { a, b, vault } = s;
    const { vaultId } = vault;
    await a.write("diary.md", "monday");
    await a.write("template.md", "shared text");
    await a.sync();
    setSystemTime(t0 + DAY);
    await a.write("diary.md", "tuesday");
    await a.sync();
    setSystemTime(t0 + 2 * DAY);
    await b.sync();
    // Same bytes as template.md: the push reuses the stored chunk.
    await b.write("copy.md", "shared text");
    await b.vault.rename("template.md", "archive/template.md");
    await b.sync();
    setSystemTime(t0 + 10 * DAY);
    await a.sync();
    await a.write("diary.md", "wednesday");
    await a.sync();

    // Keep five days: commit 4 and the vault as it was after commit 3.
    const plan = await planGc(
      gcOptions(s),
      { mode: "days", days: 5 },
      t0 + 12 * DAY,
    );
    expect(plan.pruneBefore).toBe(3);
    const monday = chunkId(vault.keys.id, enc("monday"));
    expect(plan.chunksToDelete).toEqual([monday]);

    const before = storedChunks(vaultId);
    expect(before.size).toBe(4);
    await runGc(gcOptions(s), plan, ADMIN_SECRET);
    const after = storedChunks(vaultId);
    expect([...before].filter((k) => !after.has(k))).toEqual([
      chunkKey(vaultId, monday),
    ]);
    for (const key of await referencedChunks(s)) {
      expect(after.has(key)).toBe(true);
    }

    // A fresh device starts from the cutoff checkpoint and syncs; so do both
    // devices that were there.
    const c = await addDevice(a.account);
    await c.sync({ scan: true });
    const expected = {
      "archive/template.md": "shared text",
      "copy.md": "shared text",
      "diary.md": "wednesday",
    };
    expect(c.vault.snapshot()).toEqual(expected);
    await c.write("diary.md", "thursday");
    await c.sync();
    await a.sync();
    await b.sync();
    const final = { ...expected, "diary.md": "thursday" };
    expect(a.vault.snapshot()).toEqual(final);
    expect(b.vault.snapshot()).toEqual(final);
  });
});

describe("a revoked device", () => {
  test("is rejected by every route, and keeps its unsynced changes", async () => {
    const { a, b, vault } = await twoDevices();
    await a.write("shared.md", "shared");
    await a.sync();
    await b.sync();
    const unused = await createPairingOffer(b.account.client);

    await revokeDevice(a.account.client, a.account.mk, b.id, a.account.tracker);

    await b.write("offline.md", "written after revocation");
    const pushed = b.sync();
    await expect(pushed).rejects.toBeInstanceOf(ApiError);
    await expect(pushed).rejects.toMatchObject({
      status: 401,
      code: "invalid_token",
    });

    expect(b.engine.pendingPaths).toEqual(["offline.md"]);
    expect(b.vault.snapshot()).toEqual({
      "offline.md": "written after revocation",
      "shared.md": "shared",
    });

    const rejected = { status: 401, code: "invalid_token" };
    await expect(b.account.client.getKeyring()).rejects.toMatchObject(rejected);
    await expect(b.account.client.listVaults()).rejects.toMatchObject(rejected);
    await expect(b.account.client.createPairingCode()).rejects.toMatchObject(
      rejected,
    );
    await expect(
      b.api.getChunk(vault.vaultId, "a".repeat(52)),
    ).rejects.toMatchObject(rejected);
    // Its wrap is gone, and so are the pairing codes it minted.
    expect(await a.account.client.getDevice(b.id)).toBeNull();
    await expect(
      enrollWithPairingCode(BASE_URL, worker.transport(), unused.code),
    ).rejects.toMatchObject({ status: 401, code: "invalid_pairing_code" });

    // The other device carries on.
    const head = await worker.head(vault.vaultId);
    await a.write("shared.md", "still syncing");
    await a.sync();
    expect(await worker.head(vault.vaultId)).toBe(head + 1);
    expect(a.vault.snapshot()).toEqual({ "shared.md": "still syncing" });
  });
});

describe("pairing, revocation and master key rotation", () => {
  test("a paired device needs no passphrase; after a revocation the key rotates without re-encrypting anything", async () => {
    const first = await createAccount(worker, PASSPHRASE);
    const vault = await createVault(first, VAULT_NAME);
    const a = await Device.create({ worker, account: first, vault, clock });

    // Pairing: b and c get MK from a, with no passphrase.
    const pairedB = await pairDevice(worker, first);
    expect(pairedB.fingerprint).toMatch(/^[A-Z2-7]{4}-[A-Z2-7]{4}$/);
    expect(pairedB.mk).toEqual(first.mk);
    const b = await Device.create({
      worker,
      account: pairedB,
      vault: await openVault(pairedB, VAULT_NAME),
      clock,
    });
    const c = await addDevice(first);
    expect(
      requestsBy(b, (p) => p.startsWith("/v1/keyring")).length +
        requestsBy(c, (p) => p.startsWith("/v1/keyring")).length,
    ).toBe(0);
    const devices = await first.client.listDevices();
    expect(devices.map((d) => [d.deviceId, d.pairedBy, d.hasWrap])).toEqual([
      [a.id, null, true],
      [b.id, a.id, true],
      [c.id, a.id, true],
    ]);

    await a.write("notes.md", "before");
    await a.sync();
    await b.sync();
    await c.sync();
    expect(c.vault.snapshot()).toEqual({ "notes.md": "before" });

    // What a device stored when it got the vault key from a source the
    // server cannot forge.
    const commitment = checkVaultKey(
      openVaultKey(first.mk, (await first.client.listVaults())[0]!),
      undefined,
      "trusted",
    );
    const objectsBefore = [...worker.bucket.objects.keys()].sort();
    const headBefore = await worker.head(vault.vaultId);

    // Revocation: c leaves the registry, and its token and wrap go at once.
    await revokeDevice(first.client, first.mk, c.id, first.tracker);
    await expect(c.account.client.listVaults()).rejects.toMatchObject({
      status: 401,
    });

    // The rotate route refuses stale requests with a reason.
    const { version, keyring } = await first.client.getKeyring();
    const stale = {
      expectedVersion: version,
      keyring: keyring!,
      managementKey: bytesToBase64Url(deriveManagementKey(generateMasterKey())),
      devices: [],
      vaults: [],
    };
    for (const [request, code] of [
      [{ ...stale, expectedVersion: version - 1 }, "version_mismatch"],
      [stale, "devices_mismatch"],
    ] as const) {
      expect(
        await first.client.rotateKeyring(
          request,
          deriveManagementKey(first.mk),
        ),
      ).toEqual({ ok: false, code });
    }

    // Rotation, while another device pairs and then another vault appears:
    // its first two attempts get 409 (after the two refused above) and are
    // rebuilt from fresh lists.
    const transport = worker.transport();
    let attempt = 0;
    const racing = new PluginAccountClient(
      BASE_URL,
      async (req) => {
        if (req.url.endsWith("/v1/keyring/rotate")) {
          attempt++;
          if (attempt === 1) await pairDevice(worker, first);
          if (attempt === 2) await createVault(pairedB, "Late");
        }
        return transport(req);
      },
      first.deviceToken,
    );
    const prepared = await prepareRotation(
      racing,
      PASSPHRASE,
      { kind: "new" },
      first.tracker,
    );
    const result = await prepared.commit();
    expect(
      worker.requests
        .filter((r) => r.path === "/v1/keyring/rotate")
        .map((r) => r.status),
    ).toEqual([409, 409, 409, 409, 200]);
    expect(result.devices).toBe(3); // a, b and the device paired meanwhile
    expect(result.vaults).toHaveLength(2);

    // Every remaining device, the passphrase and the new recovery key open
    // the new MK.
    for (const d of [first, pairedB]) {
      expect(await unlockWithDeviceKey(d.client, d.deviceId, d.seed)).toEqual(
        result.mk,
      );
    }
    expect(await unlockAccount(first.client, PASSPHRASE)).toEqual(result.mk);
    const rotated = decodeKeyring((await first.client.getKeyring()).keyring);
    expect(
      unwrapMasterKeyWithRecoveryKey(
        rotated.recoveryWrappedMK!,
        parseRecoveryKey(prepared.newRecoveryKey!),
      ),
    ).toEqual(result.mk);
    expect(() =>
      unwrapMasterKeyWithRecoveryKey(
        rotated.recoveryWrappedMK!,
        parseRecoveryKey(first.recoveryKey),
      ),
    ).toThrow();

    // The revoked device's MK opens none of the rewrapped vault keys.
    expect(await listRemoteVaults(first.client, c.account.mk)).toEqual([]);

    // Vault keys did not change: the commitment still matches, nothing in R2
    // or the commit log was rewritten, and syncing carries on.
    const record = (await first.client.listVaults()).find(
      (r) => r.vaultId === vault.vaultId,
    )!;
    const vk = openVaultKey(result.mk, record);
    expect(checkVaultKey(vk, commitment, "device-wrap")).toBe(commitment);
    expect(
      (await openVault({ ...pairedB, mk: result.mk }, VAULT_NAME)).keys,
    ).toEqual(vault.keys);
    expect([...worker.bucket.objects.keys()].sort()).toEqual(objectsBefore);
    expect(await worker.head(vault.vaultId)).toBe(headBefore);
    await a.write("notes.md", "after");
    await a.sync();
    await b.sync();
    expect(b.vault.snapshot()).toEqual({ "notes.md": "after" });
  });
});

describe("a compromised Worker or a stolen device token", () => {
  test("cannot add a recipient to a rotation, roll back the registry, or manage devices", async () => {
    const first = await createAccount(worker, PASSPHRASE);
    const vault = await createVault(first, VAULT_NAME);
    const a = await Device.create({ worker, account: first, vault, clock });
    const b = await addDevice(first);
    await a.write("notes.md", "secret");
    await a.sync();
    await b.sync();
    const transport = worker.transport();
    const rotations = () =>
      worker.requests.filter((r) => r.path === "/v1/keyring/rotate").length;

    // A stolen token (b's data.json) alone: every sensitive route refuses
    // it, whether it sends no proof (as an old plugin would) or a guess.
    const thief = b.account.deviceToken;
    const forged = {
      v: 1,
      deviceId: a.id,
      xwingPublicKey: bytesToBase64Url(generateDeviceKeyPair().publicKey),
      kemCiphertext: "AAAA",
      wrappedMK: "AAAA",
    };
    for (const [method, path, body] of [
      ["PUT", routes.device(a.id), forged],
      ["DELETE", routes.device(a.id), undefined],
      [
        "PUT",
        routes.keyring(),
        {
          expectedVersion: 1,
          keyring: (await first.client.getKeyring()).keyring,
        },
      ],
    ] as const) {
      const res = await worker.fetch(
        new Request(BASE_URL + path, {
          method,
          headers: { Authorization: `Bearer ${thief}` },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({
        error: { code: "management_proof_required" },
      });
    }
    const guess = deriveManagementKey(generateMasterKey());
    await expect(
      b.account.client.deleteDevice(a.id, guess),
    ).rejects.toMatchObject({ status: 403, code: "invalid_management_proof" });

    // A genuine proof works once: replaying a's request is refused.
    let captured: Request | undefined;
    worker.beforeFetch = async (req) => {
      if (req.method === "PUT" && req.url.includes("/v1/devices/")) {
        captured ??= req.clone() as typeof req;
      }
    };
    await registerDeviceKey(first.client, first.deviceId, first.mk, first.seed);
    worker.beforeFetch = undefined;
    expect(captured!.headers.get(MANAGEMENT_PROOF_HEADER)).toBeTruthy();
    const replay = await worker.fetch(captured!);
    expect(replay.status).toBe(403);
    expect(await replay.json()).toMatchObject({
      error: { code: "management_proof_replayed" },
    });

    // A compromised Worker lists a device of its own, with a wrap, during a
    // rotation. The client refuses before sending anything.
    const attacker = generateDeviceKeyPair();
    const lying = new PluginAccountClient(
      BASE_URL,
      async (req) => {
        const res = await transport(req);
        if (req.method !== "GET" || !req.url.endsWith("/v1/devices")) {
          return res;
        }
        const body = JSON.parse(new TextDecoder().decode(res.body));
        body.devices.push({
          deviceId: "device-attacker",
          enrolledVia: "pairing",
          createdAt: Date.now(),
          pairedBy: first.deviceId,
          xwingPublicKey: bytesToBase64Url(attacker.publicKey),
          keyProof: null,
          hasWrap: true,
        } satisfies DeviceInfo);
        return { ...res, body: new TextEncoder().encode(JSON.stringify(body)) };
      },
      first.deviceToken,
    );
    const before = rotations();
    const refused = (
      await prepareRotation(lying, PASSPHRASE, { kind: "new" }, first.tracker)
    ).commit();
    await expect(refused).rejects.toBeInstanceOf(UntrustedDevicesError);
    await expect(refused).rejects.toMatchObject({
      deviceIds: ["device-attacker"],
    });
    expect(rotations()).toBe(before);

    // A device is paired and then revoked. The Worker serves the keyring
    // from before the revocation, whose registry still lists it, to a device
    // that has seen the newer one.
    const c = await pairDevice(worker, first);
    const old = await first.client.getKeyring();
    await revokeDevice(first.client, first.mk, c.deviceId, first.tracker);
    const rolledBack = new PluginAccountClient(
      BASE_URL,
      async (req) => {
        if (req.method === "GET" && req.url.endsWith("/v1/keyring")) {
          return {
            status: 200,
            body: new TextEncoder().encode(
              JSON.stringify({ ...old, managementKeySet: true }),
            ),
          };
        }
        return transport(req);
      },
      first.deviceToken,
    );
    await expect(
      prepareRotation(rolledBack, PASSPHRASE, { kind: "new" }, first.tracker),
    ).rejects.toBeInstanceOf(RegistryRollbackError);
    expect(rotations()).toBe(before);

    // Through the honest Worker, the rotation reaches exactly a and b, and
    // syncing carries on.
    const result = await (
      await prepareRotation(
        first.client,
        PASSPHRASE,
        { kind: "new" },
        first.tracker,
      )
    ).commit();
    expect(result.devices).toBe(2);
    expect(
      await unlockWithDeviceKey(b.account.client, b.id, b.account.seed),
    ).toEqual(result.mk);
    await a.write("notes.md", "after");
    await a.sync();
    await b.sync();
    expect(b.vault.snapshot()).toEqual({ "notes.md": "after" });
  });
});
