import { describe, expect, test } from "bun:test";
import { exclusionFilter, globToRegExp, parsePatterns } from "./exclusions.ts";

const base = {
  configDir: ".obsidian",
  pluginDir: ".obsidian/plugins/privatesync",
  syncConfig: false,
  patterns: [] as string[],
};

describe("exclusionFilter", () => {
  test("always excludes the plugin's own folder", () => {
    const off = exclusionFilter(base);
    const on = exclusionFilter({ ...base, syncConfig: true });
    for (const f of [off, on]) {
      expect(f(".obsidian/plugins/privatesync/data.json")).toBe(true);
      expect(f(".obsidian/plugins/privatesync")).toBe(true);
    }
    expect(on(".obsidian/plugins/privatesync-other/main.js")).toBe(false);
  });

  test("excludes the config folder unless config sync is on", () => {
    const off = exclusionFilter(base);
    expect(off(".obsidian/app.json")).toBe(true);
    expect(off("notes/a.md")).toBe(false);
    expect(off(".obsidianish/a.md")).toBe(false);
    const on = exclusionFilter({ ...base, syncConfig: true });
    expect(on(".obsidian/app.json")).toBe(false);
    expect(on(".obsidian/plugins/dataview/main.js")).toBe(false);
  });

  test("keeps workspace*.json local even with config sync", () => {
    const on = exclusionFilter({ ...base, syncConfig: true });
    expect(on(".obsidian/workspace.json")).toBe(true);
    expect(on(".obsidian/workspace-mobile.json")).toBe(true);
    expect(on(".obsidian/plugins/x/workspace.json")).toBe(false);
  });

  test("honours a custom config folder", () => {
    const f = exclusionFilter({
      ...base,
      configDir: ".config-obs",
      pluginDir: ".config-obs/plugins/privatesync",
    });
    expect(f(".config-obs/app.json")).toBe(true);
    expect(f(".obsidian/app.json")).toBe(false);
  });

  test("applies user patterns to files and folders", () => {
    const f = exclusionFilter({
      ...base,
      patterns: [
        "*.mp4",
        "Archive/",
        "# a comment",
        "",
        "/Private",
        "a/**/z.md",
      ],
    });
    expect(f("movie.mp4")).toBe(true);
    expect(f("deep/down/movie.mp4")).toBe(true);
    expect(f("movie.mp4.md")).toBe(false);
    expect(f("Archive/2020/old.md")).toBe(true);
    expect(f("notes/Archive/x.md")).toBe(true);
    expect(f("Archived/x.md")).toBe(false);
    expect(f("Private/x.md")).toBe(true);
    expect(f("notes/Private/x.md")).toBe(false);
    expect(f("a/z.md")).toBe(true);
    expect(f("a/b/c/z.md")).toBe(true);
    expect(f("b/a/z.md")).toBe(false);
    expect(f("# a comment")).toBe(false);
  });
});

describe("globToRegExp", () => {
  test("* stays within a segment, ? matches one character", () => {
    expect(globToRegExp("/notes/*.md").test("notes/a.md")).toBe(true);
    expect(globToRegExp("/notes/*.md").test("notes/x/a.md")).toBe(false);
    expect(globToRegExp("/a?.md").test("ab.md")).toBe(true);
    expect(globToRegExp("/a?.md").test("a/.md")).toBe(false);
  });

  test("escapes regex characters", () => {
    expect(globToRegExp("/(draft) [1].md").test("(draft) [1].md")).toBe(true);
    expect(globToRegExp("/a+b.md").test("aab.md")).toBe(false);
  });
});

test("parsePatterns splits lines and drops blanks and comments", () => {
  expect(parsePatterns([" a ", "b\nc", "", "  # x"])).toEqual(["a", "b", "c"]);
});
