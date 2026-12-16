import type { MergePass } from "@autopilot/core/security/node";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import type { Applied } from "./apply";
import { fixLoopStep, followTickets } from "./fix-loop";
import { noteMerge } from "./notify";
import { scheduleStep } from "./schedule";
import { settleLostScans } from "./scans";
import { ticketRule } from "./ticket-rule";

/**
 * Where the parts of Security that are built apart meet, so that none of them edits another's
 * file.
 *
 * - After every merge of a look into the kept findings (applyPass), each of the functions
 *   listed in afterMerge is called with what the merge found.
 * - On every tick of the control function (once a minute), each of the functions listed in
 *   tickSteps is called.
 *
 * Each is in a file of its own. None may fail the merge or the tick:
 * what one throws is noted and the next is called. The lists are read when they are used, not
 * when this file is loaded, so the files may import each other in any order.
 *
 * Each must be short. The function answers within a minute, and a merge is part of a worker's
 * call: what follows it does a bounded piece of work (a few tickets, one alert), and leaves
 * the rest for the tick. A tick's step starts a few things and comes back; the next minute
 * starts the next few.
 */

/** What a merge hands on: the look, and what it left behind. */
export interface Merged {
  pass: MergePass;
  applied: Applied;
}

/** Called after a merge. `applied.fresh` is what was seen for the first time, `back` what was fixed and is seen again. */
export type AfterMerge = (deps: Deps, merged: Merged) => Promise<void>;

/** Called once a minute. It gives a few words on what it did for the tick's outcome, or "" for nothing. */
/** What the tick knows: whether the Linear team set in Settings has been read on this copy yet. */
export interface TickContext {
  teamKnown: boolean;
}

export type TickStep = (deps: Deps, context?: TickContext) => Promise<string>;

const afterMerge = (): readonly NamedHook<AfterMerge>[] => [
  // A ticket by itself for each new critical or high finding, when the rule is on.
  { name: "ticket rule", run: ticketRule },
  // The alert for a new critical finding, and the day's line of the trend.
  { name: "alert and trend", run: noteMerge },
  // Every open finding's ticket on the fix loop's list, should its first write have failed.
  { name: "fix loop's list", run: followTickets },
];

const tickSteps = (): readonly NamedHook<TickStep>[] => [
  // Scans that never reported are said to have failed, so their repository can be scanned again.
  { name: "lost scans", run: settleLostScans },
  // The scans and the gathering of the data that are due.
  { name: "schedule", run: scheduleStep },
  // Findings whose pull request was merged or closed, and the scan that proves a fix.
  { name: "fix loop", run: fixLoopStep },
];

/** What is called after a merge, and on the tick: each with a name for the note when it fails. */
export interface NamedHook<T> {
  name: string;
  run: T;
}

/** Calls each of what follows a merge. `hooks` is for tests: left out, it is the list above. */
export async function runAfterMerge(
  deps: Deps,
  merged: Merged,
  hooks: readonly NamedHook<AfterMerge>[] = afterMerge(),
): Promise<void> {
  for (const hook of hooks) {
    try {
      await hook.run(deps, merged);
    } catch (error) {
      deps.recent.note("security", `after the merge for ${merged.pass.repo}, the ${hook.name} failed: ${safeReason(error)}`);
    }
  }
}

/** How long Security's part of a tick may take before no further step is begun, in ms. */
export const TICK_BUDGET_MS = 25_000;

/**
 * Security's part of the tick. It never fails, and without a bucket it does nothing at all.
 * What it did, in a few words, or "" when it did nothing. `steps` is for tests: left out, it
 * is the list above.
 */
export async function securityTick(
  deps: Deps,
  steps: readonly NamedHook<TickStep>[] = tickSteps(),
  context: TickContext = { teamKnown: true },
): Promise<string> {
  if (!deps.ui.security.objects) return "";
  const began = deps.now();
  const said: string[] = [];
  for (const step of steps) {
    if (deps.now() - began > TICK_BUDGET_MS) {
      deps.recent.note("security", `the tick ran out of time before the ${step.name}`);
      break;
    }
    try {
      const did = await step.run(deps, context);
      if (did !== "") said.push(did);
    } catch (error) {
      deps.recent.note("security", `the ${step.name} failed on the tick: ${safeReason(error)}`);
    }
  }
  return said.join("; ");
}
