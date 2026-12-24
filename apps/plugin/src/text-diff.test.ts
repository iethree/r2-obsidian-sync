import { describe, expect, test } from "bun:test";
import {
  decodeText,
  formatSize,
  lineDiff,
  MAX_PREVIEW_BYTES,
} from "./text-diff.ts";

const enc = (s: string) => new TextEncoder().encode(s);

describe("decodeText", () => {
  test("decodes UTF-8 text", () => {
    expect(decodeText(enc("héllo\n"))).toBe("héllo\n");
    expect(decodeText(new Uint8Array(0))).toBe("");
  });

  test("refuses binary, invalid UTF-8 and very large files", () => {
    expect(decodeText(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0]))).toBeNull();
    expect(decodeText(new Uint8Array([0xff, 0xfe, 0x41]))).toBeNull();
    expect(
      decodeText(new Uint8Array(MAX_PREVIEW_BYTES + 1).fill(65)),
    ).toBeNull();
  });
});

describe("lineDiff", () => {
  test("marks added and removed lines", () => {
    expect(lineDiff("a\nb\nc\n", "a\nB\nc\nd\n")).toEqual([
      { kind: "same", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "added", text: "B" },
      { kind: "same", text: "c" },
      { kind: "added", text: "d" },
    ]);
  });

  test("identical text is all unchanged, and shortened", () => {
    expect(lineDiff("x\ny\n", "x\ny")).toEqual([{ kind: "skipped", count: 2 }]);
    expect(lineDiff("", "")).toEqual([]);
  });

  test("shortens long unchanged runs to the context around changes", () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i}`);
    const after = [...before];
    after[10] = "changed";
    const diff = lineDiff(before.join("\n"), after.join("\n"), 2);
    expect(diff).toEqual([
      { kind: "skipped", count: 8 },
      { kind: "same", text: "line 8" },
      { kind: "same", text: "line 9" },
      { kind: "removed", text: "line 10" },
      { kind: "added", text: "changed" },
      { kind: "same", text: "line 11" },
      { kind: "same", text: "line 12" },
      { kind: "skipped", count: 7 },
    ]);
  });

  test("keeps a short run between two changes whole", () => {
    expect(lineDiff("a\n1\n2\nb\n", "A\n1\n2\nB\n", 1)).toEqual([
      { kind: "removed", text: "a" },
      { kind: "added", text: "A" },
      { kind: "same", text: "1" },
      { kind: "same", text: "2" },
      { kind: "removed", text: "b" },
      { kind: "added", text: "B" },
    ]);
  });

  test("treats CRLF like LF", () => {
    expect(lineDiff("a\r\nb\r\n", "a\nb\n")).toEqual([
      { kind: "skipped", count: 2 },
    ]);
  });
});

test("formatSize", () => {
  expect(formatSize(12)).toBe("12 B");
  expect(formatSize(3500)).toBe("3.4 KB");
  expect(formatSize(5 * 1024 * 1024)).toBe("5.0 MB");
});
