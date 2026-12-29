// Conflict handling (plan §4.3): the `ConflictResolver` interface, the
// keep-both policy and conflict copy names. The engine's default resolver,
// the three-way merge for text files, is in merge.ts.

/** A remote version of the file, downloadable on demand. */
export interface ConflictVersion {
  sha256: string;
  size: number;
  chunks: string[];
  /**
   * The version's content, with its hash checked: from this device if it is
   * the base and stored here, else downloaded.
   */
  load(): Promise<Uint8Array>;
}

/**
 * A remote put arrived for `path` while the file had a local change not yet
 * pushed, and the two contents differ.
 */
export interface ConflictInput {
  path: string;
  /** The local file as it is now. */
  local: Uint8Array;
  /** The incoming version, and who made it. */
  remote: ConflictVersion & { deviceId: string; ts: number };
  /**
   * The version both sides started from: what this device last synced for
   * `path`. `null` if the file was new on both sides.
   */
  base: ConflictVersion | null;
}

export type ConflictResolution =
  /** Keep the local file and write the remote version as a conflict copy. */
  | { kind: "copy" }
  /**
   * Replace the local file with `data`, which includes both sides' changes.
   * It is pushed as a normal edit on top of the remote version.
   */
  | { kind: "merged"; data: Uint8Array };

export interface ConflictResolver {
  /**
   * Whether `resolve` could use the base of a file with this path and size.
   * The engine keeps the last synced content of those files on the device
   * (merge-bases.ts). Without this method it keeps none.
   */
  usesBase?(path: string, size: number): boolean;
  resolve(conflict: ConflictInput): Promise<ConflictResolution>;
}

/** Always keeps both versions. */
export const keepBothResolver: ConflictResolver = {
  resolve: async () => ({ kind: "copy" }),
};

/**
 * `dir/name (conflict <device> <yyyy-mm-dd hh.mm>).ext`, in local time.
 * `attempt` > 1 adds a counter, for when that name is taken.
 */
export function conflictCopyPath(
  path: string,
  device: string,
  ts: number,
  attempt = 1,
): string {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const base = path.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  const [stem, ext] =
    dot > 0 ? [base.slice(0, dot), base.slice(dot)] : [base, ""];
  const d = new Date(ts);
  const two = (n: number) => String(n).padStart(2, "0");
  const when =
    `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ` +
    `${two(d.getHours())}.${two(d.getMinutes())}`;
  const counter = attempt > 1 ? ` ${attempt}` : "";
  return `${dir}${stem} (conflict ${device} ${when}${counter})${ext}`;
}
