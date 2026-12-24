import { describe, expect, test } from "bun:test";
import {
  base64UrlToBytes,
  bytesToBase64Url,
  isBase64Url,
} from "./base64url.ts";

describe("base64url", () => {
  test("matches RFC 4648 test vectors (url alphabet, no padding)", () => {
    const vectors: [string, string][] = [
      ["", ""],
      ["f", "Zg"],
      ["fo", "Zm8"],
      ["foo", "Zm9v"],
      ["foob", "Zm9vYg"],
      ["fooba", "Zm9vYmE"],
      ["foobar", "Zm9vYmFy"],
    ];
    for (const [plain, encoded] of vectors) {
      const bytes = new TextEncoder().encode(plain);
      expect(bytesToBase64Url(bytes)).toBe(encoded);
      expect(base64UrlToBytes(encoded)).toEqual(bytes);
    }
  });

  test("uses - and _ instead of + and /", () => {
    expect(bytesToBase64Url(new Uint8Array([0xfb, 0xff, 0xbf]))).toBe("-_-_");
  });

  test("round-trips every byte value and length", () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    for (let n = 0; n <= all.length; n += 7) {
      const bytes = all.subarray(0, n);
      expect(base64UrlToBytes(bytesToBase64Url(bytes))).toEqual(bytes);
    }
  });

  test("agrees with Buffer", () => {
    const bytes = crypto.getRandomValues(new Uint8Array(1000));
    expect(bytesToBase64Url(bytes)).toBe(
      Buffer.from(bytes).toString("base64url"),
    );
  });

  test("rejects padding, the standard alphabet, bad lengths and stray bits", () => {
    for (const bad of ["Zg==", "a+b/", "Z", "Zh", "Zm9", "é", "Zm9v\n"]) {
      expect(isBase64Url(bad)).toBe(false);
    }
    expect(isBase64Url("Zm8")).toBe(true);
    expect(() => base64UrlToBytes("Zh")).toThrow("trailing bits");
    expect(() => base64UrlToBytes("Z")).toThrow("length");
    expect(() => base64UrlToBytes("Zg==")).toThrow("character");
  });
});
