// Downloads a file version's chunks straight into one buffer (plan §6.6).
// Decrypted chunks are copied into place as they arrive, so peak memory is
// the file plus one chunk per download slot, not every chunk plus a joined
// copy of them (twice the file).

import {
  CHUNK_SIZE,
  decryptChunk,
  type VaultSubkeys,
} from "@privatesync/crypto";
import type { ApiClient } from "./api.ts";
import { IntegrityError } from "./errors.ts";
import { mapLimit } from "./util.ts";

export interface DownloadContext {
  api: Pick<ApiClient, "getChunk">;
  keys: Pick<VaultSubkeys, "content" | "id">;
  vaultId: string;
  /** Chunk downloads in flight at once. */
  concurrency: number;
}

/**
 * Fetches, decrypts and joins `chunks` into `size` bytes. Every chunk but the
 * last is {@link CHUNK_SIZE} bytes, as `splitIntoChunks` makes them; anything
 * else throws `IntegrityError`. The caller checks the SHA-256.
 */
export async function downloadChunks(
  ctx: DownloadContext,
  version: { chunks: readonly string[]; size: number },
): Promise<Uint8Array> {
  const { chunks, size } = version;
  const n = chunks.length;
  const layoutOk =
    Number.isSafeInteger(size) &&
    (n === 0
      ? size === 0
      : size > (n - 1) * CHUNK_SIZE && size <= n * CHUNK_SIZE);
  if (!layoutOk) {
    throw new IntegrityError(`${n} chunks cannot hold ${size} bytes`);
  }
  const out = new Uint8Array(size);
  const { api, keys, vaultId } = ctx;
  await mapLimit(chunks, ctx.concurrency, async (id, i) => {
    const part = decryptChunk(
      keys,
      vaultId,
      id,
      await api.getChunk(vaultId, id),
    );
    const expected = i < n - 1 ? CHUNK_SIZE : size - (n - 1) * CHUNK_SIZE;
    if (part.length !== expected) {
      throw new IntegrityError(
        `chunk ${i} is ${part.length} bytes, expected ${expected}`,
      );
    }
    out.set(part, i * CHUNK_SIZE);
  });
  return out;
}
