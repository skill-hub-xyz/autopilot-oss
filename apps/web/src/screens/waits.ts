import type { WaitSpec } from "../api/actions";
import type { FeatureDetail, TicketRuns, TicketsPage } from "../api/types";
import { TICKETS_KEY, featureKey, getFeature, getTickets } from "./development/api";
import { getTicketRuns } from "./run/api";
import { everyoneInAddress, withView } from "./mine";

/**
 * What each action waits for (api/actions.tsx): the read that tells whether its change has
 * landed, how the ticket reads meanwhile, and what is said when it does not land. Every screen
 * that takes the action starts the same wait, so every screen shows it the same way.
 */

/** The key a ticket's runs are kept under, as the run page reads them. */
export const runsKey = (key: string) => `/api/tickets/${key}/runs`;

/** A browser's clock and the server's may differ by this much, and a run's start is the time its note landed. */
const CLOCK_SLACK_MS = 2 * 60_000;

export const runIdsOf = (runs: TicketRuns): string[] => [
  ...(runs.current === null ? [] : [runs.current.runId]),
  ...runs.earlier.map((run) => run.runId),
];

/**
 * What tells a new run from the ones before it: the runs the ticket had when it was sent, or,
 * for a ticket whose runs were not read then, when it was sent.
 */
export type SentFrom = { known: readonly string[] } | { since: number };

/** Whether the run sent for shows: one is under way, or there is one that was not there when it was sent. */
export function hasNewRun(runs: TicketRuns, from: SentFrom): boolean {
  if (runs.current !== null) return true;
  if ("known" in from) return runIdsOf(runs).some((id) => !from.known.includes(id));
  return runs.earlier.some((run) => Date.parse(run.startedAt) >= from.since - CLOCK_SLACK_MS);
}

const NOT_STARTED = "Autopilot has not started the run after 3 minutes. See Runners for what the agents are doing.";

/**
 * After Start run, Create and start, or Try again and an answer on the run's page: until the
 * ticket's new run shows among its runs, as that page reads them. Autopilot starts it a few
 * seconds after the ticket is sent. Or until the ticket turns out to be held for the tickets
 * that block it in Linear: then no run is coming, and the screens say it is held instead. The
 * late words are for a run that should have come and did not, never for a held ticket.
 */
export const runStarts = (key: string, from: SentFrom): WaitSpec<TicketRuns> => ({
  about: key,
  kind: "run",
  label: "Starting",
  lateWords: NOT_STARTED,
  key: runsKey(key),
  load: (signal) => getTicketRuns(key, signal),
  landed: (runs) => hasNewRun(runs, from) || runs.held !== undefined,
});

/**
 * The same wait, begun on the ticket's own page, after Try again, an answer or a request for
 * changes there: until that page's data shows the run. It hears of a run from the ticket's
 * notes, a moment after the run's page does, so each page waits for what it shows itself.
 * `known`: the runs the ticket had when it was sent. A ticket that turns out to be held ends it too.
 */
export const runShows = (key: string, known: readonly string[]): WaitSpec<FeatureDetail> => ({
  about: key,
  kind: "run",
  label: "Starting",
  lateWords: NOT_STARTED,
  key: featureKey(key),
  load: (signal) => getFeature(key, signal),
  // Claude fixing a pull request's merge conflicts also reads as an agent working, with no run.
  landed: (detail) =>
    (detail.status === "agent_working" && detail.conflicts === undefined) ||
    detail.runs.some((run) => !known.includes(run.runId)) ||
    detail.held !== undefined,
});

/** After Stop run: until that run is no longer the ticket's run under way. The worker ends it. */
export const runStops = (key: string, runId: string): WaitSpec<TicketRuns> => ({
  about: key,
  kind: "stop",
  label: "Stopping",
  tone: "neutral",
  lateWords: "The run is still going, 3 minutes after it was stopped.",
  key: runsKey(key),
  load: (signal) => getTicketRuns(key, signal),
  landed: (runs) =>
    runs.current === null ||
    runs.current.runId !== runId ||
    (runs.current.state !== "starting" && runs.current.state !== "running" && runs.current.state !== "unknown"),
});

/**
 * After a merge on the ticket's page: until Linear has moved the ticket on from the state it
 * had. Linear closes a ticket a few seconds after its pull request merges, so a read made at
 * once still finds it open.
 */
export const linearCloses = (key: string, was: string): WaitSpec<FeatureDetail> => ({
  about: key,
  kind: "merge",
  label: "Merged",
  tone: "completed",
  note: "Linear is closing the ticket",
  lateWords: `Linear still has the ticket as ${was}, 3 minutes after the merge. It closes a ticket when its pull request merges: see the ticket in Linear.`,
  key: featureKey(key),
  load: (signal) => getFeature(key, signal),
  landed: (detail) => detail.state !== was,
});

/**
 * After a merge in the list of pull requests, of one that names a ticket: until Linear no
 * longer lists the ticket as open. One that was closed already is done at the first look.
 */
export const ticketCloses = (key: string): WaitSpec<TicketsPage> => ({
  about: key,
  kind: "merge",
  label: "Merged",
  tone: "completed",
  note: "Linear is closing the ticket",
  lateWords:
    "Linear still lists the ticket as open, 3 minutes after the merge. It closes a ticket when its pull request merges: see the ticket in Linear.",
  // The list the page shows, Me or an admin's Everyone (mine.tsx): the wait reads what is on screen.
  key: withView(TICKETS_KEY, everyoneInAddress()),
  load: (signal) => getTickets(signal, everyoneInAddress()),
  landed: (page) => !page.tickets.some((ticket) => ticket.key === key),
});
