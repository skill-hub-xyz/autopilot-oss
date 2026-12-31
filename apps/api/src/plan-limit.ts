import {
  PLAN_LIMIT_KEY,
  USAGE_ROLLUP_KEY,
  isUsagePeriod,
  readUsageRollup,
  usagePage,
  type UsagePage,
  type UsagePeriod,
  addReadings,
  billingOf,
  freshReadOf,
  keptFrom,
  readPlanLimitDoc,
  type LimitReading,
  type ReadingsAdded,
  type PlanLimitView,
  type SessionUsage,
  type ReadingFromKind,
  type UsageView,
  type UsageStatusDoc,
  NO_FRESH_READ,
  READ_PLAN_PATH,
  readEnded,
  readStarted,
  whyNoRead,
  type NoRead,
  type ReadPlanAnswer,
  type PlanId,
  type PlanLimitDoc,
  type SignInKind,
  planLimitKey,
  planLimitUnreadableKey,
} from "@autopilot/core";
import { safeReason } from "./errors";
import { randomBytes } from "node:crypto";
import { json, publicBaseUrl } from "./http";
import { launchTask } from "./launch";
import type { Deps } from "./ports";
import { triedAgain } from "./try-again";
import { moveStamp } from "./stamp";
import { AGAIN, untilWritten } from "./web/tickets/record";
import { changeStatus, claudeKindNow, readStatus, usageSignIns } from "./usage-status";
import { chargedView } from "./openai-billing";
import { tokenEnvironment } from "./web/team/claude-token";
import type { ConditionalObjects } from "./web/settings/lease";

/**
 * The Claude plan's limit as runs read it (core's plan-limit.ts).
 *
 * When a run hands in its result, the readings its Claude Code sessions took go into one
 * document in the bucket's config/ folder (PLAN_LIMIT_KEY): the latest, for Runners' meters and
 * the Send sheet, and the readings themselves, bounded. A conditional write over the version
 * read, tried again when another copy of the function wrote first. Keyed by run: a run handed in
 * twice is added once. Only Put and Get: nothing is deleted. Keeping them never fails the
 * result: a failure is noted for the self-check, and the meters stay as old as they were.
 *
 * Only on a subscription: a sign-in paid by the token has no plan window, and Claude Code sends
 * no reading for it.
 *
 * Per plan (Team, step 4; core's usage-plans.ts): a run's readings go to the plan it used, the
 * shared token's document being the one kept before teams.
 */

const WHERE = "plan limit";

/** The readings of a run's sessions, in the order they were taken. */
export const readingsOf = (sessions: readonly SessionUsage[]): LimitReading[] =>
  sessions.flatMap((one) => one.limits ?? []).sort((a, b) => a.at - b.at);

/** A plan's kept readings that are there and do not read: never taken for none yet. */
class LimitUnreadable extends Error {
  constructor(key: string) {
    super(`${key} is there and does not read`);
    this.name = "LimitUnreadable";
  }
}

/**
 * A plan's kept readings. Null when there are none yet. Throws when the bucket cannot be read,
 * and LimitUnreadable when they are there and do not read: every reader says "could not be read".
 */
export async function readKeptLimit(objects: Pick<ConditionalObjects, "getJsonTagged">, plan: PlanId): Promise<PlanLimitDoc | null> {
  const key = planLimitKey(plan);
  const there = await objects.getJsonTagged(key);
  if (there === null) return null;
  const doc = readPlanLimitDoc(there.value);
  if (doc === null) throw new LimitUnreadable(key);
  return doc;
}

/** Adds readings to the plan's kept ones, as `how` says. True when the document changed. Throws when it could not be written. */
async function addKept(deps: Deps, runId: string, readings: readonly LimitReading[], how: ReadingsAdded, plan: PlanId = "shared"): Promise<boolean> {
  const objects = deps.ui.development.writes;
  if (!objects || readings.length === 0) return false;
  const key = planLimitKey(plan);
  const changed = await triedAgain(deps, () => untilWritten(deps, async () => {
    const there = await objects.getJsonTagged(key);
    const doc = there === null ? null : readPlanLimitDoc(there.value);
    // A document that is there and does not read is copied beside it before it is started again;
    // when that copy cannot be written, nothing is written.
    if (there !== null && doc === null) {
      const copy = planLimitUnreadableKey(plan, deps.now());
      try {
        if ((await objects.putJsonIf(copy, there.value, { ifNoneMatch: "*" })) === null) throw new Error(`${copy} is there already`);
        deps.recent.note(WHERE, `the plan's kept readings could not be read: kept as ${copy}, and started again`);
      } catch (error) {
        deps.recent.note(WHERE, `the plan's kept readings could not be read, nor kept aside, so they were left as they are: ${safeReason(error)}`);
        return false;
      }
    }
    const next = addReadings(doc, runId, readings, how);
    if (next === null) return false;
    const condition = there === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: there.etag };
    return (await objects.putJsonIf(key, next, condition)) !== null ? true : AGAIN;
  }));
  if (changed) await moveStamp(deps).catch(() => undefined);
  return changed;
}

