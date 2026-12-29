// Writing checkpoints (plan §4.1). Every `interval` commits the engine
// uploads an encrypted snapshot of the vault, so a fresh device (or one that
// fell behind a cleanup) starts from it instead of replaying the whole log.
// Cleanup writes checkpoints too (cleanup.ts), and usually gets there first;
// these ones cover a vault whose cleanup is held up.
//
// Checkpoints go at multiples of `interval`, so devices that cross the same
// multiple race for the same seq: the loser gets 409 and does nothing. The
// snapshot is folded from the server's log, not from this device's index,
// which leaves out the paths this device excludes.

import type { VaultSubkeys } from "@privatesync/crypto";
import { ApiError, type ApiClient } from "./api.ts";
import { encodeCheckpoint } from "./codec.ts";
import { buildCheckpoint } from "./snapshot.ts";

/** Default commits between checkpoints. */
export const DEFAULT_CHECKPOINT_INTERVAL = 500;

export interface CheckpointWriterOptions {
  api: ApiClient;
  keys: Pick<VaultSubkeys, "meta">;
  vaultId: string;
  /** Commits between checkpoints. 0 turns checkpoint writing off. */
  interval: number;
}

export class CheckpointWriter {
  /** The newest checkpoint seq known to exist; -1 until asked. */
  private known = -1;

  constructor(private readonly o: CheckpointWriterOptions) {}

  /**
   * Writes the checkpoint for the newest multiple of the interval at or below
   * `lastSeq`, unless one at or above it exists. Returns the seq written, or
   * `null`. Costs no request until `lastSeq` crosses a multiple.
   */
  async maybeWrite(lastSeq: number): Promise<number | null> {
    const { api, keys, vaultId, interval } = this.o;
    if (interval <= 0) return null;
    const target = Math.floor(lastSeq / interval) * interval;
    if (target === 0 || target <= this.known) return null;
    const latest = (await api.latestCheckpoint(vaultId))?.seq ?? 0;
    this.known = Math.max(this.known, latest);
    if (target <= this.known) return null;
    try {
      const checkpoint = await buildCheckpoint(
        { api, keys, vaultId },
        latest,
        target,
      );
      await api.putCheckpoint(
        vaultId,
        target,
        encodeCheckpoint(keys, vaultId, checkpoint),
      );
    } catch (e) {
      // Another device wrote it first (409), or a cleanup went past it
      // meanwhile: then the seq is pruned, or what it is built from (410), or
      // the checkpoint before it is gone (404).
      if (!(e instanceof ApiError) || ![404, 409, 410].includes(e.status)) {
        throw e;
      }
      if (e.status === 409) this.known = target;
      return null;
    }
    this.known = target;
    return target;
  }
}
