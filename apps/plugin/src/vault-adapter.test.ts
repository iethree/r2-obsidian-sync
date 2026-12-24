import { beforeEach, describe, expect, test } from "bun:test";
import type { App } from "obsidian";
import { ObsidianVaultAdapter } from "./vault-adapter.ts";

interface FakeFile {
  path: string;
  stat: { size: number; mtime: number; ctime: number };
  data: Uint8Array;
}

/** Just enough of `app.vault`, `vault.adapter` and `app.fileManager`. */
function fakeApp() {
  const files = new Map<string, FakeFile>();
  const folders = new Set<string>();
  const raw = new Map<string, { data: Uint8Array; mtime: number }>();
  const rawFolders = new Set<string>([".obsidian"]);
  const calls: string[] = [];
  let clock = 1000;
  const bytes = (b: ArrayBuffer) => new Uint8Array(b.slice(0));
  const parent = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")));
  const put = (path: string, data: Uint8Array, mtime?: number) => {
    const f = {
      path,
      data,
      stat: { size: data.length, mtime: mtime ?? ++clock, ctime: 0 },
    };
    files.set(path, f);
    return f;
  };
  const vault = {
    configDir: ".obsidian",
    getFiles: () => [...files.values()],
    getFileByPath: (p: string) => files.get(p) ?? null,
    getFolderByPath: (p: string) => (folders.has(p) ? { path: p } : null),
    readBinary: async (f: FakeFile) => f.data.slice().buffer,
    createFolder: async (p: string) => {
      if (folders.has(p)) throw new Error("Folder already exists.");
      if (parent(p) && !folders.has(parent(p))) throw new Error("no parent");
      calls.push(`mkdir ${p}`);
      folders.add(p);
    },
    createBinary: async (
      p: string,
      d: ArrayBuffer,
      o: { mtime?: number } = {},
    ) => {
      if (files.has(p)) throw new Error("File already exists.");
      if (parent(p) && !folders.has(parent(p))) throw new Error("no parent");
      calls.push(`create ${p}`);
      return put(p, bytes(d), o.mtime);
    },
    modifyBinary: async (
      f: FakeFile,
      d: ArrayBuffer,
      o: { mtime?: number } = {},
    ) => {
      calls.push(`modify ${f.path}`);
      put(f.path, bytes(d), o.mtime);
    },
    rename: async (f: FakeFile, to: string) => {
      if (parent(to) && !folders.has(parent(to))) throw new Error("no parent");
      calls.push(`rename ${f.path} ${to}`);
      files.delete(f.path);
      put(to, f.data, f.stat.mtime);
    },
    adapter: {
      exists: async (p: string) => raw.has(p) || rawFolders.has(p),
      list: async (p: string) => ({
        files: [...raw.keys()].filter((k) => parent(k) === p),
        folders: [...rawFolders].filter((k) => parent(k) === p && k !== p),
      }),
      stat: async (p: string) => {
        const r = raw.get(p);
        if (r)
          return {
            type: "file",
            size: r.data.length,
            mtime: r.mtime,
            ctime: 0,
          };
        return rawFolders.has(p)
          ? { type: "folder", size: 0, mtime: 0, ctime: 0 }
          : null;
      },
      readBinary: async (p: string) => raw.get(p)!.data.slice().buffer,
      writeBinary: async (
        p: string,
        d: ArrayBuffer,
        o: { mtime?: number } = {},
      ) => {
        if (!rawFolders.has(parent(p))) throw new Error("no parent");
        calls.push(`raw-write ${p}`);
        raw.set(p, { data: bytes(d), mtime: o.mtime ?? ++clock });
      },
      mkdir: async (p: string) => {
        calls.push(`raw-mkdir ${p}`);
        rawFolders.add(p);
      },
      remove: async (p: string) => {
        calls.push(`raw-remove ${p}`);
        raw.delete(p);
      },
      rename: async (from: string, to: string) => {
        calls.push(`raw-rename ${from} ${to}`);
        raw.set(to, raw.get(from)!);
        raw.delete(from);
      },
    },
  };
  const fileManager = {
    trashFile: async (f: FakeFile) => {
      calls.push(`trash ${f.path}`);
      files.delete(f.path);
      return true;
    },
    renameFile: async () => {
      throw new Error("must not update links for a remote rename");
    },
  };
  const app = { vault, fileManager } as unknown as App;
  return { app, files, folders, raw, rawFolders, calls, put };
}