/**
 * Adds the readings a run hands in with its result (`from` "run", or "read" for the
 * read-the-plan task) to the kept ones: those it sent live are not added twice. Never throws.
 * A sign-in paid by the token has no plan window: Claude Code sends no reading for it, so none
 * comes here.
 */
export async function keepReadings(
  deps: Deps,
  runId: string,
  sessions: readonly SessionUsage[],
  how: { from?: ReadingFromKind; ticket?: string | null; plan?: PlanId } = {},
): Promise<void> {
  try {
    await addKept(deps, runId, readingsOf(sessions), { from: how.from ?? "run", ticket: how.ticket ?? null, handIn: true }, how.plan ?? "shared");
  } catch (error) {
    deps.recent.note(WHERE, `the plan's limit as run ${runId} read it was not kept: ${safeReason(error)}`);
  }
}

/** A reading a run sent as it worked (POST /runs/limit), kept with the plan it used. Never throws. */
export async function keepLiveReading(deps: Deps, runId: string, reading: LimitReading, ticket: string | null, plan: PlanId = "shared"): Promise<void> {
  try {
    await addKept(deps, runId, [reading], { from: "run", ticket, handIn: false }, plan);
  } catch (error) {
    deps.recent.note(WHERE, `a live reading of run ${runId} was not kept: ${safeReason(error)}`);
  }
}

/** Readings the fill found in a past run's stream: added once, as that run's hand-in. Throws when they could not be written. */
export async function keepFilledReadings(deps: Deps, runId: string, readings: readonly LimitReading[], ticket: string | null): Promise<void> {
  await addKept(deps, runId, readings, { from: "fill", ticket, handIn: true });
}

/**
 * The shared plan's limit as the newest reading has it, where it came from, and the fresh read's
 * state. Never throws: one that cannot be read says so. A person's own plan: limitOfPlan.
 */
export async function planLimitView(deps: Deps): Promise<PlanLimitView> {
  return (await limitAndSignIns(deps)).limit;
}

async function limitAndSignIns(deps: Deps): Promise<{ limit: PlanLimitView; signIn: UsageView["signIn"] }> {
  const { signIn, doc: status } = await usageSignIns(deps);
  const claude = signIn.find((one) => one.company === "anthropic")?.kind ?? null;
  return { limit: await limitOfPlan(deps, "shared", claude, status), signIn };
}

/**
 * One plan's limit: the newest of its readings, where it came from, and its fresh read's state.
 * `kind` is how its token signs in (a key has no plan window); `status` its status document, when
 * the caller has read it. Never throws: one that cannot be read says so.
 */
export async function limitOfPlan(deps: Deps, plan: PlanId, kind: SignInKind | null, status?: UsageStatusDoc | null): Promise<PlanLimitView> {
  const billing = billingOf(kind);
  const objects = deps.ui.development.writes;
  const none = { from: null, fresh: { ...NO_FRESH_READ } };
  if (billing !== "subscription" || !objects) return { billing, reading: null, ...none, read: objects !== undefined && objects !== null };
  try {
    const latest = (await readKeptLimit(objects, plan))?.latest ?? null;
    const kept = status === undefined ? await readStatus(deps, plan).catch(() => null) : status;
    const fresh = freshReadOf(kept, latest?.at ?? null, deps.now());
    if (latest === null) return { billing, reading: null, from: null, fresh, read: true };
    return { billing, reading: { at: latest.at, status: latest.status, limiting: latest.limiting, windows: latest.windows }, from: keptFrom(latest), fresh, read: true };
  } catch (error) {
    deps.recent.note(WHERE, `the plan's limit could not be read: ${safeReason(error)}`);
    return { billing, reading: null, ...none, read: false };
  }
}

/** The Usage page's period from the daily sums. Null when there is no bucket, or they could not be read. */
export async function readUsagePageOf(deps: Deps, days: UsagePeriod, reading: LimitReading | null = null): Promise<UsagePage | null> {
  const objects = deps.ui.development.writes;
  if (!objects) return null;
  try {
    const there = await objects.getJsonTagged(USAGE_ROLLUP_KEY);
    const doc = there === null ? null : readUsageRollup(there.value);
    // Sums that are there and do not read are not none: the page says they could not be read.
    if (there !== null && doc === null) throw new Error(`${USAGE_ROLLUP_KEY} is there and does not read`);
    return usagePage(doc, deps.now(), days, reading);
  } catch (error) {
    deps.recent.note(WHERE, `the Usage page's sums could not be read: ${safeReason(error)}`);
    return null;
  }
}

