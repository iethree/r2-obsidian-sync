import { expect, test } from "bun:test";
import { runBenchmark } from "./bench.ts";
import { detectArgon2Backend } from "./kdf.ts";

const cheap = { m: 64, t: 1, p: 1 };

test("auto names the backend it ran, and chunkRuns 0 skips the chunk benchmarks", async () => {
  const lines: string[] = [];
  const results = await runBenchmark({
    argon2Backends: ["auto", "js"],
    argon2Runs: { wasm: 2, js: 1 },
    argon2Cost: cheap,
    chunkRuns: 0,
    log: (line) => lines.push(line),
  });
  // Bun has WebAssembly, so auto picks hash-wasm.
  expect(await detectArgon2Backend()).toBe("wasm");
  expect(results.map((r) => [r.name, r.backend])).toEqual([
    ["argon2id m=64KiB t=1 p=1 (auto: wasm)", "wasm"],
    ["argon2id m=64KiB t=1 p=1 (js)", "js"],
  ]);
  for (const r of results) expect(r.ms).toBeGreaterThanOrEqual(0);
  expect(lines).toHaveLength(2);
});

test("falls back to js, and reports a blocked wasm backend as an error", async () => {
  const saved = globalThis.WebAssembly;
  // As in iOS Lockdown Mode, where WebAssembly is unavailable.
  Object.defineProperty(globalThis, "WebAssembly", {
    value: undefined,
    configurable: true,
    writable: true,
  });
  try {
    expect(await detectArgon2Backend()).toBe("js");
    const lines: string[] = [];
    const results = await runBenchmark({
      argon2Backends: ["auto", "wasm"],
      argon2Runs: 1,
      argon2Cost: cheap,
      chunkRuns: 0,
      log: (line) => lines.push(line),
    });
    expect(results[0]).toMatchObject({ backend: "js" });
    expect(results[0]!.error).toBeUndefined();
    expect(results[1]!.backend).toBe("wasm");
    expect(results[1]!.ms).toBeNaN();
    expect(results[1]!.error).toBeString();
    expect(lines[1]).toContain("failed:");
  } finally {
    Object.defineProperty(globalThis, "WebAssembly", {
      value: saved,
      configurable: true,
      writable: true,
    });
  }
});

test("chunk benchmarks report throughput", async () => {
  const results = await runBenchmark({ argon2Backends: [], chunkRuns: 1 });
  expect(results.map((r) => r.name)).toEqual([
    "encrypt 4 MiB chunk",
    "decrypt 4 MiB chunk",
    "encrypt 4 MiB chunk, padme",
    "decrypt 4 MiB chunk, padme",
  ]);
  for (const r of results) expect(r.mibPerSec).toBeGreaterThan(0);
});
