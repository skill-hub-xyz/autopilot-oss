import {
  STATUS_ORDER,
  byUrgency,
  type ActiveRuns,
  type FeaturesPage,
  type HomeScreen,
  type PullsPage,
  type RunnersData,
  type SearchResults,
} from "@autopilot/core";
import type { LinearAssignee } from "@autopilot/connectors/linear";
import { safeReason } from "../../errors";
import { UpstreamError } from "../../home";
import type { Deps } from "../../ports";
import { assigneesOf, sees, sendersForList, viewWord, type View } from "./mine";
import { draftAsker, type DraftAsker } from "./run-door";

/**
 * Each list of tickets and their runs, cut to the view (mine.ts): the same answer as before,
 * with fewer rows. What belongs to no ticket (a pull request a person opened without one, an
 * Actions run on main, a review's worker) stays: it is nobody's to hide. A draft is the person's
 * who asked for it (run-door.ts): its worker and its run go with another person's tickets. Counts
 * of a repository's health (checks, pass rate) stay whole; counts of tickets are made again from
 * the rows kept.
 */

/**
 * Whether the view holds each of these tickets, by key, asking Linear only for those not known.
 * The tickets the person reviews (View.reviews) are held too.
 */
export async function holder(deps: Deps, view: View, keys: Iterable<string | null | undefined>): Promise<(key: string | null | undefined) => boolean> {
  if (view.everyone) return () => true;
  const wanted = [...keys].filter((key): key is string => typeof key === "string" && key !== "");
  let owners: Map<string, LinearAssignee | null>;
  try {
    owners = await assigneesOf(deps, wanted);
  } catch (error) {
    // Linear cannot say whose they are just now: an admin's own list stays whole; a member's, or
    // the one person an admin picked, keeps only what belongs to no ticket. Home, which cannot be
    // read without Linear, fails anyway.
    deps.recent.note("team", `whose the tickets are could not be read: ${safeReason(error instanceof UpstreamError ? error.cause : error)}`);
    return view.role === "admin" && view.person === null ? () => true : (key) => !key || (view.reviews?.has(key) ?? false);
  }
  // Who sent the unassigned ones: theirs by the one rule (whose.ts). When that cannot be read, a
  // member's list, or the one person an admin picked, keeps what is theirs by assignee and leaves
  // the unassigned ones out (sendersForList).
  const unassigned = wanted.filter((key) => !owners.get(key));
  const senders = await sendersForList(deps, view, unassigned);
  return (key) => {
    if (!key || (view.reviews?.has(key) ?? false)) return true;
    const assignee = owners.get(key) ?? null;
    if (assignee === null && senders === null) return false;
    return sees(view, assignee, senders?.get(key) ?? null);
  };
}

/** Whether the view is the person's who asked for a draft: by account id when both are known, else by login. */
const asked = (view: View, asker: DraftAsker): boolean =>
  asker.byId !== undefined && view.account !== undefined
    ? asker.byId === view.account
    : typeof view.login === "string" && view.login.toLowerCase() === asker.by.toLowerCase();

/**
 * Whether the view holds each of these drafts' runs, by run id: everyone's holds all; any other
 * holds a draft its person asked for, and a run under which no draft is kept. A draft whose person
 * cannot be read is held only in an admin's own list, as a ticket whose person Linear cannot say
 * (holder): it may be another person's.
 */
export async function draftHolder(deps: Deps, view: View, runIds: Iterable<string>): Promise<(runId: string | null | undefined) => boolean> {
  if (view.everyone) return () => true;
  const unread = view.role === "admin" && view.person === null;
  const held = new Map<string, boolean>();
  await Promise.all(
    [...new Set(runIds)].map(async (runId) => {
      try {
        const asker = await draftAsker(deps, runId);
        held.set(runId, asker === null || asked(view, asker));
      } catch (error) {
        deps.recent.note("team", `whose a draft is could not be read: ${safeReason(error instanceof UpstreamError ? error.cause : error)}`);
        held.set(runId, unread);
      }
    }),
  );
  return (runId) => !runId || (held.get(runId) ?? true);
}

/** The ticket a search hit or a page path opens: /features/ENG-1 or /run/ENG-1. */
const keyInPath = (path: string | null): string | null => /^\/(?:features|run)\/([A-Za-z][A-Za-z0-9]*-\d+)$/.exec(path ?? "")?.[1]?.toUpperCase() ?? null;

/**
 * Home, cut to the view: the tickets and their pipeline, the cards that need a person (and so the
 * top bar's count), the runs in flight, the activity of tickets, and the backlog with the ticket
 * it suggests. The numbers at the top are the team's, as before.
 */
