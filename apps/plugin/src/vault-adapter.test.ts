import { beforeEach, describe, expect, test } from "bun:test";
import type { App } from "obsidian";
import { sha256Hex } from "./sync/codec.ts";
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
    process: async (
      f: FakeFile,
      fn: (data: string) => string,
      o: { mtime?: number } = {},
    ) => {
      // Like Obsidian's text read: a BOM does not reach the callback.
      const out = fn(new TextDecoder().decode(f.data));
      calls.push(`process ${f.path}`);
      put(f.path, new TextEncoder().encode(out), o.mtime);
      return out;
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
const hash = (s: string) => sha256Hex(text(s));
const content = (path: string) =>
  new TextDecoder().decode(fake.files.get(path)!.data);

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

  test("a conditional write creates parent folders, then modifies text in place", async () => {
    expect(
      await adapter.writeIfUnchanged("x/y/z.md", null, text("one"), {
        mtime: 42,
      }),
    ).toEqual({ size: 3, mtime: 42 });
    expect(fake.calls).toEqual(["mkdir x", "mkdir x/y", "create x/y/z.md"]);
    expect(
      await adapter.writeIfUnchanged("x/y/z.md", hash("one"), text("two")),
    ).toEqual({ size: 3, mtime: expect.any(Number) });
    expect(fake.calls.at(-1)).toBe("process x/y/z.md");
    expect(content("x/y/z.md")).toBe("two");
  });

  test("a text write is refused inside vault.process if the file changed", async () => {
    fake.put("a.md", text("saved by the user"));
    expect(
      await adapter.writeIfUnchanged(
        "a.md",
        hash("what the engine read"),
        text("remote"),
      ),
    ).toBeNull();
    expect(content("a.md")).toBe("saved by the user");
    expect(fake.calls).toEqual([]);
  });

  test("a create is refused if a file is there, or appears meanwhile", async () => {
    fake.put("a.md", text("mine"));
    expect(await adapter.writeIfUnchanged("a.md", null, text("x"))).toBeNull();
    expect(
      await adapter.writeIfUnchanged("b.md", hash("x"), text("x")),
    ).toBeNull();
    const create = fake.app.vault.createBinary.bind(fake.app.vault);
    fake.app.vault.createBinary = (async (p: string, d: ArrayBuffer) => {
      fake.put(p, text("saved meanwhile"));
      return create(p, d);
    }) as typeof create;
    expect(await adapter.writeIfUnchanged("c.md", null, text("x"))).toBeNull();
    expect(content("c.md")).toBe("saved meanwhile");
    expect(content("a.md")).toBe("mine");
  });

  test("binary data is checked byte for byte, then written with modifyBinary", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe]);
    fake.put("i.png", png);
    const next = new Uint8Array([0x89, 0x50, 0xff, 0x00]);
    expect(
      await adapter.writeIfUnchanged("i.png", hash("other"), next),
    ).toBeNull();
    expect(fake.calls).toEqual([]);
    expect(
      await adapter.writeIfUnchanged("i.png", sha256Hex(png), next),
    ).not.toBeNull();
    expect(fake.calls).toEqual(["modify i.png"]);
    expect([...fake.files.get("i.png")!.data]).toEqual([...next]);
  });

  test("text whose bytes do not survive a text read falls back to the byte check", async () => {
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...text("hello")]);
    fake.put("bom.md", withBom);
    expect(
      await adapter.writeIfUnchanged("bom.md", sha256Hex(withBom), text("hi")),
    ).not.toBeNull();
    expect(fake.calls).toEqual(["modify bom.md"]);
    expect(content("bom.md")).toBe("hi");
  });

  test("a conditional write copies a view's bytes only", async () => {
    await adapter.writeIfUnchanged("v.md", null, text("abcdef").subarray(2, 4));
    expect(content("v.md")).toBe("cd");
  });

  test("a conditional delete trashes the file only if it is unchanged", async () => {
    fake.put("a.md", text("x"));
    expect(await adapter.deleteIfUnchanged("a.md", hash("y"))).toBe(false);
    expect(await adapter.deleteIfUnchanged("missing.md", hash("x"))).toBe(
      false,
    );
    expect(await adapter.deleteIfUnchanged("a.md", hash("x"))).toBe(true);
    expect(fake.calls).toEqual(["trash a.md"]);
    expect(fake.files.has("a.md")).toBe(false);
  });

  test("rename refuses to replace a file", async () => {
    fake.put("a.md", text("a"));
    fake.put("b.md", text("b"));
    await expect(adapter.rename("a.md", "b.md")).rejects.toThrow("exists");
    expect(content("b.md")).toBe("b");
    expect(fake.calls).toEqual([]);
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
    await adapter.writeIfUnchanged(
      ".obsidian/snippets/a.css",
      null,
      text("b{}"),
      {
        mtime: 99,
      },
    );
    expect(fake.raw.get(".obsidian/snippets/a.css")!.mtime).toBe(99);
    expect(
      await adapter.writeIfUnchanged(
        ".obsidian/snippets/a.css",
        null,
        text("x"),
      ),
    ).toBeNull();
    expect(
      await adapter.writeIfUnchanged(
        ".obsidian/app.json",
        hash('{"a":1}'),
        text("x"),
      ),
    ).toBeNull();
    await adapter.rename(
      ".obsidian/snippets/a.css",
      ".obsidian/snippets/old/a.css",
    );
    await expect(
      adapter.rename(".obsidian/app.json", ".obsidian/snippets/old/a.css"),
    ).rejects.toThrow("exists");
    expect(
      await adapter.deleteIfUnchanged(
        ".obsidian/snippets/old/a.css",
        hash("x"),
      ),
    ).toBe(false);
    expect(
      await adapter.deleteIfUnchanged(
        ".obsidian/snippets/old/a.css",
        hash("b{}"),
      ),
    ).toBe(true);
    expect(
      await adapter.deleteIfUnchanged(".obsidian/none.json", hash("")),
    ).toBe(false);
    expect(fake.calls).toEqual([
      "raw-mkdir .obsidian/snippets",
      "raw-write .obsidian/snippets/a.css",
      "raw-mkdir .obsidian/snippets/old",
      "raw-rename .obsidian/snippets/a.css .obsidian/snippets/old/a.css",
      "raw-remove .obsidian/snippets/old/a.css",
    ]);
  });
});
