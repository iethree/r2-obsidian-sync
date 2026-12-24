import { expect, test } from "bun:test";
import { base32Decode, base32Encode } from "./base32.ts";
import { randomBytes, utf8Encode } from "./bytes.ts";

// RFC 4648 §10, lowercased and without padding.
const RFC4648: [string, string][] = [
  ["", ""],
  ["f", "my"],
  ["fo", "mzxq"],
  ["foo", "mzxw6"],
  ["foob", "mzxw6yq"],
  ["fooba", "mzxw6ytb"],
  ["foobar", "mzxw6ytboi"],
];

test("RFC 4648 test vectors", () => {
  for (const [plain, enc] of RFC4648) {
    expect(base32Encode(utf8Encode(plain))).toBe(enc);
    expect(base32Decode(enc)).toEqual(utf8Encode(plain));
    expect(base32Decode(enc.toUpperCase())).toEqual(utf8Encode(plain));
  }
});

test("random round trips", () => {
  for (let len = 0; len < 70; len++) {
    const b = randomBytes(len);
    expect(base32Decode(base32Encode(b))).toEqual(b);
  }
});

test("rejects invalid input", () => {
  for (const bad of ["m", "mzx", "mzxw6y", "my=", "m1", "m8", "mz", "mzxr"]) {
    expect(() => base32Decode(bad)).toThrow();
  }
});
