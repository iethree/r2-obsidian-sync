import { expect, test } from "bun:test";
import {
  DEFAULT_SETTINGS,
  isConfigured,
  isEnrolled,
  loadSettings,
  retentionPolicy,
} from "./settings.ts";

test("defaults: config sync and padding off, 2 s / 30 s debounce", () => {
  const s = loadSettings(null);
  expect(s).toEqual({
    ...DEFAULT_SETTINGS,
    excludePatterns: [],
    vaultKeyCommitments: {},
  });
  expect(s.rotationPending).toBe(false);
  // The default object is not shared with loaded settings.
  s.vaultKeyCommitments.v = "x";
  expect(DEFAULT_SETTINGS.vaultKeyCommitments).toEqual({});
  expect(s.syncConfig).toBe(false);
  expect(s.padding).toBe(false);
  expect(s.debounceQuietMs).toBe(2000);
  expect(s.debounceMaxWaitMs).toBe(30000);
  expect(isConfigured(s)).toBe(false);
});

test("keeps valid stored values and drops wrong types", () => {
  const s = loadSettings({
    serverUrl: "https://s.test",
    deviceId: 5,
    excludePatterns: ["a", 1],
    syncConfig: "yes",
    padding: true,
    unknown: "x",
  });
  expect(s.serverUrl).toBe("https://s.test");
  expect(s.deviceId).toBe("");
  expect(s.excludePatterns).toEqual([]);
  expect(s.syncConfig).toBe(false);
  expect(s.padding).toBe(true);
  expect("unknown" in s).toBe(false);
});

test("keeps string vault key commitments only", () => {
  expect(
    loadSettings({ vaultKeyCommitments: { a: "AA", b: 1 } })
      .vaultKeyCommitments,
  ).toEqual({ a: "AA" });
  expect(
    loadSettings({ vaultKeyCommitments: ["AA"] }).vaultKeyCommitments,
  ).toEqual({});
  expect(loadSettings({ rotationPending: true }).rotationPending).toBe(true);
});

test("the highest device registry version seen: a non-negative integer", () => {
  expect(loadSettings({}).deviceRegistryVersion).toBe(0);
  expect(loadSettings({ deviceRegistryVersion: 7 }).deviceRegistryVersion).toBe(
    7,
  );
  for (const bad of [-1, 1.5, Number.NaN, "7"]) {
    expect(
      loadSettings({ deviceRegistryVersion: bad }).deviceRegistryVersion,
    ).toBe(0);
  }
});

test("clamps the debounce", () => {
  expect(
    loadSettings({ debounceQuietMs: 1, debounceMaxWaitMs: 1e12 }),
  ).toMatchObject({
    debounceQuietMs: 500,
    debounceMaxWaitMs: 600_000,
  });
  expect(
    loadSettings({ debounceQuietMs: 20_000, debounceMaxWaitMs: 5_000 }),
  ).toMatchObject({
    debounceQuietMs: 20_000,
    debounceMaxWaitMs: 20_000,
  });
  expect(loadSettings({ debounceQuietMs: Number.NaN }).debounceQuietMs).toBe(
    2000,
  );
});

test("isEnrolled and isConfigured", () => {
  const enrolled = loadSettings({
    serverUrl: "https://s",
    deviceId: "d",
    deviceToken: "t",
  });
  expect(isEnrolled(enrolled)).toBe(true);
  expect(isConfigured(enrolled)).toBe(false);
  expect(isConfigured({ ...enrolled, vaultId: "v" })).toBe(true);
});

test("retention: every version by default; checkpoints every 500 commits", () => {
  const s = loadSettings(null);
  expect(retentionPolicy(s)).toEqual({ mode: "all" });
  expect(s.checkpointInterval).toBe(500);
  expect(
    retentionPolicy(loadSettings({ retentionMode: "days", retentionDays: 7 })),
  ).toEqual({ mode: "days", days: 7 });
});

test("retention: unknown modes fall back, numbers are clamped", () => {
  const s = loadSettings({
    retentionMode: "some",
    retentionDays: 0,
    checkpointInterval: 1e9,
  });
  expect(s.retentionMode).toBe("all");
  expect(s.retentionDays).toBe(1);
  expect(s.checkpointInterval).toBe(100_000);
});
