// Valid sample values shared by the tests.

import type { z } from "zod";

export const vaultId = "vault_0123456789";
export const deviceId = "device-ABCDEFGH";
export const chunkA = "a".repeat(52);
export const chunkB = "b".repeat(50) + "27";
export const sha = (c: string) => c.repeat(64);
export const bytes = "AAECAwQFBgcICQ"; // 0..9 in base64url

/** Asserts `schema` accepts `value`, returning the parsed output. */
export function accepts<S extends z.ZodType>(schema: S, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new Error(
      `expected success, got: ${JSON.stringify(result.error.issues)}`,
    );
  }
  return result.data as z.output<S>;
}

/** Asserts `schema` rejects `value`. */
export function rejects(schema: z.ZodType, value: unknown) {
  const result = schema.safeParse(value);
  if (result.success) {
    throw new Error(`expected failure for: ${JSON.stringify(value)}`);
  }
}
