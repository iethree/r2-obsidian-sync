// Planning a pull (plan §4.1): folds the latest checkpoint, if the device
// needs it, and every pending commit into the net change per file. The engine
// then applies the plan, so it downloads only the final version of each file.
// Nothing here touches the vault or downloads chunks.
//
// The planner follows files, not paths: a file keeps its identity through
// renames and edits, and ends where a delete or another file replaces it. So
// a chain of renames is one local move, and a file deleted and created again
// is a new file. Commits are folded one at a time and only touched paths are
// kept, so memory grows with the files changed, not with the commits.
//
// Resuming. `lastSeq` stays put until the whole plan is applied, so after an
// interruption the same commits are folded again, over an index in which some
// files are already done. Two things keep that right:
//
// - A record whose `syncedSeq` is after `lastSeq` was written by the
//   interrupted pull. It holds the state of its path at that seq, so it does
//   not count before that and wins over the fold from then on.
// - A renamed file's version may be known only from the index, under a path
//   the interrupted pull already changed. `UnfinishedPull` keeps every
//   renamed file's version, and where the file is now, until the pull is done.

import type { Commit } from "@privatesync/protocol";
import type { SnapshotFiles } from "./snapshot.ts";
import {
  type FileRecord,
  type MovedFile,
  type Origin,
  type SyncedVersion,
  syncedOf,
  type UnfinishedPull,
} from "./types.ts";

/** Device name used for changes whose author the log no longer tells. */
const UNKNOWN_DEVICE = "remote";

/** A file to delete locally. */
export interface PlannedDelete {
  path: string;
  origin: Origin;
}

/** A file the device has at `from`, to be moved to `to` as it is. */
export interface PlannedMove {
  from: string;
  to: string;
  origin: Origin;
}

/** The final version of the file at `path`. */
export interface PlannedPut {
  path: string;
  version: SyncedVersion;
  /** Who wrote the version, if the log tells; else who last moved the file. */
  origin: Origin;
  /**
   * The file at `path` is not the one the device last synced there: that one
   * was deleted. So its version is no merge base for this one.
   */
  fresh: boolean;
}

/**
 * The net change from the index to the server's state at `seq`. The steps
 * are applied in order: deletes, moves, puts. Only puts download anything,
 * and no two of them share a path.
 */
export interface PullPlan {
  seq: number;
  /** Commits folded into the plan. */
  commits: number;
  deletes: PlannedDelete[];
  /**
   * Moves in the order that frees each destination first: a step's
   * destination is the source of the step before it. In a `cycle` (two files
   * that swapped names, say) that also holds from the first step to the last,
   * so nothing is free to begin with.
   */
  moves: { cycle: boolean; steps: PlannedMove[] }[];
  /** One per file that changed or moved. */
  puts: PlannedPut[];
  /** What a resumed pull needs to know about the renamed files. */
  moved: Map<string, MovedFile>;
}

export interface PullPlannerOptions {
  index: ReadonlyMap<string, FileRecord>;
  /** The seq the plan starts from: `lastSeq`, or the checkpoint's. */
  seq: number;
  /** The checkpoint at `seq`, if the plan starts from one. */
  checkpoint?: SnapshotFiles;
  /** Left by an interrupted pull. */
  unfinished?: UnfinishedPull;
  isExcluded: (path: string) => boolean;
  now: number;
}

/** What the server has at a path, as of commit `seq`. */
interface Entry {
  /** `null`: no file. */
  version: SyncedVersion | null;
  seq: number;
  origin: Origin | null;
  /** The index path that holds this file now. `null`: the device lacks it. */
  source: string | null;
  /** Whether a rename brought the file to this path. */
  moved: boolean;
}

export class PullPlanner {
  private readonly touched = new Map<string, Entry>();
  /** Files that ended, by index path, and the change that ended them. */
  private readonly ended = new Map<string, Origin>();
  private readonly unfinished: UnfinishedPull | undefined;
  private last: number;
  private commits = 0;

  constructor(private readonly o: PullPlannerOptions) {
    this.last = o.seq;
    const { checkpoint, index, seq, unfinished } = o;
    // A checkpoint already includes what an older pull moved.
    if (unfinished && (!checkpoint || unfinished.seq > seq)) {
      this.unfinished = unfinished;
    }
    if (!checkpoint) return;
    const gone = { version: null, seq, origin: null, source: null };
    for (const [path, rec] of index) {
      if (syncedOf(rec) && !checkpoint.has(path)) {
        this.touched.set(path, { ...gone, moved: false });
      }
    }
    for (const [path, file] of checkpoint) {
      const synced = syncedOf(index.get(path));
      this.touched.set(path, {
        version: { ...file, seq },
        seq,
        origin: null,
        source: synced && synced.seq <= seq ? path : null,
        moved: false,
      });
    }
  }

  /** The last commit folded, or where the plan starts. */
  get seq(): number {
    return this.last;
  }

