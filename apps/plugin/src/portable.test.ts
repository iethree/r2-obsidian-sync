/**
 * The plugin must run on Obsidian mobile (plan §6.6): no Node built-ins in the
 * plugin, crypto or protocol sources, in anything they pull in, or in the
 * built main.js. Also checks the manifest and the build (§6).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $, Glob } from "bun";

const pluginDir = join(import.meta.dir, "..");
const repo = join(pluginDir, "..", "..");
const EXTERNALS = ["obsidian", "electron", "@codemirror/*"];

/** Source folders that end up in the plugin bundle. */
const SOURCE_DIRS = [
  join(pluginDir, "src"),
  join(repo, "packages", "crypto", "src"),
  join(repo, "packages", "protocol", "src"),
];

function isNodeOnly(specifier: string): boolean {
  return (
    isBuiltin(specifier) || specifier === "bun" || specifier.startsWith("bun:")
  );
}

async function sources(): Promise<{ file: string; text: string }[]> {
  const out = [];
  for (const dir of SOURCE_DIRS) {
    for await (const rel of new Glob("**/*.ts").scan(dir)) {
      if (/\.test(-helpers)?\.ts$/.test(rel) || rel.includes("testing/"))
        continue;
      if (rel.startsWith("bench") || rel.includes("/bench")) continue;
      out.push({
        file: join(dir, rel),
        text: await Bun.file(join(dir, rel)).text(),
      });
    }
  }
  return out;
}

describe("Node built-ins", () => {
  test("no source imports one or uses Node globals", async () => {
    const files = await sources();
    expect(files.length).toBeGreaterThan(20);
    const found: string[] = [];
    const importRe = /(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g;
    const globalsRe =
      /\b(Buffer\b|process\.|require\(|__dirname|__filename|Bun\.)/;
    for (const { file, text } of files) {
      for (const [, spec] of text.matchAll(importRe)) {
        if (isNodeOnly(spec!) || spec === "electron")
          found.push(`${file}: imports ${spec}`);
      }
      // Comments may mention Buffer and friends; code may not.
      const code = text
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      const g = code.match(globalsRe);
      if (g) found.push(`${file}: uses ${g[1]}`);
    }
    expect(found).toEqual([]);
  });

  test("nothing in the plugin's import graph resolves to one", async () => {
    const found: string[] = [];
    const result = await Bun.build({
      entrypoints: [join(pluginDir, "src", "main.ts")],
      target: "browser",
      format: "cjs",
      external: EXTERNALS,
      plugins: [
        {
          name: "no-node-builtins",
          setup(build) {
            build.onResolve({ filter: /.*/ }, (args) => {
              if (isNodeOnly(args.path))
                found.push(`${args.path} (from ${args.importer})`);
              return undefined;
            });
          },
        },
      ],
    });
    expect(result.logs.filter((l) => l.level === "error")).toEqual([]);
    expect(result.success).toBe(true);
    expect(found).toEqual([]);
  });

  test("the built main.js requires only obsidian", async () => {
    const pkg = await Bun.file(join(pluginDir, "package.json")).json();
    const script: string = pkg.scripts.build;
    expect(script).toContain("--format=cjs");
    expect(script).toContain("--target=browser");
    for (const ext of EXTERNALS) expect(script).toContain(ext);
    const out = mkdtempSync(join(tmpdir(), "privatesync-build-"));
    try {
      const outfile = join(out, "main.js");
      const cmd = script.replace(
        "--outfile main.js",
        `--outfile ${JSON.stringify(outfile)}`,
      );
      expect(cmd).not.toBe(script);
      await $`${{ raw: cmd }}`.cwd(pluginDir).quiet();
      const bundle = await Bun.file(outfile).text();
      const required = new Set(
        [...bundle.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map(
          (m) => m[1]!,
        ),
      );
      expect([...required]).toEqual(["obsidian"]);
      expect(bundle).not.toMatch(/["']node:[a-z_/]+["']/);
      expect(bundle).not.toMatch(/\bimport\s*\(/);
      expect(bundle).toContain("module.exports");
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});

test("manifest.json works on mobile", async () => {
  const manifest = await Bun.file(join(pluginDir, "manifest.json")).json();
  expect(manifest.isDesktopOnly).toBe(false);
  expect(manifest.id).toMatch(/^[a-z0-9-]+$/);
  expect(manifest.id).not.toContain("obsidian");
  for (const key of [
    "name",
    "version",
    "minAppVersion",
    "description",
    "author",
  ]) {
    expect(typeof manifest[key]).toBe("string");
  }
});
