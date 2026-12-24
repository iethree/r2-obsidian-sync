// Text previews and line diffs for the file history modal (plan §6.5). No
// Obsidian dependency, so it has tests.

import { diffComm } from "node-diff3";

/** Previews and diffs stop at this size, to keep the modal responsive. */
export const MAX_PREVIEW_BYTES = 1024 * 1024;

const decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * The bytes as text, or `null` if they are not text: invalid UTF-8, a NUL
 * byte, or over `MAX_PREVIEW_BYTES`.
 */
export function decodeText(bytes: Uint8Array): string | null {
  if (bytes.length > MAX_PREVIEW_BYTES || bytes.includes(0)) return null;
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

export type DiffLine =
  | { kind: "same" | "added" | "removed"; text: string }
  /** `count` unchanged lines left out. */
  | { kind: "skipped"; count: number };

/** Splits text into lines without their endings. */
function lines(text: string): string[] {
  if (text === "") return [];
  const out = text.split(/\r?\n/);
  if (out.at(-1) === "") out.pop();
  return out;
}

/**
 * A line diff from `before` to `after`. Runs of unchanged lines longer than
 * twice `context` are shortened to `context` lines each side of a change.
 */
export function lineDiff(
  before: string,
  after: string,
  context = 3,
): DiffLine[] {
  const full: DiffLine[] = [];
  for (const part of diffComm(lines(before), lines(after))) {
    if (part.common) {
      for (const text of part.common) full.push({ kind: "same", text });
    } else {
      for (const text of part.buffer1) full.push({ kind: "removed", text });
      for (const text of part.buffer2) full.push({ kind: "added", text });
    }
  }
  return collapse(full, context);
}

function collapse(full: DiffLine[], context: number): DiffLine[] {
  const out: DiffLine[] = [];
  let i = 0;
  while (i < full.length) {
    if (full[i]!.kind !== "same") {
      out.push(full[i++]!);
      continue;
    }
    let j = i;
    while (j < full.length && full[j]!.kind === "same") j++;
    // Keep `context` lines after the previous change and before the next.
    const keepHead = i === 0 ? 0 : context;
    const keepTail = j === full.length ? 0 : context;
    if (j - i > keepHead + keepTail) {
      out.push(...full.slice(i, i + keepHead));
      out.push({ kind: "skipped", count: j - i - keepHead - keepTail });
      out.push(...full.slice(j - keepTail, j));
    } else {
      out.push(...full.slice(i, j));
    }
    i = j;
  }
  return out;
}

/** `12 B`, `3.4 KB`, `1.2 MB`. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
