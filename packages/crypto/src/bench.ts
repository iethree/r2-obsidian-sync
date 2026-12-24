/**
 * Benchmark of Argon2id and chunk encryption. Browser-safe, so the plugin can
 * run it on a phone (plan §3.6). `bun run bench` runs it from the command line.
 */

import { randomBytes } from "./bytes.ts";
import { CHUNK_SIZE, decryptChunk, encryptChunk } from "./chunks.ts";
import {
  type Argon2Backend,
  DEFAULT_KDF_COST,
  deriveKeyFromPassphrase,
  detectArgon2Backend,
  type KdfParams,
  newKdfParams,
} from "./kdf.ts";
import { deriveVaultSubkeys, generateVaultKey } from "./keys.ts";

export interface BenchmarkResult {
  name: string;
  /** Median milliseconds per run. `NaN` if the benchmark failed. */
  ms: number;
  /** MiB/s, for throughput benchmarks. */
  mibPerSec?: number;
  /** For Argon2id: the backend that ran (`"auto"` resolved to one of these). */
  backend?: "wasm" | "js";
  /** Why the benchmark failed, for example WebAssembly being blocked. */
  error?: string;
}

export interface BenchmarkOptions {
  /**
   * Default `["wasm", "js"]`. `"auto"` runs whichever backend unlocking would
   * use on this device, and names it in the result.
   */
  argon2Backends?: Argon2Backend[];
  /** Runs per backend (the median is reported). Default 3. */
  argon2Runs?: number | Partial<Record<"wasm" | "js", number>>;
  /** Default {@link DEFAULT_KDF_COST}. */
  argon2Cost?: Pick<KdfParams, "m" | "t" | "p">;
  /** Runs per chunk benchmark. Default 5; 0 skips them. */
  chunkRuns?: number;
  log?: (line: string) => void;
}

async function median(
  runs: number,
  fn: () => unknown | Promise<unknown>,
): Promise<number> {
  const times: number[] = [];
  for (let i = 0; i < Math.max(1, runs); i++) {
    const t0 = performance.now();
    await fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)]!;
}

export async function runBenchmark(
  options: BenchmarkOptions = {},
): Promise<BenchmarkResult[]> {
  const {
    argon2Backends = ["wasm", "js"],
    argon2Runs = 3,
    argon2Cost = DEFAULT_KDF_COST,
    chunkRuns = 5,
    log = () => {},
  } = options;
  const results: BenchmarkResult[] = [];
  const record = (r: BenchmarkResult) => {
    results.push(r);
    if (r.error !== undefined) {
      log(`${r.name.padEnd(44)}    failed: ${r.error}`);
      return;
    }
    const rate =
      r.mibPerSec === undefined ? "" : `  ${r.mibPerSec.toFixed(1)} MiB/s`;
    log(`${r.name.padEnd(44)} ${r.ms.toFixed(1).padStart(9)} ms${rate}`);
  };

  const { m, t, p } = argon2Cost;
  const cost = m % 1024 === 0 ? `${m / 1024}MiB` : `${m}KiB`;
  for (const requested of argon2Backends) {
    const backend =
      requested === "auto" ? await detectArgon2Backend() : requested;
    const label = requested === "auto" ? `auto: ${backend}` : backend;
    const name = `argon2id m=${cost} t=${t} p=${p} (${label})`;
    const runs =
      typeof argon2Runs === "number" ? argon2Runs : (argon2Runs[backend] ?? 3);
    const params = newKdfParams({ m, t, p });
    try {
      const ms = await median(runs, () =>
        deriveKeyFromPassphrase(
          "correct horse battery staple",
          params,
          backend,
        ),
      );
      record({ name, ms, backend });
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      record({ name, ms: Number.NaN, backend, error });
    }
  }

  if (chunkRuns <= 0) return results;

  const keys = deriveVaultSubkeys(generateVaultKey());
  const data = randomBytes(CHUNK_SIZE);
  const mib = CHUNK_SIZE / (1024 * 1024);
  for (const padme of [false, true]) {
    const label = padme ? ", padme" : "";
    let enc = encryptChunk(keys, "bench-vault", data, { padme });
    const encMs = await median(chunkRuns, () => {
      enc = encryptChunk(keys, "bench-vault", data, { padme });
    });
    record({
      name: `encrypt 4 MiB chunk${label}`,
      ms: encMs,
      mibPerSec: (mib * 1000) / encMs,
    });
    const decMs = await median(chunkRuns, () =>
      decryptChunk(keys, "bench-vault", enc.id, enc.envelope),
    );
    record({
      name: `decrypt 4 MiB chunk${label}`,
      ms: decMs,
      mibPerSec: (mib * 1000) / decMs,
    });
  }
  return results;
}
