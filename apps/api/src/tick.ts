import { safeReason } from "./errors";
import { letGoHeld } from "./held";
import { orderTick } from "./batches";
import { loadHome, readBoard } from "./home";
import { homeDayByTick } from "./insights-days";
import { fillTick } from "./insights-fill";
import { labelledTick, mendRowsTick } from "./insights-mend";
import { usageFillTick } from "./usage-fill";
import { billingTick } from "./openai-billing";
import { relinkByTick } from "./web/team/link";
import { tidyGrants } from "./web/team/github-token";
import { refreshMembers } from "./web/team/members";
import { NOTE_MARKER } from "./messages";
import type { BoardIssue } from "@autopilot/connectors/linear";
import type { Deps } from "./ports";
import { stopRunsOnEndedPulls } from "./pull-over";
import { openPromises } from "./restart";
import { moveStamp } from "./stamp";
import { settleStopped } from "./watch";
import { retryAlerts, watchReady } from "./web/alerts/moments";
import { watchReviews } from "./web/reviews/watch";
import { fixWrites, settleFixes } from "./web/development/conflict-fixes";
import { mergesAfterFixes } from "./web/development/conflicts";
import { autoMerges } from "./web/development/auto-merge";
import { runRecords } from "./web/runs/notes";
import { startedFor } from "./web/runs/provide";
import { securityTick } from "./web/security/hooks";
import { securityWrites } from "./web/security/store";
import { newerTick } from "./skill-newer";
import { lookToken } from "./web/settings/skill-import";
import { pollLinear } from "./linear-poll";

/** What the tick did, for the self-check. */
export interface TickOutcome {
  outcome: string;
}

/**
 * The timer's call, once a minute: the EventBridge rule autopilot-tick
 * sends exactly {"autopilot":"tick"}.
 *
 * It settles the runs whose task stopped without a word, as Home does each time it is built
 * (settleStopped in watch.ts): a run whose machine AWS took, or whose worker ran out of memory,
 * is said on its ticket and starts again from its last save on the shared disk, with nobody
 * looking at Autopilot. (A run at the Claude plan's usage limit needs no tick: its worker waits
 * for the reset itself.)
 *
 * ECS is asked first, which is cheap. Linear is read only while ECS has a stopped task this copy
 * of the function is not done with: once its run has its ending on the ticket, or has no run open
 * on its ticket, and no restart its ending promised waits to be taken by the start job (a hand-over
 * that failed is made again each minute, restart.ts). A ticket older than the ones Home shows is read by itself, from the ticket ECS
 * says the task was started for. A run said just now is looked at once more, the next minute, to see
 * its ending landed. It never fails: Lambda calls a failed tick again twice, and the next one
 * comes a minute later anyway.
 *
 * It stops the runs that were adding to a pull request which a person merged or closed on GitHub
 * meanwhile (pull-over.ts): what they would push would never be merged.
 *
 * Then the merges that wait on a fix of a pull request's conflicts (web/development/
 * conflicts.ts): Merge was pressed on a pull request that conflicted, and the feature is merged
 * once the fix is on the branch and its checks allow it. One read of the bucket when none waits.
 * And a fix asked for alone whose task stopped without a word is said to have failed, so its
 * ticket goes back to the person (settleFixes): one more read when no fix goes.
 *
 * Then, with Settings, Runs' "Merge automatically" on and the team known, the tickets ready to
 * merge that the strict rule lets Autopilot merge by itself are merged, in the name of the person
 * each run is for (web/development/auto-merge.ts): at most two a minute, and none started with
 * under 25 s of the function's time left. With it off, or Autopilot paused, that is read and
 * nothing else.
 *
 * Then, while any browser takes alerts and the team is known, the tickets that became ready to
 * merge are alerted (watchReady in web/alerts/moments.ts): Home, as the tick last read it or
 * fresher, and a waiting ticket's page now and then.
 *
 * And the reviews asked and given on the tickets' pull requests, on GitHub or in Autopilot (watchReviews
 * in web/reviews/watch.ts): the person asked, or the ticket's person, is alerted once.
 *
 * Then the alerts no push service took are tried again (retryAlerts), for ten minutes.
 *
 * When no Linear webhook is set up, the team's labelled tickets are looked at, and one labelled
 * since the last look is started (linear-poll.ts): an install with no public address still starts.
 *
 * Then Security's part, whatever came of the rest: the scans that are due, the ones that never
 * reported, and the fixes to prove (web/security/hooks.ts). It never fails either, and without
 * a bucket it does nothing.
 *
 * And, at most once every ten minutes, whether an imported skill's source has a newer commit for
 * its folder (skill-newer.ts): one conditional request each for at most three skills not asked in
 * a day. It fetches no file, starts no reading and moves nothing; it never fails either.
 *
 * And, at most every 30 minutes when an OpenAI admin key is saved, what OpenAI charged
 * Autopilot's Codex key (openai-billing.ts): a few GETs to OpenAI's billing, one copy at a time;
 * it never fails either, and a failure keeps what was read.
 *
 * And, at most once a minute while the web app is on, who is in the GitHub organization and who
 * owns it (web/team/members.ts): who may sign in, and as what. It never fails, and moves the
 * change stamp only when someone joined, left or changed role. And, at most every ten minutes,
 * the GitHub permission of anyone not signed in for 30 days, or no longer in the organization, is
 * dropped (web/team/github-token.ts): one read of the people.
 *
 * After Insights' fill, at most once in 15 minutes, the ticket rows are mended from the runs'
 * records where a row missed a record's last write; and at most once an hour, every labelled
 * ticket is read lightly, so that a row whose ticket lost the label in Linear is dropped however
 * many tickets are newer (insights-mend.ts). Neither ever fails the tick.
 *
 * Last, late in a UTC day (from 20:00) when no Home build has kept Insights' line of Home's four
 * numbers for it, Home is built, which keeps it (insights-days.ts): inside 15 s of the minute,
 * never failing the tick, and not while the team is not known. A try that kept no whole line is
 * made again by the same copy no sooner than 30 minutes on, and never over a build still going.
 */
