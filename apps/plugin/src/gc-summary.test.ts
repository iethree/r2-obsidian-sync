import { expect, test } from "bun:test";
import { gcResultSummary, gcSummary } from "./gc-summary.ts";
import type { GcPlan } from "./sync/gc.ts";

const plan: GcPlan = {
  policy: { mode: "days", days: 30 },
  head: 120,
  pruneBefore: 100,
  cutoff: 0,
  checkpoint: { v: 1, seq: 100, files: {} },
  commitsToPrune: 99,
  checkpointsToPrune: 1,
  chunksToDelete: ["a", "b"],
  chunksKept: 1,
};

test("summarises what GC will delete", () => {
  const s = gcSummary(plan, () => "DATE");
  expect(s.nothingToDo).toBe(false);
  expect(s.lines).toEqual([
    "Retention: keep every version from the last 30 days (since DATE).",
    "History before commit 100 (of 120) will be removed: 99 commits. Each file stays available as it was at commit 100.",
    "A checkpoint of the vault at commit 100 will be uploaded.",
    "1 older checkpoint will be deleted.",
    "2 stored pieces of old file versions will be deleted; 1 piece that retained versions use will stay.",
    "Devices that have not synced since then catch up from the checkpoint. Edits they have not uploaded are kept, but may turn into conflict copies.",
    "Other devices can keep syncing: if one needs a piece that is being deleted, it uploads it again. Deleting cannot be undone.",
  ]);
});

test("says when there is nothing to do", () => {
  const all = gcSummary({
    ...plan,
    policy: { mode: "all" },
    cutoff: null,
    pruneBefore: null,
    checkpoint: null,
  });
  expect(all.nothingToDo).toBe(true);
  expect(all.lines[0]).toBe("Retention: keep every version.");
  expect(all.lines[1]).toStartWith("Every version is kept");

  const recent = gcSummary(
    { ...plan, pruneBefore: null, checkpoint: null },
    () => "DATE",
  );
  expect(recent.nothingToDo).toBe(true);
  expect(recent.lines[1]).toStartWith("No version is old enough");
});

test("summarises the result", () => {
  expect(
    gcResultSummary({
      deleted: 1,
      kept: 0,
      prunedCommits: 2,
      prunedCheckpoints: 0,
    }),
  ).toBe("Cleanup done: removed 2 commits, 0 checkpoints and 1 stored piece.");
  expect(
    gcResultSummary({
      deleted: 3,
      kept: 1,
      prunedCommits: 0,
      prunedCheckpoints: 0,
    }),
  ).toBe(
    "Cleanup done: removed 0 commits, 0 checkpoints and 3 stored pieces. Kept 1 piece that versions synced during cleanup use.",
  );
});
