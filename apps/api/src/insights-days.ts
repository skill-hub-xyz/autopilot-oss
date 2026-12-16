import {
  INSIGHTS_DAYS_KEY,
  dayOf,
  hasHomeLine,
  homeKnown,
  pullMergeKey,
  readInsightsDays,
  unreadableDaysKey,
  withBusiest,
  withHomeLine,
  type HomeLine,
  type InsightsDays,
  type PullMerge,
} from "@autopilot/core";
import { safeReason } from "./errors";
import type { Deps, WeekAgo } from "./ports";
import { triedAgain } from "./try-again";
import { AGAIN, untilWritten } from "./web/tickets/record";

/**
 * Insights' daily lines (core's insights-days.ts) and the merges Autopilot made, kept as they
 * happen. The daily lines are one document, changed by a conditional write over the version read,
 * tried again when another copy of the function wrote first; one that cannot be read is kept aside
 * before it is started again. Only Put and Get. None of this ever fails what it is part of (a Home
 * build, a run's start, a merge): a failure is noted for the self-check.
 */

const WHERE = "insights";

async function changeDays(deps: Deps, change: (doc: InsightsDays | null) => InsightsDays | null): Promise<boolean> {
  const objects = deps.ui.development.writes;
  if (!objects) return false;
  return triedAgain(deps, () =>
    untilWritten(deps, async () => {
      const there = await objects.getJsonTagged(INSIGHTS_DAYS_KEY);
      const doc = there === null ? null : readInsightsDays(there.value);
      if (there !== null && doc === null) {
        const copy = unreadableDaysKey(deps.now());
        try {
          await objects.putJsonIf(copy, there.value, { ifNoneMatch: "*" });
          deps.recent.note(WHERE, `the daily lines could not be read: kept as ${copy}, and started again`);
        } catch (error) {
          deps.recent.note(WHERE, `the daily lines could not be read, nor kept aside, so they were left as they are: ${safeReason(error)}`);
          return false;
        }
      }
      const next = change(doc);
      if (next === null) return false;
      const condition = there === null ? ({ ifNoneMatch: "*" } as const) : { ifMatch: there.etag };
      return (await objects.putJsonIf(INSIGHTS_DAYS_KEY, next, condition)) !== null ? true : AGAIN;
    }),
  );
}

/**
 * Home's four numbers for today, from a Home just built: the first build of the UTC day writes
 * them (a later one only when it knows more of them). A copy of the function that has kept them
 * for the day reads nothing more that day, unless a build knows more of them. Never throws.
 */
export async function keepHomeDay(deps: Deps, home: Omit<HomeLine, "at">): Promise<void> {
  const today = dayOf(deps.now());
  const known = homeKnown(home);
  // Kept already today by this copy, as fully: nothing to read. A count that missed a number is
  // bettered by a later build of the day that knows more.
  const kept = deps.webMemory.homeDay;
  if (kept?.day === today && kept.known >= known) return;
  try {
    let seen: InsightsDays | null = null;
    await changeDays(deps, (doc) => {
      seen = doc;
      return withHomeLine(doc, deps.now(), home);
    });
    deps.webMemory.homeDay = { day: today, known };
    // The same read gives Home its numbers a week ago (homeWeekAgo): no second read today.
    deps.webMemory.homeWeekAgo = { day: today, value: weekAgoIn(seen, deps.now()) };
  } catch (error) {
    deps.recent.note(WHERE, `Home's numbers for ${today} were not kept: ${safeReason(error)}`);
  }
}

/** From this hour of the UTC day, the tick makes the day's line when no Home build has. */
export const HOME_DAY_TICK_HOUR = 20;
/** The share of the tick's minute that build may take. Past it, the tick goes on without waiting. */
export const HOME_DAY_TICK_MS = 15_000;

/**
 * The tick's part: late in the UTC day, when today has no line of Home's numbers, Home is built
 * once (the same build a person's Home makes, which keeps the line). At most one try a day by each
 * copy, inside HOME_DAY_TICK_MS; it never fails the tick. Nothing while the team is not known.
 */