export async function tick(deps: Deps, options: { teamKnown?: boolean; timeLeft?: () => number } = {}): Promise<TickOutcome> {
  // Settling runs reads the team's tickets: a copy that has not read the team set in Settings
  // yet leaves that to the next minute, rather than read another team's on a guess.
  const runs = options.teamKnown === false ? { outcome: "tick: team not read yet" } : await settleRuns(deps);
  const before = fixWrites(deps);
  // Held tickets whose blockers merged start by themselves (held.ts): one read of the bucket when none
  // is held. They are the team's tickets, so not before the team is read.
  // Tickets sent with "Let Autopilot decide" (batches.ts): a page closed half way, a check waiting
  // for a slot, or one that stopped without a word. Before the holds, so an order found lets go now.
  const ordered = options.teamKnown === false ? "" : await orderTick(deps);
  const held = options.teamKnown === false ? "" : await letGoHeld(deps);
  // Without a Linear webhook, the labelled tickets are looked at instead (linear-poll.ts). The team's: not on a guess.
  const polled = options.teamKnown === false ? "" : await pollLinear(deps);
  // Notes Autopilot kept that Linear did not take when they were written, posted now, in order (own-notes.ts).
  const posted = deps.ownNotes ? await deps.ownNotes.mirror() : "";
  // Merges Autopilot makes by itself, by Settings, Runs' switch (auto-merge.ts), none started late in the function's time. The team's tickets: not on a guess.
  const auto = options.teamKnown === false ? "" : await autoMerges(deps, undefined, options.timeLeft);
  const merges = [await mergesAfterFixes(deps), auto, await settleFixes(deps), ordered, held].filter((said) => said !== "").join("; ");
  // A merge after a fix, or why there was none, or a fix or its note set right: the screens that
  // show the ticket read again, Home among them.
  if (merges !== "" || fixWrites(deps) !== before) await moveStamp(deps);
  // A ticket whose checks ended on GitHub may be ready to merge now: the person is alerted, once.
  // Home reads the team's tickets: not on a guess either.
  const ready = options.teamKnown === false ? "" : await watchReady(deps);
  // Reviews asked and given, on GitHub or in Autopilot: the reviewer, or the ticket's person, is
  // alerted, once (web/reviews/watch.ts). Whose a ticket is is the team's: not on a guess.
  const reviews = options.teamKnown === false ? "" : await watchReviews(deps);
  // An alert no push service took is tried again, for ten minutes (moments.ts).
  const retried = await retryAlerts(deps);
  const securityBefore = securityWrites(deps);
  const security = await securityTick(deps, undefined, { teamKnown: options.teamKnown !== false }).catch((error) => {
    deps.recent.note("tick", `Security's part failed: ${safeReason(error)}`);
    return "";
  });
  // A scan started or settled, a merge, a ticket made or a fix proven: Security's pages and Home read again.
  if (securityWrites(deps) !== securityBefore) await moveStamp(deps);
  // Newer versions of the skills from outside: a few a tick, once a day each; it never fails (skill-newer.ts).
  const skills = await newerTick(deps, () => lookToken(deps));
  // Insights' line of Home's numbers, late in a UTC day nobody opened Home (insights-days.ts).
  const homeDay = await homeDayByTick(deps, () => loadHome(deps), options);
  // Insights' fill of the past, a small slice a tick, then merges made on GitHub (insights-fill.ts).
  const fill = await fillTick(deps, options);
  // Insights' rows mended from the runs' records, where a row missed a record's last write (insights-mend.ts).
  const mend = await mendRowsTick(deps, options);
  // Insights' rows judged by every labelled ticket, read lightly once an hour: one taken off Autopilot in Linear is dropped (insights-mend.ts).
  const labelled = await labelledTick(deps, options);
  // The Usage page's fill of the past from the runs' streams, the newest first (usage-fill.ts).
  const usageFill = await usageFillTick(deps, options);
  // What OpenAI charged Autopilot's Codex key, from its billing, every half hour at most (openai-billing.ts).
  const billing = await billingTick(deps, options);
  // Who is in the GitHub organization, and who owns it: who may come in, and as what (web/team/members.ts).
  const team = await refreshMembers(deps);
  // Each person's Linear account, matched again from what GitHub and Linear say (web/team/link.ts).
  const links = await relinkByTick(deps);
  // The people's GitHub permissions: idle 30 days, or out of the organization (web/team/github-token.ts).
  const grants = await tidyGrants(deps);
  const more = [polled, posted, merges, ready, reviews, retried, security, skills, homeDay, fill, mend, labelled, usageFill, billing, team, links, grants].filter((said) => said !== "").join("; ");
  if (more === "") return runs;
  return { outcome: runs.outcome === "tick" ? `tick: ${more}` : `${runs.outcome}; ${more}` };
}

