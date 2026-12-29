// Where downloads get their chunks (plan §4.1). Every chunk download of an
// engine goes through one source, which bounds the requests in flight across
// all files. Callers only ask for a chunk, so how chunks map to requests is
// decided here alone: small chunks share a request, large ones get their own.

import { ENVELOPE_OVERHEAD } from "@privatesync/crypto";
import {
  type ChunkBatch,
  MAX_BATCH_BYTES,
  MAX_BATCH_IDS,
} from "@privatesync/protocol";
import { type ApiClient, ApiError, isBatchUnsupported } from "./api.ts";

/** A chunk to download: its ID and its size before encryption, in bytes. */
export interface ChunkRef {
  id: string;
  size: number;
}

export interface ChunkSource {
  /**
   * The encrypted chunk. Rejects with the signal's reason if it aborts before
   * the request starts. A request that started runs to its end.
   */
  get(chunk: ChunkRef, signal?: AbortSignal): Promise<Uint8Array>;
  /**
   * Announces that a `get` may follow shortly, so that a request about to
   * start can wait for it. Call the returned function once it has been made,
   * or will not be soon. Further calls do nothing.
   */
  expect(): () => void;
}

/**
 * Chunks up to this size, encrypted, are fetched in batches (256 KiB). For
 * larger ones, the request itself is a small part of the cost.
 */
export const MAX_BATCHED_CHUNK_BYTES = 256 * 1024;

/**
 * The most that `chunks` chunks, with `size` plaintext bytes in all, take
 * encrypted. Padding makes a chunk at most an eighth larger (plan §3.5); the
 * rest is the envelope's header and tag, and the padding marker.
 */
export function maxEnvelopeBytes(size: number, chunks = 1): number {
  return Math.ceil(size * 1.125) + chunks * (ENVELOPE_OVERHEAD + 1);
}

interface Waiting {
  id: string;
  /** The most the encrypted chunk takes. */
  bytes: number;
  /** Whether it may share a request. */
  small: boolean;
  signal: AbortSignal | undefined;
  resolve: (envelope: Uint8Array) => void;
  reject: (reason: unknown) => void;
}

/**
 * Downloads over the {@link ApiClient}, with at most `limit` requests in
 * flight.
 *
 * Requests start in the order the chunks were asked for, as soon as there is
 * a slot. A small chunk takes the other small ones waiting along, up to the
 * route's limits. A batch that is not full waits only while a `get` is
 * expected and another request for small chunks is in flight. No timer is
 * involved, and it cannot wait forever: at the latest it goes when that
 * request ends. So a single note is requested at once.
 */
export class ApiChunkSource implements ChunkSource {
  private waiting: Waiting[] = [];
  private inflight = 0;
  /** Those of `inflight` that are for small chunks. */
  private smallInflight = 0;
  private expected = 0;
  /** False once the Worker turned out not to have the batch route. */
  private batching = true;

  constructor(
    private readonly api: Pick<ApiClient, "getChunk" | "getChunks">,
    private readonly vaultId: string,
    private readonly limit: number,
  ) {}

  get({ id, size }: ChunkRef, signal?: AbortSignal): Promise<Uint8Array> {
    const bytes = maxEnvelopeBytes(size);
    const small = bytes <= MAX_BATCHED_CHUNK_BYTES;
    return new Promise((resolve, reject) => {
      this.waiting.push({ id, bytes, small, signal, resolve, reject });
      this.start();
    });
  }

  expect(): () => void {
    let open = true;
    this.expected++;
    return () => {
      if (!open) return;
      open = false;
      this.expected--;
      this.start();
    };
  }

  /** Starts every request that can start now. */
  private start(): void {
    this.waiting = this.waiting.filter((w) => {
      if (w.signal?.aborted) w.reject(w.signal.reason);
      return !w.signal?.aborted;
    });
    while (this.inflight < this.limit) {
      const next = this.next();
      if (!next) return;
      this.waiting = this.waiting.filter((w) => !next.includes(w));
      void this.request(next);
    }
  }

  /** The chunks of the next request, or `null` if none should start yet. */
  private next(): Waiting[] | null {
    const large = this.waiting.findIndex((w) => !this.batching || !w.small);
    // A small chunk goes first if it was asked for first.
    if (large !== 0 && this.waiting.length > 0) {
      const batch = this.nextBatch();
      if (batch) return batch;
    }
    return large < 0 ? null : [this.waiting[large]!];
  }

  private nextBatch(): Waiting[] | null {
    const batch: Waiting[] = [];
    const ids = new Set<string>();
    let bytes = 0;
    let full = false;
    for (const w of this.waiting) {
      if (!w.small) continue;
      // Two files with the same content share the chunk.
      if (!ids.has(w.id)) {
        full = ids.size === MAX_BATCH_IDS || bytes + w.bytes > MAX_BATCH_BYTES;
        if (full) break;
        ids.add(w.id);
        bytes += w.bytes;
      }
      batch.push(w);
    }
    full ||= ids.size === MAX_BATCH_IDS;
    const wait = !full && this.expected > 0 && this.smallInflight > 0;
    return wait ? null : batch;
  }

  private async request(chunks: Waiting[]): Promise<void> {
    const small = chunks[0]!.small ? 1 : 0;
    this.inflight++;
    this.smallInflight += small;
    let again: Waiting[] = [];
    try {
      const ids = [...new Set(chunks.map((w) => w.id))];
      if (ids.length === 1) {
        const envelope = await this.api.getChunk(this.vaultId, ids[0]!);
        for (const w of chunks) w.resolve(envelope);
      } else {
        again = await this.requestBatch(ids, chunks);
      }
    } catch (e) {
      for (const w of chunks) w.reject(e);
    }
    this.inflight--;
    this.smallInflight -= small;
    this.waiting.unshift(...again);
    this.start();
  }

  /** Settles what the batch answers, and returns the chunks to ask for again. */
  private async requestBatch(
    ids: string[],
    chunks: Waiting[],
  ): Promise<Waiting[]> {
    let batch: ChunkBatch;
    try {
      batch = await this.api.getChunks(this.vaultId, ids);
    } catch (e) {
      if (!isBatchUnsupported(e)) throw e;
      this.batching = false;
      return chunks;
    }
    const missing = new Set(batch.missing);
    const again: Waiting[] = [];
    for (const w of chunks) {
      const envelope = batch.chunks.get(w.id);
      if (envelope) w.resolve(envelope);
      // What the single-chunk route answers.
      else if (missing.has(w.id)) {
        w.reject(new ApiError(404, "not_found", `no chunk ${w.id}`));
      } else again.push(w);
    }
    // Asking for the rest again ends, since each batch settles some of it. If
    // this one settled nothing, the chunks go one by one.
    if (again.length === chunks.length) for (const w of again) w.small = false;
    return again;
  }
}
