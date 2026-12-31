import {
  billingOf,
  nextRev,
  readRunRecord,
  runAnswered,
  runEnded,
  runFoundLost,
  runReadIn,
  runRecordKey,
  runStartedIn,
  runStopped,
  type LimitWait,
  type RunAnswer,
  type RunBilling,
  type RunEnding,
  type RunPull,
  type RunRead,
  type RunRecord,
  type RunStartFacts,
  type RunStep,
  type SessionUsage,
  type SignInKind,
  type ClaudePlan,
} from "@autopilot/core";
import { safeReason } from "./errors";
import { claudeKindNow } from "./usage-status";
import { keepRowRun } from "./insights-rows";
import type { Deps } from "./ports";
import { triedAgain } from "./try-again";
import { AGAIN, untilWritten } from "./web/tickets/record";

/**
 * A run's own record (core's run-record.ts): begun as the control function starts the run's task,
 * with where it runs, on what, who sent it and how its Claude Code signs in, and finished as the
 * run hands in its result, with what it used, each wait on the plan's limit and its readings.
 * Conditional writes over the version read, as the daily roll-up's are. Only Put and Get. Keeping
 * it never fails a start or a result: a failure is noted for the self-check.
 *
 * For Insights, besides: how it ended, its pull request and its steps with its result; who pressed
 * Stop, as they press it (web/runs/stop.ts); its worker found gone without a result (watch.ts);
 * and each answer to its questions or plan, as the control function takes it (web/runs/sessions.ts).
 */

const WHERE = "run record";
const RUN_ID = /^[\w-]{1,64}$/;

/**
 * Changes the record by a conditional write over the version read. The record as written goes
 * into its ticket's row of Insights' fact table (insights-rows.ts) after it, so the row says what
 * the record says. Null when nothing changed.
 */
async function changeRecord(deps: Deps, runId: string, change: (record: RunRecord | null) => RunRecord | null): Promise<RunRecord | null> {
  const objects = deps.ui.development.writes;
  if (!objects || !RUN_ID.test(runId)) return null;
  const key = runRecordKey(runId);
  const written = await triedAgain(deps, () =>
    untilWritten(deps, async () => {
      const there = await objects.getJsonTagged(key);
      const read = there === null ? null : readRunRecord(there.value, runId);
      const changed = change(read);
      if (changed === null) return null;
      const next = nextRev(read, changed);
      const condition = there === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: there.etag };
      return (await objects.putJsonIf(key, next, condition)) !== null ? next : AGAIN;
    }),
  );
  if (written !== null) await keepRowRun(deps, written);
  return written;
}

/**
 * Whose run it is, by GitHub's number for them and their login, as its record says: who sent it,
 * or whose ticket it is (web/team/mine.ts, runOwnerOf). Null when the record names no one, or
 * there is no record. Throws when the bucket cannot be read.
 */
export async function runPersonOf(deps: Deps, runId: string): Promise<{ id: number; login: string | null } | null> {
  const objects = deps.ui.development.writes;
  if (!objects || !RUN_ID.test(runId)) return null;
  const there = await objects.getJsonTagged(runRecordKey(runId));
  const owner = there === null ? null : readRunRecord(there.value, runId)?.owner;
  return owner && owner.person !== null ? { id: owner.person, login: owner.login } : null;
}

/** The run has started. A start recorded already stays; a record its end began gets the start filled in. Never throws. */
export async function keepRunStart(deps: Deps, runId: string, facts: RunStartFacts, ownKind?: SignInKind | null): Promise<void> {
  try {
    const at = deps.now();
    // As best known now: the kind seen in use, else the saved one; its result says what was seen.
    // A run on its person's own token goes by that token's kind (Team, step 3).
    const billing = billingOf(ownKind !== undefined ? ownKind : await claudeKindNow(deps));
    await changeRecord(deps, runId, (record) => runStartedIn(record, runId, at, billing, facts));
  } catch (error) {
    deps.recent.note(WHERE, `the start of run ${runId} was not recorded: ${safeReason(error)}`);
  }
}

/** What a run's result says for Insights besides what it used. */
export interface EndFacts {
  ending?: RunEnding;
  pr?: RunPull | null;
  steps?: readonly RunStep[];
  stepsCut?: number;
  billing?: RunBilling;
  /** Whose Claude plan it used, as its worker handed it in. */
  plan?: ClaudePlan;
}

/** The run has handed in its result: its end, what it used, its waits and readings, how it ended, its pull request and steps. Never throws. */
export async function keepRunEnd(deps: Deps, runId: string, used: readonly SessionUsage[], waits: readonly LimitWait[], facts: EndFacts = {}): Promise<void> {
  try {
    const at = deps.now();
    await changeRecord(deps, runId, (record) => runEnded(record, runId, at, { used, waits, ...facts }));
  } catch (error) {
    deps.recent.note(WHERE, `the end of run ${runId} was not recorded: ${safeReason(error)}`);
  }
}

/** A person pressed Stop on the run. Never throws. */
export async function keepRunStop(deps: Deps, runId: string, by: string): Promise<void> {
  try {
    const at = deps.now();
    await changeRecord(deps, runId, (record) => runStopped(record, runId, at, by));
  } catch (error) {
    deps.recent.note(WHERE, `who stopped run ${runId} was not recorded: ${safeReason(error)}`);
  }
}

/** The run's worker was found gone without a result, and its ticket told so with a note of `note`'s kind. Never throws. */
export async function keepRunLost(deps: Deps, runId: string, note: string): Promise<void> {
  try {
    const at = deps.now();
    await changeRecord(deps, runId, (record) => runFoundLost(record, runId, at, note));
  } catch (error) {
    deps.recent.note(WHERE, `run ${runId}, found gone, was not recorded so: ${safeReason(error)}`);
  }
}

/** A person answered the run's question or plan. Never throws. */
export async function keepRunAnswer(deps: Deps, runId: string, answer: RunAnswer): Promise<void> {
  try {
    await changeRecord(deps, runId, (record) => runAnswered(record, runId, answer));
  } catch (error) {
    deps.recent.note(WHERE, `${answer.by}'s answer to run ${runId} was not recorded: ${safeReason(error)}`);
  }
}

/**
 * A read of another repository the run is about to be given (run-context.ts), kept before its token
 * goes out. Throws when it is not kept, there is no bucket included: the read is then refused.
 */
export async function keepRunRead(deps: Deps, runId: string, read: RunRead): Promise<void> {
  if (!deps.ui.development.writes) throw new Error("there is no bucket to keep the read in");
  const written = await changeRecord(deps, runId, (record) => runReadIn(record, runId, read));
  if (written === null) throw new Error("the read does not read as one");
}