/** The runs whose task stopped without a word: see above. */
async function settleRuns(deps: Deps): Promise<TickOutcome> {
  try {
    const tasks = await deps.launcher.recentTasks();
    const over = await stopRunsOnEndedPulls(deps, tasks);
    if (over !== "") {
      // Home and the ticket's pages show it at once.
      deps.webMemory.home = undefined;
      await moveStamp(deps);
    }
    const settledRuns = await settleStoppedTasks(deps, tasks);
    if (over === "") return settledRuns;
    return { outcome: settledRuns.outcome === "tick" ? `tick: ${over}` : `${settledRuns.outcome}; ${over}` };
  } catch (error) {
    deps.recent.note("tick", `failed: ${safeReason(error)}`);
    return { outcome: "tick failed" };
  }
}

async function settleStoppedTasks(deps: Deps, tasks: Awaited<ReturnType<Deps["launcher"]["recentTasks"]>>): Promise<TickOutcome> {
  try {
    const settled = (deps.webMemory.settled ??= new Set());
    // ECS forgets a task about an hour after it stopped: so does this.
    for (const id of settled) if (!tasks.some((task) => task.taskId === id)) settled.delete(id);
    const stopped = tasks.filter((task) => task.lastStatus === "STOPPED" && !settled.has(task.taskId));
    if (stopped.length === 0) return { outcome: "tick" };

    const issues = await withStoppedTickets(deps, await readBoard(deps), stopped);
    // Runs without their ending, and runs whose ending promised a restart the start job has not
    // taken yet: both are this minute's to settle (settleStopped), and the next's until they are.
    const going = issues.flatMap((issue) => {
      const promised = new Set(openPromises(issue.notes, issue.id).map((promise) => promise.runId));
      return runRecords(issue.notes).filter((record) => record.startedAt !== null && (record.ending === null || promised.has(record.runId)));
    });
    for (const task of stopped) {
      const open = going.some(
        (record) => (record.taskId !== null && record.taskId === task.taskId) || record.runId === task.runId,
      );
      // A ticket that could not be read is the next minute's to look at: absent is not settled.
      const unread = unreadTicket(task, issues);
      if (!open && !unread) settled.add(task.taskId);
    }
    const told = await settleStopped(issues, stopped, deps, "tick");
    if (told.length === 0) return { outcome: "tick" };
    // Home shows it at once.
    deps.webMemory.home = undefined;
    return { outcome: `tick: ${told.map((issue) => issue.identifier).join(", ")} said stopped` };
  } catch (error) {
    deps.recent.note("tick", `failed: ${safeReason(error)}`);
    return { outcome: "tick failed" };
  }
}

