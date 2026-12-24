// The text of the GC dry run and result (plan §4.4, §6.5). Kept apart from
// the modal so it has no Obsidian dependency and can be tested.

import { describePolicy, type GcPlan, type GcResult } from "./sync/gc.ts";

export interface GcSummary {
  /** True when running GC would change nothing. */
  nothingToDo: boolean;
  lines: string[];
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

export function gcSummary(
  plan: GcPlan,
  formatDate: (ms: number) => string = (ms) => new Date(ms).toLocaleString(),
): GcSummary {
  const policy = describePolicy(plan.policy);
  const lines = [
    plan.cutoff === null
      ? `Retention: ${policy}.`
      : `Retention: ${policy} (since ${formatDate(plan.cutoff)}).`,
  ];
  if (plan.pruneBefore === null) {
    lines.push(
      plan.policy.mode === "all"
        ? "Every version is kept, so there is nothing to delete. Choose a shorter history in the settings to free space."
        : "No version is old enough to drop, so there is nothing to delete.",
    );
    return { nothingToDo: true, lines };
  }
  const p = plan.pruneBefore;
  lines.push(
    `History before commit ${p} (of ${plan.head}) will be removed: ${plural(plan.commitsToPrune, "commit")}. Each file stays available as it was at commit ${p}.`,
  );
  if (plan.checkpoint) {
    lines.push(`A checkpoint of the vault at commit ${p} will be uploaded.`);
  }
  if (plan.checkpointsToPrune > 0) {
    lines.push(
      `${plural(plan.checkpointsToPrune, "older checkpoint")} will be deleted.`,
    );
  }
  lines.push(
    `${plural(plan.chunksToDelete.length, "stored piece")} of old file versions will be deleted; ${plural(plan.chunksKept, "piece")} that retained versions use will stay.`,
    "Devices that have not synced since then catch up from the checkpoint. Edits they have not uploaded are kept, but may turn into conflict copies.",
    "Other devices can keep syncing: if one needs a piece that is being deleted, it uploads it again. Deleting cannot be undone.",
  );
  return { nothingToDo: false, lines };
}

export function gcResultSummary(r: GcResult): string {
  const done = `Cleanup done: removed ${plural(r.prunedCommits, "commit")}, ${plural(r.prunedCheckpoints, "checkpoint")} and ${plural(r.deleted, "stored piece")}.`;
  if (r.kept === 0) return done;
  return `${done} Kept ${plural(r.kept, "piece")} that versions synced during cleanup use.`;
}
