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
  newKdfParams,
} from "./kdf.ts";
import { deriveVaultSubkeys, generateVaultKey } from "./keys.ts";

export interface BenchmarkResult {
  name: string;
  /** Median milliseconds per run. */
  ms: number;
  /** MiB/s, for throughput benchmarks. */
  mibPerSec?: number;
}

export interface BenchmarkOptions {
  argon2Backends?: Argon2Backend[];
  argon2Runs?: number;
  chunkRuns?: number;
  log?: (line: string) => void;
}

async function median(
  runs: number,
  fn: () => unknown | Promise<unknown>,
): Promise<number> {
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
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
    chunkRuns = 5,
    log = () => {},
  } = options;
  const results: BenchmarkResult[] = [];
  const record = (r: BenchmarkResult) => {
    results.push(r);
    const rate =
      r.mibPerSec === undefined ? "" : `  ${r.mibPerSec.toFixed(1)} MiB/s`;
    log(`${r.name.padEnd(44)} ${r.ms.toFixed(1).padStart(9)} ms${rate}`);
  };

  const { m, t, p } = DEFAULT_KDF_COST;
  for (const backend of argon2Backends) {
    const params = newKdfParams();
    const ms = await median(argon2Runs, () =>
      deriveKeyFromPassphrase("correct horse battery staple", params, backend),
    );
    record({
      name: `argon2id m=${m / 1024}MiB t=${t} p=${p} (${backend})`,
      ms,
    });
  }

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
