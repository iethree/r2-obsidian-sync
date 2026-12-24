/** `bun run bench`: runs the crypto benchmark (src/bench.ts) and prints the results. */
import { runBenchmark } from "../src/bench.ts";

await runBenchmark({ log: (line) => console.log(line) });