export async function homeDayByTick(deps: Deps, build: () => Promise<unknown>, options: { teamKnown?: boolean } = {}): Promise<string> {
  if (options.teamKnown === false) return "";
  const now = deps.now();
  const today = dayOf(now);
  if (new Date(now).getUTCHours() < HOME_DAY_TICK_HOUR) return "";
  if ((deps.webMemory.homeDay?.day === today && deps.webMemory.homeDay.known === 4) || deps.webMemory.homeDayTried === today) return "";
  const objects = deps.ui.development.writes;
  if (!objects) return "";
  deps.webMemory.homeDayTried = today;
  try {
    const there = await objects.getJsonTagged(INSIGHTS_DAYS_KEY);
    const doc = there === null ? null : readInsightsDays(there.value);
    if (hasHomeLine(doc, now)) {
      deps.webMemory.homeDay = { day: today, known: 4 };
      return "";
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => {
      timer = setTimeout(() => resolve("late"), HOME_DAY_TICK_MS);
    });
    const built = await Promise.race([build().then(() => "built" as const), late]).finally(() => clearTimeout(timer));
    // A build that is late goes on by itself, and keeps the line when it ends.
    return built === "built" ? "Home's numbers kept for the day" : "";
  } catch (error) {
    deps.recent.note(WHERE, `the tick did not keep Home's numbers for ${today}: ${safeReason(error)}`);
    return "";
  }
}

/**
 * A worker task has started: how many are going now (Runs at once's own count, this one among
 * them), kept for today when it is the most so far. Never throws.
 */
export async function keepBusiest(deps: Deps): Promise<void> {
  try {
    // ECS lists a task as soon as it is asked to run it; at least this one goes.
    const running = Math.max(1, await deps.launcher.countRunning());
    await changeDays(deps, (doc) => withBusiest(doc, deps.now(), running));
  } catch (error) {
    deps.recent.note(WHERE, `the runs at once were not counted: ${safeReason(error)}`);
  }
}

/**
 * A pull request Autopilot merged, and who pressed Merge: GitHub will name the App's bot. The
 * first write stays. Never throws.
 */
export async function keepMerge(
  deps: Deps,
  merge: { owner: string; name: string; number: number; ticket: string | null; by: string; how: "autopilot" | "after_fix" },
): Promise<void> {
  const objects = deps.ui.development.writes;
  const key = pullMergeKey(merge.owner, merge.name, merge.number);
  if (!objects || key === null) return;
  const kept: PullMerge = {
    v: 1,
    repo: `${merge.owner}/${merge.name}`,
    number: merge.number,
    ticket: merge.ticket,
    mergedAt: deps.now(),
    mergedBy: merge.by,
    how: merge.how,
  };
  try {
    await triedAgain(deps, () => objects.putJsonIf(key, kept, { ifNoneMatch: "*" }));
    // And on its ticket's row of Insights' fact table.
    if (merge.ticket !== null) {
      const { keepRowMerge } = await import("./insights-rows");
      await keepRowMerge(deps, merge.ticket, { url: `https://github.com/${merge.owner}/${merge.name}/pull/${merge.number}`, at: kept.mergedAt, by: merge.by, how: merge.how });
    }
  } catch (error) {
    deps.recent.note(WHERE, `who merged ${merge.owner}/${merge.name}#${merge.number} was not kept: ${safeReason(error)}`);
  }
}

const DAY_MS = 86_400_000;

/** Home's four numbers as they were seven days ago, from the daily lines. */
export function weekAgoIn(doc: InsightsDays | null, nowMs: number): WeekAgo | null {
  const target = dayOf(nowMs - 7 * DAY_MS);
  const days = doc?.days ?? [];
  // Left out until a week of days is kept.
  const first = days.find((one) => one.home !== undefined);
  if (!first || first.day > target) return null;
  const line = days.find((one) => one.day === target)?.home;
  return { openTickets: line?.openTickets ?? null, ready: line?.ready ?? null, openPulls: line?.openPulls ?? null, shippedWeek: line?.shippedWeek ?? null };
}

/** The same, read once a UTC day by this copy. Null: not known. Never throws. */
export async function homeWeekAgo(deps: Deps): Promise<WeekAgo | null> {
  const today = dayOf(deps.now());
  const kept = deps.webMemory.homeWeekAgo;
  if (kept?.day === today) return kept.value;
  const objects = deps.ui.development.writes;
  if (!objects) return null;
  try {
    const value = weekAgoIn(readInsightsDays((await objects.getJsonTagged(INSIGHTS_DAYS_KEY))?.value), deps.now());
    deps.webMemory.homeWeekAgo = { day: today, value };
    return value;
  } catch (error) {
    deps.recent.note(WHERE, `Home's numbers a week ago could not be read: ${safeReason(error)}`);
    return null;
  }
}
