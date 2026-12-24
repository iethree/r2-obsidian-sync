/**
 * The package must run on Obsidian mobile (plan §6.6): no Node built-ins, in
 * its own sources or in its dependencies.
 */
import { expect, test } from "bun:test";
import { isBuiltin } from "node:module";
import { Glob } from "bun";
import { randomBytes } from "./bytes.ts";

test("bundles for the browser without resolving any Node built-in", async () => {
  const builtins: string[] = [];
  const result = await Bun.build({
    entrypoints: [`${import.meta.dir}/index.ts`],
    target: "browser",
    plugins: [
      {
        name: "no-node-builtins",
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            if (
              isBuiltin(args.path) ||
              args.path.startsWith("bun:") ||
              args.path === "bun"
            ) {
              builtins.push(`${args.path} (from ${args.importer})`);
            }
            return undefined;
          });
        },
      },
    ],
  });
  expect(result.success).toBe(true);
  expect(builtins).toEqual([]);
});

test("sources use no Node or Bun globals", async () => {
  const forbidden =
    /\b(Bun\.|process\.|Buffer\b|require\(|__dirname|__filename)/;
  for await (const file of new Glob("**/*.ts").scan(import.meta.dir)) {
    if (file.endsWith(".test.ts")) continue;
    const text = await Bun.file(`${import.meta.dir}/${file}`).text();
    expect({ file, match: text.match(forbidden)?.[0] ?? null }).toEqual({
      file,
      match: null,
    });
  }
});

test("randomBytes handles requests above getRandomValues' 64 KiB quota", () => {
  const b = randomBytes(200_000);
  expect(b).toHaveLength(200_000);
  // The last 64 KiB block is filled too.
  expect(b.subarray(196_608).some((x) => x !== 0)).toBe(true);
});