/** How many tickets off Home's board the tick reads at once. */
export const READ_AT_ONCE = 4;
/** The most of them one tick reads: what they turn up is settled within the same minute. */
export const READS_PER_TICK = 10;
/** The share of the tick's minute their reads may take: no read starts after it. */
export const READ_BUDGET_MS = 20_000;

/**
 * Home's board holds the latest tickets only: a run's ticket that has fallen out of it is read
 * by itself, from the ticket ECS says the task was started for, so that its stopped run is said
 * and started again all the same. A ticket that cannot be read now is left out, and looked for
 * again the next minute (unreadTicket).
 *
 * Many of them at once (an outage that stopped dozens of runs) must not take the tick's whole
 * minute, or nothing would ever be settled: they are read READ_AT_ONCE at a time, at most
 * READS_PER_TICK of them, and none is started past READ_BUDGET_MS. The ones read longest ago, or
 * never, come first, and among those the minute decides where to begin, so the rest are reached in
 * the following minutes whichever copy of the function ticks, well before ECS forgets a stopped
 * task (about an hour).
 */
async function withStoppedTickets(
  deps: Deps,
  board: BoardIssue[],
  stopped: readonly { startedBy?: string }[],
): Promise<BoardIssue[]> {
  const shown = new Set(board.map((issue) => issue.identifier.toUpperCase()));
  const keys = new Set<string>();
  for (const task of stopped) {
    const { kind, ticketKey } = startedFor(task.startedBy);
    if (kind === "run" && ticketKey !== null && !shown.has(ticketKey)) keys.add(ticketKey);
  }
  const lastRead = (deps.webMemory.stoppedRead ??= new Map());
  for (const key of lastRead.keys()) if (!keys.has(key)) lastRead.delete(key);
  if (keys.size === 0) return board;
  const linear = await deps.linear();
  const issues = [...board];
  // Which to read must not rest on this copy's memory alone: a copy that has just started
  // remembers none of them. The minute picks where in the list to begin, so whichever copy ticks
  // next goes on where the last one stopped; what this copy remembers still comes first.
  const turn = [...keys].sort();
  const from = (Math.floor(deps.now() / 60_000) * READS_PER_TICK) % turn.length;
  const rotated = [...turn.slice(from), ...turn.slice(0, from)];
  const queue = rotated.sort((a, b) => (lastRead.get(a) ?? -1) - (lastRead.get(b) ?? -1)).slice(0, READS_PER_TICK);
  const began = deps.now();
  const readOne = async (key: string): Promise<void> => {
    lastRead.set(key, deps.now());
    try {
      const issue = await linear.getIssue(key);
      if (issue === null || issue.identifier.toUpperCase() !== key) {
        // Linear has no such ticket: nothing is left to say on it.
        issues.push({ id: "", identifier: key, title: "", url: "", updatedAt: "", stateType: "", notes: [] });
        return;
      }
      const notes = await linear.notes(issue.id, NOTE_MARKER);
      issues.push({
        id: issue.id,
        identifier: issue.identifier,
        title: issue.title,
        url: issue.url,
        updatedAt: "",
        stateType: issue.stateType ?? "",
        notes,
      });
    } catch (error) {
      deps.recent.note("tick", `${key}: its stopped run's ticket could not be read: ${safeReason(error)}`);
    }
  };
  const reader = async (): Promise<void> => {
    for (let key = queue.shift(); key !== undefined; key = queue.shift()) {
      if (deps.now() - began >= READ_BUDGET_MS) return;
      await readOne(key);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READ_AT_ONCE, queue.length) }, reader));
  return issues;
}

/** A stopped run's ticket that is in none of what was read: the board, or the ticket read by itself. */
function unreadTicket(task: { startedBy?: string }, issues: readonly BoardIssue[]): boolean {
  const { kind, ticketKey } = startedFor(task.startedBy);
  if (kind !== "run" || ticketKey === null) return false;
  return !issues.some((issue) => issue.identifier.toUpperCase() === ticketKey);
}