/**
 * The Usage page in one read: the plan's limit now, the period's page from the daily sums
 * (core's usage-page.ts), and what OpenAI charged Autopilot's Codex key in the period, from its
 * billing (openai-billing.ts). `page` is null when the sums could not be read. A period the page
 * does not offer is refused.
 */
export async function usagePageView(deps: Deps, days: UsagePeriod): Promise<UsageView> {
  // The page's week is drawn to agree with the meter: it takes the same latest reading.
  const { limit, signIn } = await limitAndSignIns(deps);
  const [page, charged] = await Promise.all([readUsagePageOf(deps, days, limit.billing === "subscription" ? limit.reading : null), chargedView(deps, days)]);
  return { limit, page, signIn, charged };
}

/** Whose plan a fresh read reads: the shared token's, or a person's own with their token (Team, step 4). */
export type ReadTarget = { plan: "shared" } | { plan: "person"; person: number; login: string | null; kind: SignInKind | null };

/**
 * POST /api/usage/read: the page asks, as it opens, for a fresh read of the plan when the newest
 * reading is older than FRESH_READING_MS (core's wantsFreshRead). One small task starts, at most
 * one at a time per plan: the read is claimed in the plan's status document by a conditional
 * write before the task is started, so of two asks at once one starts it and the other hears
 * "under_way". Refused when Claude signs in with a key, a reading is fresh, or one is under way. A
 * task that could not be started ends the read as failed at once, so the card says so. A person's
 * own plan is read with their own token, which the task asks for with its run token as their runs
 * do (claude-token.ts): the task's settings name only whose plan, never a value.
 */
export async function askFreshRead(deps: Deps, baseUrl: string | null, target: ReadTarget = { plan: "shared" }): Promise<ReadPlanAnswer> {
  const plan: PlanId = target.plan === "person" ? target.person : "shared";
  const claude = target.plan === "person" ? target.kind : await claudeKindNow(deps);
  const objects = deps.ui.development.writes;
  if (!objects || !baseUrl) return { started: false, why: "failed" };
  let latestAt: number | null = null;
  try {
    // Kept readings that do not read give no reading to go by: the plan is read afresh, and its
    // readings start them again once they are copied aside (addKept).
    const there = await objects.getJsonTagged(planLimitKey(plan));
    latestAt = (there === null ? null : readPlanLimitDoc(there.value))?.latest?.at ?? null;
  } catch (error) {
    deps.recent.note(WHERE, `the plan's limit could not be read for a fresh read: ${safeReason(error)}`);
    return { started: false, why: "failed" };
  }
  const runId = randomBytes(6).toString("hex");
  let why: NoRead | null = null;
  try {
    const claimed = await changeStatus(deps, (doc) => {
      why = whyNoRead(doc, claude, latestAt, deps.now());
      return why === null ? readStarted(doc, runId, deps.now(), claude, latestAt) : null;
    }, plan);
    if (!claimed) return { started: false, why: why ?? "under_way" };
  } catch (error) {
    deps.recent.note(WHERE, `a fresh read could not be claimed: ${safeReason(error)}`);
    return { started: false, why: "failed" };
  }
  const failed = async (line: string) => {
    await changeStatus(deps, (doc) => readEnded(doc, runId, deps.now(), line), plan).catch(() => false);
    await moveStamp(deps).catch(() => undefined);
  };
  try {
    const outcome =
      target.plan === "person"
        ? await launchTask({
            deps,
            claims: { v: 1, kind: "plan-read", runId, person: target.person },
            baseUrl,
            environment: tokenEnvironment({ use: "own", plan: { whose: "person", person: target.person, login: target.login }, kind: target.kind }),
          })
        : await launchTask({ deps, claims: { v: 1, kind: "plan-read", runId }, baseUrl });
    if (outcome.outcome === "busy") {
      await failed("Every agent slot is in use, so the plan was not read now.");
      return { started: false, why: "failed" };
    }
  } catch (error) {
    deps.recent.note(WHERE, `a fresh read could not be started: ${safeReason(error)}`);
    await failed("The fresh read of the plan could not be started.");
    return { started: false, why: "failed" };
  }
  // The card says it is reading.
  await moveStamp(deps).catch(() => undefined);
  return { started: true, why: "started" };
}