export async function homeFor<T extends HomeScreen>(deps: Deps, home: T, view: View): Promise<T> {
  const keys = [
    ...home.tickets.map((ticket) => ticket.key),
    ...home.gates.map((gate) => gate.ticketKey),
    ...(home.inFlight ?? []).map((run) => run.ticketKey),
    ...home.activity.map((event) => event.ticketKey),
    ...(home.backlog ?? []).map((row) => row.key),
  ];
  const holds = await holder(deps, view, keys);
  const word = { view: viewWord(view) };
  if (view.everyone) return { ...home, ...word };
  const tickets = home.tickets.filter((ticket) => holds(ticket.key));
  const gates = home.gates.filter((gate) => holds(gate.ticketKey));
  const ids = new Set(gates.map((gate) => gate.id));
  const backlog = home.backlog?.filter((row) => holds(row.key));
  const cut: T = {
    ...home,
    ...word,
    tickets,
    gates,
    pipeline: STATUS_ORDER.map((status) => ({ status, count: tickets.filter((ticket) => ticket.status === status).length })),
    activity: home.activity.filter((event) => holds(event.ticketKey)),
    ...(home.inFlight ? { inFlight: home.inFlight.filter((run) => holds(run.ticketKey)) } : {}),
    ...(home.cards ? { cards: Object.fromEntries(Object.entries(home.cards).filter(([id]) => ids.has(id))) } : {}),
  };
  if (backlog) {
    cut.backlog = backlog;
    if (home.suggested !== undefined) cut.suggested = [...backlog.filter((row) => row.readiness === "ready")].sort(byUrgency)[0]?.key ?? null;
  }
  return cut;
}

/** Development's Features, cut to the view. */
export async function featuresFor(deps: Deps, page: FeaturesPage, view: View): Promise<FeaturesPage> {
  const holds = await holder(deps, view, page.features.map((row) => row.key));
  return { ...page, features: page.features.filter((row) => holds(row.key)), view: viewWord(view) };
}

/** Development's Pull requests: one of another person's ticket goes, unless the person reviews it; one of no ticket stays. */
export async function pullsFor(deps: Deps, page: PullsPage, view: View): Promise<PullsPage> {
  const holds = await holder(deps, view, page.pulls.map((row) => row.ticketKey));
  const pulls = page.pulls
    .filter((row) => holds(row.ticketKey))
    .map((row) => (row.ticketKey && view.reviews?.has(row.ticketKey) ? { ...row, reviewing: true as const } : row));
  return { ...page, pulls, view: viewWord(view) };
}

/**
 * Runners: the rows of another person's ticket go, and the workers of another person's drafts.
 * `drafts` is the run of each worker row that may be a draft, by the row's id (ops/agents.ts). The
 * failed run beside the list is the newest one left.
 */
export async function runnersFor(deps: Deps, data: RunnersData, view: View, drafts: ReadonlyMap<string, string> = new Map()): Promise<RunnersData> {
  const holds = await holder(deps, view, data.runs.map((row) => row.ticketKey));
  const draftHolds = await draftHolder(deps, view, data.runs.flatMap((row) => drafts.get(row.id) ?? []));
  const kept = (row: RunnersData["runs"][number]) => holds(row.ticketKey) && draftHolds(drafts.get(row.id));
  const runs = data.runs.filter(kept);
  const hidden = data.runs.some((row) => row.id === data.failedId && !kept(row));
  const failedId = hidden ? (runs.find((row) => row.kind === "actions" && row.status === "failed")?.id ?? null) : data.failedId;
  return { ...data, runs, failedId, view: viewWord(view) };
}

/** The runs going now, cut to the view: another person's tickets' runs go, and their drafts. */
export async function activeFor(deps: Deps, active: ActiveRuns, view: View): Promise<ActiveRuns> {
  const holds = await holder(deps, view, active.runs.map((run) => run.ticketKey));
  const draftOf = (run: ActiveRuns["runs"][number]) => (run.kind === "draft" ? run.runId : null);
  const draftHolds = await draftHolder(deps, view, active.runs.flatMap((run) => draftOf(run) ?? []));
  return { ...active, runs: active.runs.filter((run) => holds(run.ticketKey) && draftHolds(draftOf(run))), view: viewWord(view) };
}

/** Search: a ticket, or a pull request of a ticket, that is another person's is not found. */
export async function searchFor(deps: Deps, results: SearchResults, view: View): Promise<SearchResults> {
  const keyOf = (hit: SearchResults["hits"][number]) => (hit.kind === "ticket" ? hit.label.toUpperCase() : keyInPath(hit.path));
  const holds = await holder(deps, view, results.hits.map(keyOf));
  return { ...results, hits: results.hits.filter((hit) => holds(keyOf(hit))) };
}