  /** Folds the next commit. */
  add(seq: number, commit: Commit): void {
    const origin: Origin = { seq, deviceId: commit.deviceId, ts: commit.ts };
    const gone = { version: null, seq, origin, source: null, moved: false };
    for (const change of commit.changes) {
      switch (change.op) {
        case "put": {
          const file = this.before(change.path, seq);
          this.touched.set(change.path, {
            version: {
              seq,
              sha256: change.sha256,
              size: change.size,
              chunks: change.chunks,
              mtime: change.mtime,
            },
            seq,
            origin,
            source: file?.version ? file.source : null,
            moved: file?.version ? file.moved : false,
          });
          break;
        }
        case "delete":
          this.end(this.before(change.path, seq), origin);
          this.touched.set(change.path, gone);
          break;
        case "rename": {
          const file = this.before(change.from, seq);
          // Unknown content: `from` was excluded when it arrived, or an
          // interrupted pull already moved it and knows where it went.
          if (!file?.version) break;
          this.end(this.before(change.to, seq), origin);
          this.touched.set(change.from, gone);
          this.touched.set(change.to, {
            version: { ...file.version, seq },
            seq,
            origin: file.origin ?? origin,
            source: file.source,
            moved: true,
          });
          break;
        }
      }
    }
    this.last = seq;
    this.commits++;
  }

  /** The net change of everything folded so far. */
  finish(): PullPlan {
    const { index, isExcluded } = this.o;
    const paths = new Set([
      ...this.touched.keys(),
      ...(this.unfinished?.moved.keys() ?? []),
      ...this.ended.keys(),
    ]);
    const puts: PlannedPut[] = [];
    const moves: PlannedMove[] = [];
    const moved = new Map<string, MovedFile>();
    /** Paths where a new file takes the place of the one synced there. */
    const replaced = new Set<string>();
    const kept = new Set<string>();
    for (const path of paths) {
      if (isExcluded(path)) continue;
      const file = this.before(path, Number.POSITIVE_INFINITY);
      if (!file?.version) continue;
      const source =
        file.source !== null &&
        !isExcluded(file.source) &&
        !kept.has(file.source) &&
        syncedOf(index.get(file.source))
          ? file.source
          : null;
      const origin = file.origin ?? this.unknownOrigin(file.seq);
      puts.push({
        path,
        version: file.version,
        origin,
        fresh: source === null,
      });
      if (source === null) replaced.add(path);
      else kept.add(source);
      if (source !== null && source !== path) {
        moves.push({ from: source, to: path, origin });
      }
      if (file.moved) {
        moved.set(path, {
          version: file.version,
          origin: file.origin,
          from: source,
        });
      }
    }
    const deletes: PlannedDelete[] = [];
    for (const path of paths) {
      if (isExcluded(path) || kept.has(path) || replaced.has(path)) continue;
      if (!syncedOf(index.get(path))) continue;
      const origin = this.ended.get(path) ?? this.touched.get(path)?.origin;
      deletes.push({ path, origin: origin ?? this.unknownOrigin(this.last) });
    }
    return {
      seq: this.last,
      commits: this.commits,
      deletes,
      moves: orderMoves(moves),
      puts,
      moved,
    };
  }

  /** The state of `path` just before commit `seq`. */
  private before(path: string, seq: number): Entry | null {
    const entry = this.touched.get(path);
    const u = this.unfinished;
    if (u && u.seq < seq && (!entry || entry.seq <= u.seq)) {
      const m = u.moved.get(path);
      if (m) {
        const { version, origin, from } = m;
        return { version, seq: u.seq, origin, source: from, moved: true };
      }
    }
    const synced = syncedOf(this.o.index.get(path));
    if (synced && synced.seq < seq && (!entry || synced.seq >= entry.seq)) {
      return {
        version: synced,
        seq: synced.seq,
        origin: entry?.origin ?? null,
        source: path,
        moved: false,
      };
    }
    return entry ?? null;
  }

  private end(file: Entry | null, origin: Origin): void {
    if (file?.version && file.source !== null) {
      this.ended.set(file.source, origin);
    }
  }

  private unknownOrigin(seq: number): Origin {
    return { seq, deviceId: UNKNOWN_DEVICE, ts: this.o.now };
  }
}

/**
 * Orders moves so that each destination is free when its turn comes: in a→b,
 * b→c the second goes first. Sources are distinct, and so are destinations,
 * so the moves form separate chains and cycles.
 */
export function orderMoves(moves: readonly PlannedMove[]): PullPlan["moves"] {
  const bySource = new Map(moves.map((m) => [m.from, m]));
  const destinations = new Set(moves.map((m) => m.to));
  const follow = (first: PlannedMove): PlannedMove[] => {
    const steps: PlannedMove[] = [];
    for (let m: PlannedMove | undefined = first; m; m = bySource.get(m.to)) {
      bySource.delete(m.from);
      steps.push(m);
    }
    return steps;
  };
  const out: PullPlan["moves"] = [];
  for (const m of moves) {
    if (destinations.has(m.from)) continue;
    out.push({ cycle: false, steps: follow(m).reverse() });
  }
  // What is left has no start: cycles.
  for (const m of moves) {
    if (bySource.has(m.from)) {
      out.push({ cycle: true, steps: follow(m).reverse() });
    }
  }
  return out;
}
