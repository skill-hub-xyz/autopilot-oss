import type { CiStatus } from "../../api/types";
import type { Tone } from "../../lib/labels";

/** How a run, a job or a step went, in words and in the status system's colours. */
const CI: Record<CiStatus, { label: string; tone: Tone; pulse?: boolean }> = {
  queued: { label: "Queued", tone: "neutral" },
  running: { label: "Running", tone: "primary", pulse: true },
  passed: { label: "Passed", tone: "success" },
  failed: { label: "Failed", tone: "error" },
  fixed: { label: "Failed · fixed", tone: "completed" },
  cancelled: { label: "Cancelled", tone: "archived" },
  skipped: { label: "Skipped", tone: "archived" },
  needs_input: { label: "Needs input", tone: "attention" },
  unknown: { label: "Not known", tone: "neutral" },
};

export const ciOf = (status: CiStatus) => CI[status] ?? CI.unknown;

/** Whether a run is still going: queued or running. */
export const isGoing = (status: CiStatus) => status === "queued" || status === "running";
