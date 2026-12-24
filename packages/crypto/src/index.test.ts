import { expect, test } from "bun:test";
import * as crypto from "./index.ts";

test("the entry point exports the public API", () => {
  for (const name of [
    "seal",
    "open",
    "DecryptionError",
    "xwingKeygen",
    "deriveKeyFromPassphrase",
    "wrapMasterKeyWithPassphrase",
    "wrapMasterKeyForDevice",
    "wrapMasterKeyWithRecoveryKey",
    "wrapVaultKey",
    "deriveVaultSubkeys",
    "chunkId",
    "encryptChunk",
    "decryptChunk",
    "splitIntoChunks",
    "padmeLength",
    "runBenchmark",
    "detectArgon2Backend",
  ]) {
    expect(typeof (crypto as Record<string, unknown>)[name]).toBe("function");
  }
});
