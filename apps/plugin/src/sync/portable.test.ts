/**
 * The sync engine must run on Obsidian mobile and have no dependency on
 * Obsidian itself (plan §6.6, §6.7): no Node built-ins, no Bun APIs and no
 * `obsidian` import, in its sources or its dependencies.
 */
import { expect, test } from "bun:test";
import { isBuiltin } from "node:module";
import { Glob } from "bun";

test("bundles for the browser without Node built-ins or obsidian", async () => {
  const forbidden: string[] = [];
  const result = await Bun.build({
    entrypoints: [`${import.meta.dir}/index.ts`],
    target: "browser",
    plugins: [
      {
        name: "forbidden-imports",
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            if (
              isBuiltin(args.path) ||
              args.path.startsWith("bun:") ||
              args.path === "bun" ||
              args.path === "obsidian"
            ) {
              forbidden.push(`${args.path} (from ${args.importer})`);
            }
            return undefined;
          });
        },
      },
    ],
  });
  expect(result.success).toBe(true);
  expect(forbidden).toEqual([]);
});

test("sources use no Node or Bun globals", async () => {
  const pattern =
    /\b(Bun\.|process\.|Buffer\b|require\(|__dirname|__filename)|from "obsidian"/;
  for await (const file of new Glob("**/*.ts").scan(import.meta.dir)) {
    if (file.endsWith(".test.ts")) continue;
    const text = await Bun.file(`${import.meta.dir}/${file}`).text();
    expect({ file, match: text.match(pattern)?.[0] ?? null }).toEqual({
      file,
      match: null,
    });
  }
});
