// Three-way merge for text files (plan §4.3). When both sides edited a text
// file, the edits are merged line by line against the version both started
// from. A merge that would need conflict markers falls back to a conflict copy.

import { diff3Merge } from "node-diff3";
import type {
  ConflictInput,
  ConflictResolution,
  ConflictResolver,
} from "./conflict.ts";

/** Extensions the merge resolver treats as text (plan §4.3). */
export const MERGEABLE_EXTENSIONS: readonly string[] = [
  ".md",
  ".canvas",
  ".txt",
  ".json",
];

/** Extensions whose merged result must still parse as JSON. */
const JSON_EXTENSIONS = new Set([".canvas", ".json"]);

/** Files bigger than this on any side are not merged. Default 2 MiB. */
const DEFAULT_MAX_MERGE_BYTES = 2 * 1024 * 1024;

export interface MergeResolverOptions {
  /** Extensions to merge, lower case with the dot. Default `MERGEABLE_EXTENSIONS`. */
  extensions?: readonly string[];
  /** Files bigger than this on any side get a conflict copy instead. */
  maxBytes?: number;
}

/** The lower-case extension of `path` with its dot, or `""`. */
function extensionOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

/** Splits text into lines, each keeping its line ending. */
function lines(text: string): string[] {
  return text === "" ? [] : text.split(/(?<=\n)/);
}

/**
 * Merges the changes from `base` to `local` and from `base` to `remote`, line
 * by line. Returns `null` if both sides changed the same lines differently.
 * Changes both sides made identically are kept once.
 */
export function mergeText(
  base: string,
  local: string,
  remote: string,
): string | null {
  const regions = diff3Merge(lines(local), lines(base), lines(remote));
  let out = "";
  for (const region of regions) {
    if (region.conflict) return null;
    out += region.ok.join("");
  }
  return out;
}

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

/** Decodes UTF-8, or returns `null` if the bytes are not valid UTF-8. */
function decodeText(data: Uint8Array): string | null {
  try {
    return decoder.decode(data);
  } catch {
    return null;
  }
}

function parsesAsJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Merges both sides' edits to a text file against the version both started
 * from. Writes a conflict copy instead when the file is not text, either side
 * is too big, there is no base (the file was new on both sides, or neither
 * this device nor the server has it), the edits overlap, or a merged `.json`/`.canvas` file no
 * longer parses.
 */
export function mergeResolver(
  options: MergeResolverOptions = {},
): ConflictResolver {
  const extensions = new Set(options.extensions ?? MERGEABLE_EXTENSIONS);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_MERGE_BYTES;
  const copy: ConflictResolution = { kind: "copy" };

  return {
    usesBase: (path, size) =>
      size <= maxBytes && extensions.has(extensionOf(path)),
    async resolve(input: ConflictInput): Promise<ConflictResolution> {
      const ext = extensionOf(input.path);
      const { base, remote } = input;
      if (!extensions.has(ext) || !base) return copy;
      if (Math.max(input.local.length, remote.size, base.size) > maxBytes) {
        return copy;
      }
      const remoteData = await remote.load();
      // Neither on this device nor on the server. Without a base, keep both.
      const baseData = await base.load().catch(() => null);
      if (!baseData) return copy;
      const baseText = decodeText(baseData);
      const localText = decodeText(input.local);
      const remoteText = decodeText(remoteData);
      if (baseText === null || localText === null || remoteText === null) {
        return copy;
      }
      const merged = mergeText(baseText, localText, remoteText);
      if (merged === null) return copy;
      if (
        JSON_EXTENSIONS.has(ext) &&
        parsesAsJson(localText) &&
        parsesAsJson(remoteText) &&
        !parsesAsJson(merged)
      ) {
        return copy;
      }
      return { kind: "merged", data: encoder.encode(merged) };
    },
  };
}
