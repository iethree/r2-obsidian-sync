import { describe, expect, test } from "bun:test";
import type { ConflictInput, ConflictVersion } from "./conflict.ts";
import { mergeResolver, mergeText } from "./merge.ts";

const enc = (text: string) => new TextEncoder().encode(text);
const dec = (data: Uint8Array) => new TextDecoder().decode(data);

const BASE = "one\ntwo\nthree\nfour\nfive\n";

describe("mergeText", () => {
  test("merges edits to lines apart from each other", () => {
    expect(
      mergeText(BASE, BASE.replace("one", "ONE"), BASE.replace("five", "FIVE")),
    ).toBe("ONE\ntwo\nthree\nfour\nFIVE\n");
  });

  test("merges an insertion with an edit elsewhere", () => {
    expect(
      mergeText(
        BASE,
        BASE.replace("two\n", "two\ntwo and a half\n"),
        BASE.replace("five", "5"),
      ),
    ).toBe("one\ntwo\ntwo and a half\nthree\nfour\n5\n");
  });

  test("keeps an identical change on both sides once", () => {
    const both = BASE.replace("three", "3");
    expect(mergeText(BASE, both, both)).toBe(both);
  });

  test("fails when both sides change the same or adjacent lines", () => {
    expect(
      mergeText(BASE, BASE.replace("two", "2"), BASE.replace("two", "II")),
    ).toBeNull();
    expect(
      mergeText(BASE, BASE.replace("two", "2"), BASE.replace("three", "3")),
    ).toBeNull();
  });

  test("keeps CRLF line endings and a missing final newline", () => {
    const base = "a\r\nb\r\nc\r\nd";
    expect(
      mergeText(base, base.replace("a", "A"), base.replace("d", "D")),
    ).toBe("A\r\nb\r\nc\r\nD");
  });

  test("merges from an empty base when one side is unchanged", () => {
    expect(mergeText("", "", "new\n")).toBe("new\n");
  });
});

function version(text: string | Uint8Array): ConflictVersion {
  const data = typeof text === "string" ? enc(text) : text;
  return {
    sha256: "",
    size: data.length,
    chunks: [],
    load: async () => data,
  };
}

function input(
  path: string,
  base: string | Uint8Array | null,
  local: string | Uint8Array,
  remote: string | Uint8Array,
): ConflictInput {
  return {
    path,
    local: typeof local === "string" ? enc(local) : local,
    remote: { ...version(remote), deviceId: "device-A0000", ts: 0 },
    base: base === null ? null : version(base),
  };
}

const LOCAL = BASE.replace("one", "ONE");
const REMOTE = BASE.replace("five", "FIVE");
const MERGED = "ONE\ntwo\nthree\nfour\nFIVE\n";

describe("mergeResolver", () => {
  const resolver = mergeResolver();

  test("merges .md, .canvas, .txt and .json files, in any case", async () => {
    for (const path of ["a.md", "b/c.canvas", "d.TXT", "e.json"]) {
      const result = await resolver.resolve(input(path, BASE, LOCAL, REMOTE));
      expect(result.kind).toBe("merged");
      if (result.kind === "merged") expect(dec(result.data)).toBe(MERGED);
    }
  });

  test("copies other files, and files without an extension", async () => {
    for (const path of ["a.png", "b.pdf", "Makefile", ".md"]) {
      expect(await resolver.resolve(input(path, BASE, LOCAL, REMOTE))).toEqual({
        kind: "copy",
      });
    }
  });

  test("copies when there is no base, or it cannot be loaded", async () => {
    expect(await resolver.resolve(input("a.md", null, LOCAL, REMOTE))).toEqual({
      kind: "copy",
    });
    const gone = input("a.md", BASE, LOCAL, REMOTE);
    gone.base!.load = () => Promise.reject(new Error("chunk not found"));
    expect(await resolver.resolve(gone)).toEqual({ kind: "copy" });
  });

  test("copies when the edits overlap", async () => {
    expect(
      await resolver.resolve(
        input(
          "a.md",
          BASE,
          BASE.replace("two", "2"),
          BASE.replace("two", "II"),
        ),
      ),
    ).toEqual({ kind: "copy" });
  });

  test("copies when a side is not valid UTF-8", async () => {
    const bad = new Uint8Array([...enc(LOCAL), 0xff, 0xfe]);
    expect(await resolver.resolve(input("a.md", BASE, bad, REMOTE))).toEqual({
      kind: "copy",
    });
  });

  test("copies files over the size limit", async () => {
    const small = mergeResolver({ maxBytes: 10 });
    expect(await small.resolve(input("a.md", BASE, LOCAL, REMOTE))).toEqual({
      kind: "copy",
    });
  });

  test("keeps a byte order mark", async () => {
    const bom = "\uFEFF";
    const result = await resolver.resolve(
      input("a.md", bom + BASE, bom + LOCAL, bom + REMOTE),
    );
    expect(result.kind).toBe("merged");
    if (result.kind === "merged")
      expect(result.data).toEqual(enc(bom + MERGED));
  });

  test("an extension list replaces the default", async () => {
    const custom = mergeResolver({ extensions: [".csv"] });
    expect(
      (await custom.resolve(input("a.csv", BASE, LOCAL, REMOTE))).kind,
    ).toBe("merged");
    expect(
      (await custom.resolve(input("a.md", BASE, LOCAL, REMOTE))).kind,
    ).toBe("copy");
  });
});