let fake: ReturnType<typeof fakeApp>;
let includeConfig: boolean;
let adapter: ObsidianVaultAdapter;
const text = (s: string) => new TextEncoder().encode(s);

beforeEach(() => {
  fake = fakeApp();
  includeConfig = false;
  adapter = new ObsidianVaultAdapter(fake.app, {
    includeConfig: () => includeConfig,
    skipFolder: (p) => p === ".obsidian/plugins/privatesync",
  });
});

describe("vault files", () => {
  test("list, stat and read", async () => {
    fake.put("a.md", text("hello"), 5000);
    expect(await adapter.list()).toEqual(["a.md"]);
    expect(await adapter.stat("a.md")).toEqual({ size: 5, mtime: 5000 });
    expect(await adapter.stat("missing.md")).toBeNull();
    expect(new TextDecoder().decode(await adapter.read("a.md"))).toBe("hello");
    await expect(adapter.read("missing.md")).rejects.toThrow("no file");
  });

  test("write creates parent folders, then modifies in place", async () => {
    await adapter.write("x/y/z.md", text("one"), { mtime: 42 });
    expect(fake.calls).toEqual(["mkdir x", "mkdir x/y", "create x/y/z.md"]);
    expect(fake.files.get("x/y/z.md")!.stat.mtime).toBe(42);
    await adapter.write("x/y/z.md", text("two"));
    expect(fake.calls.at(-1)).toBe("modify x/y/z.md");
    expect(new TextDecoder().decode(fake.files.get("x/y/z.md")!.data)).toBe(
      "two",
    );
  });

  test("write copies a view's bytes only", async () => {
    await adapter.write("v.md", text("abcdef").subarray(2, 4));
    expect(new TextDecoder().decode(fake.files.get("v.md")!.data)).toBe("cd");
  });

  test("delete goes through fileManager.trashFile; a missing file is fine", async () => {
    fake.put("a.md", text("x"));
    await adapter.delete("a.md");
    await adapter.delete("a.md");
    expect(fake.calls).toEqual(["trash a.md"]);
  });

  test("rename uses vault.rename (no link updates) and creates folders", async () => {
    fake.put("a.md", text("x"));
    await adapter.rename("a.md", "new/b.md");
    expect(fake.calls).toEqual(["mkdir new", "rename a.md new/b.md"]);
    expect(await adapter.list()).toEqual(["new/b.md"]);
  });
});

describe("config folder", () => {
  beforeEach(() => {
    fake.raw.set(".obsidian/app.json", { data: text("{}"), mtime: 7 });
    fake.rawFolders.add(".obsidian/plugins");
    fake.rawFolders.add(".obsidian/plugins/dataview");
    fake.rawFolders.add(".obsidian/plugins/privatesync");
    fake.raw.set(".obsidian/plugins/dataview/main.js", {
      data: text("js"),
      mtime: 8,
    });
    fake.raw.set(".obsidian/plugins/privatesync/data.json", {
      data: text("secret"),
      mtime: 9,
    });
  });

  test("is listed only when config sync is on, skipping excluded folders", async () => {
    fake.put("a.md", text("x"));
    expect(await adapter.list()).toEqual(["a.md"]);
    includeConfig = true;
    expect((await adapter.list()).sort()).toEqual([
      ".obsidian/app.json",
      ".obsidian/plugins/dataview/main.js",
      "a.md",
    ]);
  });

  test("goes through vault.adapter", async () => {
    expect(await adapter.stat(".obsidian/app.json")).toEqual({
      size: 2,
      mtime: 7,
    });
    expect(await adapter.stat(".obsidian/plugins")).toBeNull();
    expect(
      new TextDecoder().decode(await adapter.read(".obsidian/app.json")),
    ).toBe("{}");
    await adapter.write(".obsidian/snippets/a.css", text("b{}"), { mtime: 99 });
    expect(fake.raw.get(".obsidian/snippets/a.css")!.mtime).toBe(99);
    await adapter.rename(
      ".obsidian/snippets/a.css",
      ".obsidian/snippets/old/a.css",
    );
    await adapter.delete(".obsidian/snippets/old/a.css");
    await adapter.delete(".obsidian/none.json");
    expect(fake.calls).toEqual([
      "raw-mkdir .obsidian/snippets",
      "raw-write .obsidian/snippets/a.css",
      "raw-mkdir .obsidian/snippets/old",
      "raw-rename .obsidian/snippets/a.css .obsidian/snippets/old/a.css",
      "raw-remove .obsidian/snippets/old/a.css",
    ]);
  });
});
