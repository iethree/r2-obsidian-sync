import { expect, test } from "bun:test";
import { DeviceId } from "@privatesync/protocol";
import {
  newDeviceId,
  newDeviceToken,
  newPairingCode,
  normalizePairingCode,
  secretsEqual,
  sha256Hex,
} from "./secrets.ts";

test("device IDs are valid protocol IDs and unique", () => {
  const ids = new Set(Array.from({ length: 100 }, newDeviceId));
  expect(ids.size).toBe(100);
  for (const id of ids) DeviceId.parse(id);
});

test("device tokens carry 256 bits", () => {
  expect(newDeviceToken()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(newDeviceToken()).not.toBe(newDeviceToken());
});

test("pairing codes are two groups of five Crockford base32 characters", () => {
  for (let i = 0; i < 50; i++) {
    expect(newPairingCode()).toMatch(
      /^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/,
    );
  }
});

test("normalizePairingCode forgives case, separators and look-alikes", () => {
  expect(normalizePairingCode("7kq2m-x9d4r")).toBe("7KQ2MX9D4R");
  expect(normalizePairingCode(" 7KQ2M X9D4R ")).toBe("7KQ2MX9D4R");
  expect(normalizePairingCode("O1lI0-ABCDE")).toBe("01110ABCDE");
});

test("sha256Hex", async () => {
  expect(await sha256Hex("abc")).toBe(
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});

test("secretsEqual", async () => {
  expect(await secretsEqual("s3cret", "s3cret")).toBe(true);
  expect(await secretsEqual("s3cret", "s3creT")).toBe(false);
  expect(await secretsEqual("s3cret", "")).toBe(false);
});
