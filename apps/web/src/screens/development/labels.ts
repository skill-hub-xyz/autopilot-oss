import type { CheckState, CodexVerdict, FeatureRun, PartStage, ReviewState, Reviewer } from "../../api/types";
import type { Tone } from "../../lib/labels";

/** Development's and Feature detail's words for the server's values, and their colours. */

interface Mark {
  tone: Tone;
  label: string;
}

const STAGE: Record<PartStage, Mark> = {
  queued: { tone: "neutral", label: "Queued" },
  held: { tone: "neutral", label: "Held" },
  implementing: { tone: "primary", label: "Implementing" },
  waiting: { tone: "neutral", label: "Waiting its turn" },
  stopped: { tone: "error", label: "Stopped" },
  no_pull: { tone: "archived", label: "No pull request" },
  open: { tone: "pending", label: "Open" },
  fixing_conflicts: { tone: "primary", label: "Fixing conflicts" },
  merging: { tone: "primary", label: "Merging after fix" },
  checks_running: { tone: "primary", label: "Checks running" },
  checks_failed: { tone: "error", label: "Checks failed" },
  changes_asked: { tone: "attention", label: "Changes asked" },
  ready_to_merge: { tone: "pending", label: "Ready to merge" },
  merged: { tone: "completed", label: "Merged" },
  closed: { tone: "archived", label: "Closed" },
};

// A newer server may send a value this app does not know: then the value itself is shown.
export const stageMark = (stage: PartStage): Mark => STAGE[stage] ?? { tone: "neutral", label: stage };

const CHECKS: Record<CheckState, Mark> = {
  passed: { tone: "success", label: "Passed" },
  failed: { tone: "error", label: "Failed" },
  running: { tone: "primary", label: "Running" },
  none: { tone: "neutral", label: "No checks" },
};

/**
 * Checks GitHub gave before but not just now are not known: whatever they said, the mark says
 * that, and never "Passed".
 */
export const checksMark = (checks: CheckState, stale = false): Mark =>
  stale ? { tone: "neutral", label: "Not known just now" } : (CHECKS[checks] ?? { tone: "neutral", label: checks });

/** "Codex approved", "Changes asked", "Waiting", "None yet". */
export function reviewText(review: ReviewState, by: Reviewer | null): Mark {
  const codex = by === "codex";
  switch (review) {
    case "approved":
      return { tone: "success", label: codex ? "Codex approved" : "Approved" };
    case "changes":
      return { tone: "attention", label: codex ? "Codex asked for changes" : "Changes asked" };
    case "waiting":
      return { tone: "pending", label: "Waiting" };
    default:
      return { tone: "neutral", label: "None yet" };
  }
}

const VERDICT: Record<CodexVerdict["verdict"], Mark> = {
  approve: { tone: "success", label: "Approved" },
  request_changes: { tone: "attention", label: "Changes requested" },
  none: { tone: "neutral", label: "No verdict" },
  did_not_run: { tone: "neutral", label: "Did not run" },
};

export const verdictMark = (verdict: CodexVerdict["verdict"]): Mark =>
  VERDICT[verdict] ?? { tone: "neutral", label: verdict };

const OUTCOME: Record<FeatureRun["outcome"], string> = {
  running: "running",
  pull_request: "opened a pull request",
  no_changes: "no changes",
  stopped: "stopped",
  timed_out: "timed out",
  failed: "failed",
  planned: "planned",
};

export const outcomeText = (outcome: FeatureRun["outcome"]): string => OUTCOME[outcome] ?? outcome;

/** "18 min", "1 h 5 min", "40 s": how long a run took. Empty when it cannot be told. */
export function durationText(startedAt: string | null, endedAt: string | null, now: number): string {
  const start = Date.parse(startedAt ?? "");
  const end = endedAt === null ? now : Date.parse(endedAt);
  if (Number.isNaN(start) || Number.isNaN(end) || end < start) return "";
  const seconds = Math.round((end - start) / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours} h` : `${hours} h ${minutes % 60} min`;
}

/** The repository's own name, without its owner: "api". */
export const shortName = (fullName: string) => fullName.split("/").pop() ?? fullName;
