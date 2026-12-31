import {
  USAGE_ROLLUP_KEY,
  addToRollup,
  readLimitWaits,
  readUsage,
  readUsageRollup,
  readSignInSeen,
  readClaudePlan,
  runLost,
  runOpened,
  unreadableRollupKey,
  usageWindow,
  type LimitWait,
  type ReadingFromKind,
  type RollupTicket,
  type SessionUsage,
  type UsageRollup,
  type UsageWindow,
  type ClaudePlan,
  type PlanId,
  mergeRollups,
  planIdOf,
  planRollupKey,
  runRecordKey,
  readRunRecord,
} from "@autopilot/core";
import { safeReason } from "./errors";
import { keepReadings } from "./plan-limit";
import { keepSeen } from "./usage-status";
import type { Deps } from "./ports";
import { triedAgain } from "./try-again";
import { moveStamp } from "./stamp";
import { AGAIN, untilWritten } from "./web/tickets/record";
import { readPeople } from "./web/team/people";

/**
 * What runs used, added up for Runners' "Used in the last 30 days" (core's usage-rollup.ts).
 *
 * When a run (or a review task) hands in its result, its record is added to one document in the
 * bucket's config/ folder, by a conditional write over the version read, tried again when another
 * copy of the function wrote first (untilWritten). Keyed by run: adding a run twice changes
 * nothing. Only Put and Get: nothing is deleted, older days fall out of the document as it is
 * written. Keeping it never fails the result: a failure is noted for the self-check, and the
 * runs it missed are missing from the card only.
 */

const WHERE = "usage";

/** What a run hands in besides what it used: where it ran, and its waits on the plan's limit. */
export interface HandedIn {
  ticket: string | null;
  repo: string | null;
  waits: readonly LimitWait[];
  /** A read of the plan's limit: its use and readings count, but it is not a run (core's RunFacts.notARun). */
  notARun?: boolean;
  /** Whose Claude plan it used (Team, step 3): its sums go to that plan's. Left out: the shared one. */
  plan?: ClaudePlan | null;
}

/**
 * Changes the roll-up by a conditional write over the version read. A document that is there and
 * cannot be read is copied beside it (USAGE_ROLLUP_UNREADABLE, noted) before it is started again;
 * when that copy cannot be written, nothing is written. True when it changed. A write that fails
 * is tried again (try-again.ts), unless `once`: for a caller that is asked again anyway.
 */
export async function changeRollup(deps: Deps, change: (doc: UsageRollup | null) => UsageRollup | null, once = false, plan: PlanId = "shared"): Promise<boolean> {
  const objects = deps.ui.development.writes;
  if (!objects) return false;
  // Each Claude plan has its own sums (Team, step 4): the shared token's are the ones kept before.
  const key = planRollupKey(plan);
  const tried = once ? <T,>(_deps: Deps, one: () => Promise<T>) => one() : triedAgain;
  return tried(deps, () => untilWritten(deps, async () => {
    const there = await objects.getJsonTagged(key);
    const doc = there === null ? null : readUsageRollup(there.value);
    if (there !== null && doc === null) {
      const copy = unreadableRollupKey(deps.now());
      try {
        await objects.putJsonIf(copy, there.value, { ifNoneMatch: "*" });
        deps.recent.note(WHERE, `the daily sums could not be read: kept as ${copy}, and started again`);
      } catch (error) {
        deps.recent.note(WHERE, `the daily sums could not be read, nor kept aside, so they were left as they are: ${safeReason(error)}`);
        return false;
      }
    }
    const next = change(doc);
    if (next === null) return false;
    const condition = there === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: there.etag };
    return (await objects.putJsonIf(key, next, condition)) !== null ? true : AGAIN;
  }));
}

/**
 * Adds a run's record to the roll-up, with its cuts, its waits and its readings of the weekly
 * window when `handedIn` is given (a ticket's run). Never throws.
 */
export async function keepUsage(deps: Deps, runId: string, sessions: readonly SessionUsage[], handedIn?: HandedIn): Promise<void> {
  if (sessions.length === 0 && handedIn === undefined) return;
  try {
    const notes: string[] = [];
    const readings = sessions.flatMap((one) => one.limits ?? []);
    const facts =
      handedIn === undefined ? undefined : { ticket: handedIn.ticket, repo: handedIn.repo, waits: handedIn.waits, readings, ...(handedIn.notARun ? { notARun: true } : {}) };
    const changed = await changeRollup(
      deps,
      (doc) => {
        notes.length = 0;
        return addToRollup(doc, runId, deps.now(), sessions, facts, notes);
      },
      false,
      planIdOf(handedIn?.plan),
    );
    for (const line of notes) deps.recent.note(WHERE, line);
    if (changed) await moveStamp(deps).catch(() => undefined);
  } catch (error) {
    deps.recent.note(WHERE, `what run ${runId} used was not added to the daily sums: ${safeReason(error)}`);
  }
}

/**
 * What a task of no ticket's run used (an explanation, a draft, a fix of conflicts, a test of
 * Claude and Codex), handed in on its result as `usage`: added to the daily sums, cut by the
 * repository it knows, and its readings of the plan's limit kept. Never throws.
 */
