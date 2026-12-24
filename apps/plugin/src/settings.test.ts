import { expect, test } from "bun:test";
import {
  DEFAULT_SETTINGS,
  isConfigured,
  isEnrolled,
  loadSettings,
} from "./settings.ts";

test("defaults: config sync and padding off, 2 s / 30 s debounce", () => {
  const s = loadSettings(null);
  expect(s).toEqual({ ...DEFAULT_SETTINGS, excludePatterns: [] });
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
