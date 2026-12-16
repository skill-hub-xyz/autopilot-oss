import { readPlanRecord, type PlanRecord } from "@autopilot/core";
import { readNotes, type Note } from "./messages";

/**
 * A plan and how far its parts have got, read from the ticket.
 *
 * Autopilot keeps no records of its own. The plan is in its comment on the ticket, and so is
 * what became of each part: a note when a part's run starts, and a note when it ends. This
 * file reads those back.
 */
export interface PartState {
  /** The last run that was started for this part. */
  runId?: string;
  /** How that run ended, once it has. */
  ended?: Note;
  /** The pull request a run of this part opened. */
  prUrl?: string;
  /** True once a run of this part opened its pull request, or found nothing to change. */
  done: boolean;
}

export interface Chain {
  record: PlanRecord;
  /** One for each part of the plan, in the plan's order. */
  parts: PartState[];
}

/**
 * The plan on a ticket, with the state of its parts. Null when the ticket holds no intact
 * plan of its own.
 *
 * `bodies` are Autopilot's comments on the ticket, oldest first. A ticket is on its newest
 * plan and on no other. With `planRunId` the answer is null unless that planning run made
 * the newest plan: a run of a plan that has been replaced has no part in the ticket any
 * more, and nothing of it is carried on.
 */
export function readChain(
  bodies: readonly string[],
  key: string,
  issueId: string,
  planRunId?: string,
): Chain | null {
  const notes = readNotes(bodies);

  let at = -1;
  let record: PlanRecord | null = null;
  for (let i = 0; i < bodies.length; i++) {
    if (notes[i]?.kind !== "planned") continue;
    const found = readPlanRecord(bodies[i]!, key);
    // The record must be this ticket's, and the comment it sits in must be its own run's.
    if (!found || found.issueId !== issueId || found.runId !== notes[i]!.runId) continue;
    at = i;
    record = found;
  }
  if (!record) return null;
  if (planRunId !== undefined && record.runId !== planRunId) return null;

  const parts: PartState[] = record.plan.parts.map(() => ({ done: false }));
  const partOf = new Map<string, number>();
  for (let i = at + 1; i < notes.length; i++) {
    const note = notes[i];
    if (!note) continue;
    if (note.kind === "planned") break;
    if (note.kind === "part_started") {
      if (note.of !== parts.length || note.part === undefined) continue;
      partOf.set(note.runId, note.part - 1);
      const part = parts[note.part - 1]!;
      part.runId = note.runId;
      part.ended = undefined;
      continue;
    }
    const index = partOf.get(note.runId);
    if (index === undefined || note.state !== "ended") continue;
    const part = parts[index]!;
    if (part.runId === note.runId) part.ended = note;
    if (note.kind === "pr_opened") {
      part.prUrl = note.prUrl;
      part.done = true;
    } else if (note.kind === "no_changes") {
      part.done = true;
    }
  }
  return { record, parts };
}

/** The first part that still has to be done. Null when every part is. */
export function firstOpenPart(chain: Chain): number | null {
  const index = chain.parts.findIndex((part) => !part.done);
  return index === -1 ? null : index;
}
