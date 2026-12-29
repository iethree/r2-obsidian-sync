import { beforeEach, describe, expect, test } from "bun:test";
import {
  CHUNK_SIZE,
  deriveVaultSubkeys,
  generateVaultKey,
  type VaultSubkeys,
} from "@privatesync/crypto";
import { SyncEngine } from "./engine.ts";
import { MemoryIndexStore } from "./index-store.ts";
import {
  describeProgress,
  formatBytes,
  isLongRun,
  ProgressMeter,
  type ProgressSnapshot,
} from "./progress.ts";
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

/** An engine whose vault and API go through `meter`, wired like main.ts. */
async function meteredDevice(deviceId: string, meter: ProgressMeter) {
  const vault = new MemoryVault(clock);
  const engine = await SyncEngine.open({
    vaultId,
    deviceId,
    keys,
    vault: meter.vault(vault),
    api: meter.api(server.client(deviceId)),
    index: new MemoryIndexStore(),
    clock,
  });
  const inflight: Promise<void>[] = [];
  vault.on((e) => {
    if (e.type === "change") inflight.push(engine.notifyChange(e.path));
  });
  const settle = async () => {
    await Promise.all(inflight.splice(0));
    await engine.idle();
  };
  return { vault, engine, settle };
}

const zero: ProgressSnapshot = {
  filesRead: 0,
  bytesRead: 0,
  filesWritten: 0,
  bytesWritten: 0,
  chunksToUpload: 0,
  chunksUploaded: 0,
  bytesUploaded: 0,
  chunksDownloaded: 0,
  bytesDownloaded: 0,
};

describe("ProgressMeter", () => {
  test("leaves out background reads", async () => {
    const meter = new ProgressMeter({ clock });
    const inner = new MemoryVault(clock);
    await inner.writeText("a.md", "a");
    const vault = meter.vault(inner);
    await vault.read("a.md", { background: true });
    expect(meter.started).toBe(false);
    await vault.read("a.md");
    expect(meter.snapshot().filesRead).toBe(1);
  });

  test("counts a first push and a first pull, one run each", async () => {
    const meterA = new ProgressMeter({ clock });
    const a = await meteredDevice("device-A0000", meterA);
    for (let i = 0; i < 30; i++) {
      await a.vault.writeText(`notes/${i}.md`, `note ${i}`);
    }
    const big = new Uint8Array(2 * CHUNK_SIZE + 100).fill(7);
    big[0] = 1; // Not three identical chunks.
    big[CHUNK_SIZE] = 2;
    await a.vault.write("big.bin", big);
    await a.settle();
    await a.engine.sync({ scan: true });

    const up = meterA.snapshot();
    expect(up.filesRead).toBe(31);
    expect(up.bytesRead).toBe(big.length + 30 * 6 + 20 * 1);
    expect(up.chunksToUpload).toBe(33);
    expect(up.chunksUploaded).toBe(33);
    expect(up.bytesUploaded).toBeGreaterThan(big.length);
    expect(up.filesWritten).toBe(0);
    expect(isLongRun(up)).toBe(true);

    // Still active: nothing to report yet.
    expect(meterA.settle(true)).toBeNull();
    expect(meterA.settle(false)).toEqual(up);
    expect(meterA.snapshot()).toEqual(zero);
    expect(meterA.settle(false)).toBeNull();

    const meterB = new ProgressMeter({ clock });
    const b = await meteredDevice("device-B0000", meterB);
    await b.engine.sync();
    await b.settle();
    const down = meterB.snapshot();
    expect(down.filesWritten).toBe(31);
    expect(down.bytesWritten).toBe(up.bytesRead);
    expect(down.chunksDownloaded).toBe(33);
    expect(down.bytesDownloaded).toBe(up.bytesUploaded);
    // The engine reads back what it wrote to spot echoes; not counted.
    expect(down.filesRead).toBe(0);
    expect(describeProgress(down).short).toBe("↓ 31 files · 8.0 MiB");
  });

  test("onChange is throttled", async () => {
    let calls = 0;
    const meter = new ProgressMeter({
      clock,
      throttleMs: 250,
      onChange: () => calls++,
    });
    const a = await meteredDevice("device-A0000", meter);
    for (let i = 0; i < 10; i++) await a.vault.writeText(`${i}.md`, "x");
    await a.settle();
    await a.engine.scan();
    expect(meter.snapshot().filesRead).toBe(10);
    expect(calls).toBe(1);
    await clock.advance(250);
    await a.engine.flush();
    expect(calls).toBe(2);
  });

  test("passes other members through to the wrapped object", async () => {
    const meter = new ProgressMeter();
    const inner = server.client("device-A0000");
    const api = meter.api(inner);
    expect(await api.latestCheckpoint(vaultId)).toBeNull();
    expect((await api.listCommits(vaultId, 0)).head).toBe(0);
  });
});

describe("describing progress", () => {
  test("isLongRun ignores small edits", () => {
    expect(isLongRun({ ...zero, filesRead: 1, chunksToUpload: 1 })).toBe(false);
    expect(isLongRun({ ...zero, filesRead: 20 })).toBe(true);
    expect(isLongRun({ ...zero, chunksToUpload: 3 })).toBe(true);
    expect(isLongRun({ ...zero, bytesRead: 8 * 1024 * 1024 })).toBe(true);
  });

  test("the short form shows the upload while it runs", () => {
    const p = {
      ...zero,
      filesRead: 1200,
      bytesRead: 300 * 1024 * 1024,
      chunksToUpload: 90,
      chunksUploaded: 12,
      bytesUploaded: 48 * 1024 * 1024,
    };
    expect(describeProgress(p)).toEqual({
      short: "↑ 12/90 · 48 MiB",
      lines: [
        "Uploaded 12 of 90 chunks (48 MiB)",
        "Checked 1,200 local files (300 MiB)",
      ],
    });
    expect(
      describeProgress({ ...p, chunksToUpload: 0, chunksUploaded: 0 }).short,
    ).toBe("1,200 files · 300 MiB");
  });

  test("formatBytes", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(2048)).toBe("2 KiB");
    expect(formatBytes(1.5 * 1024 * 1024)).toBe("1.5 MiB");
    expect(formatBytes(123 * 1024 * 1024)).toBe("123 MiB");
    expect(formatBytes(3 * 1024 ** 3)).toBe("3.00 GiB");
  });
});
