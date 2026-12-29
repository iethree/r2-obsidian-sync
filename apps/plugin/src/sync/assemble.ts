// Downloads a file version's chunks straight into one buffer (plan §6.6).
// Decrypted chunks are copied into place as they arrive, so peak memory is
// the file plus one chunk per download slot, not every chunk plus a joined
// copy of them (twice the file).

import {
  CHUNK_SIZE,
  decryptChunk,
  ENVELOPE_OVERHEAD,
  type VaultSubkeys,
} from "@privatesync/crypto";
import type { ChunkSource } from "./chunk-source.ts";
import { IntegrityError } from "./errors.ts";
import { mapLimit } from "./util.ts";

/**
 * Chunks of one file in flight at once. A file too big to share the download
 * memory (see {@link downloadBytes}) runs alone, so this is what bounds it to
 * the file plus three chunks.
 */
export const CHUNKS_PER_FILE = 3;

export interface DownloadContext {
  chunks: ChunkSource;
  keys: Pick<VaultSubkeys, "content" | "id">;
  vaultId: string;
  /** Once aborted, no new chunk is requested. */
  signal?: AbortSignal | undefined;
}

/**
 * The most memory downloading a version takes: the assembled file, plus the
 * encrypted chunks in flight. Padding makes a chunk at most an eighth larger
 * (plan §3.5). Decrypting is synchronous, so all downloads together hold only
 * one decrypted chunk on top of this.
 */
export function downloadBytes(version: {
  chunks: readonly string[];
  size: number;
}): number {
  const slots = Math.min(version.chunks.length, CHUNKS_PER_FILE);
  const plaintext = Math.min(version.size, slots * CHUNK_SIZE);
  const envelopes = Math.ceil(plaintext * 1.125) + slots * CHUNK_FRAMING;
  return version.size + envelopes;
}

/** The envelope's header and tag, and the padding marker. */
const CHUNK_FRAMING = ENVELOPE_OVERHEAD + 1;

/**
 * Fetches, decrypts and joins `chunks` into `size` bytes. Every chunk but the
 * last is {@link CHUNK_SIZE} bytes, as `splitIntoChunks` makes them; anything
 * else throws `IntegrityError`. The caller checks the SHA-256. When it
 * settles, none of its requests is still in flight.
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
  const { keys, vaultId, signal } = ctx;
  await mapLimit(chunks, CHUNKS_PER_FILE, async (id, i) => {
    const part = decryptChunk(
      keys,
      vaultId,
      id,
      await ctx.chunks.get(id, signal),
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