export async function keepTaskUsage(
  deps: Deps,
  runId: string,
  body: unknown,
  where: { ticket: string | null; repo: string | null },
  how: { from?: ReadingFromKind } = {},
): Promise<void> {
  const given = typeof body === "object" && body !== null ? (body as { usage?: unknown; waits?: unknown; signIn?: unknown; claudePlan?: unknown }) : {};
  // How its Claude Code and Codex signed in, as the worker saw them; a person's own token, with them.
  const plan = readClaudePlan(given.claudePlan);
  await keepSeen(deps, readSignInSeen(given.signIn), plan);
  const used = readUsage(given.usage) ?? [];
  // Its waits on the plan's limit: no ticket's, so they count in the hours, not among the tickets.
  const waits = readLimitWaits(given.waits) ?? [];
  if (used.length === 0 && waits.length === 0) return;
  // A read of the plan is not a run: it adds no by-run row and counts in no count of runs. Its use
  // and readings go to the plan it used (Team, step 4).
  await keepUsage(deps, runId, used, { ...where, waits, plan, ...(how.from === "read" ? { notARun: true } : {}) });
  if (used.length > 0) await keepReadings(deps, runId, used, { from: how.from ?? "run", ticket: where.ticket, plan: planIdOf(plan) });
}

/** A run's task has started: it is open, on the plan it uses, until it hands in its result. Never throws. */
export async function openRun(deps: Deps, runId: string, ticket?: RollupTicket, plan?: ClaudePlan | null): Promise<void> {
  try {
    await changeRollup(deps, (doc) => runOpened(doc, runId, deps.now(), ticket), false, planIdOf(plan));
  } catch (error) {
    deps.recent.note(WHERE, `the start of run ${runId} was not noted in the daily sums: ${safeReason(error)}`);
  }
}

/**
 * A run's task was found stopped: when it is still open (it never handed in), it is closed as
 * lost. Nothing when it handed in or is not open. Never throws.
 */
export async function closeStoppedRun(deps: Deps, runId: string): Promise<void> {
  try {
    // It is open on the plan it uses, as its record says (a run from before records none: shared).
    const plan = await planOfRun(deps, runId);
    // One try: whoever finds a stopped task looks again the next minute, and must not be held up.
    await changeRollup(deps, (doc) => runLost(doc, runId, deps.now()), true, plan);
  } catch (error) {
    deps.recent.note(WHERE, `stopped run ${runId} was not closed in the daily sums: ${safeReason(error)}`);
  }
}

/** The plan a run used, as its record says. The shared one when it says none, or cannot be read. */
async function planOfRun(deps: Deps, runId: string): Promise<PlanId> {
  const objects = deps.ui.development.writes;
  if (!objects) return "shared";
  const there = await objects.getJsonTagged(runRecordKey(runId)).catch(() => null);
  return planIdOf(readRunRecord(there?.value ?? null, runId)?.plan);
}

/** Everyone who may have a Claude plan of their own: the people kept in people.json, by GitHub id. None when it cannot be read. */
export async function planPeople(deps: Deps): Promise<number[]> {
  const doc = await readPeople(deps).catch(() => null);
  return Object.keys(doc?.people ?? {})
    .map(Number)
    .filter((id) => Number.isSafeInteger(id) && id > 0);
}

/**
 * One plan's sums. Null when there are none yet. Throws when the bucket cannot be read, and when
 * they are there and do not read: never none, so every page says they could not be read (the next
 * write copies them aside before it starts them again: changeRollup).
 */
export async function readRollup(deps: Deps, plan: PlanId): Promise<UsageRollup | null> {
  const objects = deps.ui.development.writes;
  if (!objects) return null;
  const key = planRollupKey(plan);
  const there = await objects.getJsonTagged(key);
  if (there === null) return null;
  const doc = readUsageRollup(there.value);
  if (doc === null) throw new Error(`${key} is there and does not read`);
  return doc;
}

/**
 * Every plan's sums, by plan: the shared token's, and each person's own that has any (Team, step
 * 4). `people` are the GitHub ids that may have a plan of their own: everyone kept in people.json.
 * Throws when the bucket cannot be read, or one plan's sums do not read: the team's totals are
 * never shown without a plan.
 */
export async function readAllRollups(deps: Deps, people: readonly number[]): Promise<Map<PlanId, UsageRollup>> {
  const plans: PlanId[] = ["shared", ...new Set(people)];
  const read = await Promise.all(plans.map(async (plan) => [plan, await readRollup(deps, plan)] as const));
  return new Map(read.filter((one): one is readonly [PlanId, UsageRollup] => one[1] !== null));
}

/** The last 30 days, for Runners: every plan's together. Null when there is no bucket, or it could not be read. */
export async function readUsageWindow(deps: Deps): Promise<UsageWindow | null> {
  const objects = deps.ui.development.writes;
  if (!objects) return null;
  try {
    const docs = await readAllRollups(deps, await planPeople(deps));
    return usageWindow(mergeRollups([...docs.values()]), deps.now());
  } catch (error) {
    deps.recent.note(WHERE, `the last 30 days could not be read: ${safeReason(error)}`);
    return null;
  }
}
