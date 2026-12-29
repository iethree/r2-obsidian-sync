// Where downloads get their chunks (plan §4.1). Every chunk download of an
// engine goes through one source, which bounds the requests in flight across
// all files. Callers only ask for a chunk by ID, so how chunks map to
// requests is decided here alone.

import type { ApiClient } from "./api.ts";
import { Limiter } from "./util.ts";

export interface ChunkSource {
  /**
   * The encrypted chunk `id`. Rejects with the signal's reason if it aborts
   * before the request starts. A request that started runs to its end.
   */
  get(id: string, signal?: AbortSignal): Promise<Uint8Array>;
}

/** One request per chunk, with at most `limit` in flight. */
export class ApiChunkSource implements ChunkSource {
  private readonly slots: Limiter;

  constructor(
    private readonly api: Pick<ApiClient, "getChunk">,
    private readonly vaultId: string,
    limit: number,
  ) {
    this.slots = new Limiter(limit);
  }

  get(id: string, signal?: AbortSignal): Promise<Uint8Array> {
    return this.slots.run(1, async () => {
      if (signal?.aborted) throw signal.reason;
      return this.api.getChunk(this.vaultId, id);
    });
  }
}
