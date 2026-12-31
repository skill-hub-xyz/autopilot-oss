/**
 * Whose each sample ticket is, and the lists cut to the signed-in person, as the server cuts them
 * (apps/api/src/web/team/shown.ts), by the one rule (core's whose.ts): their own tickets, and
 * the unassigned ones nobody sent or that they sent; an admin may ask for everyone's with
 * `?view=everyone`. A member who opens another person's ticket is told whose
 * it is. Sending an unassigned ticket makes it the sender's. Every person here is made up.
 *
 * - The admin (no case) has most of Home's tickets, so the sample's Home stays full on Me.
 * - `member` (sample-dev) has a question to answer, a run going, a failed run and a backlog ticket.
 * - `unlinked` (web-dev) has no Linear account linked: only the unassigned tickets show.
 * - `no-token` (mobile-dev) has a ticket that waits for their own Claude token.
 * - ENG-930 is unassigned and web-dev sent it (with no Linear account linked, Send could not
 *   assign it): it is web-dev's, and nobody else's Me shows it.
 * - ENG-908 is unassigned and went by the Linear label, so nobody sent it: it is sample-lead's,
 *   who created it in Linear.
 * - The worker that drafted tickets on Runners is sample-approver's draft: another person's list
 *   leaves it out, and a member opening its log, or its draft on New task, is told it is someone
 *   else's.
 */
import { EVERYONE_VIEW, NOT_YOURS, NOT_YOUR_RUN, VIEW_PARAM, personInView, type ViewWord } from "@autopilot/core/screens";
import type {
  ActiveRuns,
  FeaturesPage,
  HomeScreen,
  PullsPage,
  RunnersData,
  SearchResults,
  TicketsPage,
  TicketView,
} from "../api/types";
import type { SampleAnswer } from "./registry";
import { SAMPLE_OWN_RUNS } from "./run-log";
import { sampleAsReviewer, sampleReviewAsks, sampleReviewed } from "./reviewing";
import { sampleIdOf, sampleLinearName, sampleLinkedLinear, sampleLoginOf, sampleNameOf, samplePersonLinear, sampleRole, sampleSignedInAs, sampleTokenWelcome, sampleUnlinked } from "./team";

/** Whose each of Home's tickets is, by the Linear account it is assigned to; null: nobody's yet. */
const OWNERS: Readonly<Record<string, string | null>> = {
  // On the board.
  "ENG-890": "lin-approver",
  "ENG-893": "lin-backend",
  "ENG-896": "lin-approver",
  "ENG-899": "lin-dev",
  "ENG-901": "lin-approver",
  "ENG-902": "lin-approver",
  "ENG-904": "lin-approver",
  "ENG-905": "lin-dev",
  "ENG-906": "lin-lead",
  "ENG-907": "lin-dev",
  "ENG-908": null,
  "ENG-909": "lin-mobile",
  "ENG-910": "lin-approver",
  "ENG-911": null,
  "ENG-912": "lin-approver",
  "ENG-913": "lin-backend",
  "ENG-915": "lin-approver",
  "ENG-916": "lin-approver",
  "ENG-918": "lin-approver",
  "ENG-930": null,
  "ENG-934": null,
  // The Queue's stack (waits.ts).
  "ENG-940": "lin-approver",
  "ENG-941": "lin-approver",
  "ENG-942": "lin-approver",
  "ENG-943": null,
  "ENG-944": "lin-approver",
  // The backlog.
  "ENG-924": null,
  "ENG-925": "lin-backend",
  "ENG-926": null,
  "ENG-927": "lin-lead",
  "ENG-928": "lin-approver",
  "ENG-931": "lin-dev",
  "ENG-932": null,
  "ENG-933": "lin-mobile",
  "ENG-935": null,
  "ENG-970": "lin-approver",
  "ENG-971": "lin-approver",
  "ENG-972": "lin-approver",
  "ENG-973": null,
  // Let Autopilot decide (queue-auto.ts): two more of the five, and the one in flight they need.
  "ENG-974": "lin-approver",
  "ENG-975": null,
  "ENG-960": "lin-approver",
  // Waits for mobile-dev's own Claude token (home.ts).
  "ENG-936": "lin-mobile",
};

/** Every other sample ticket, by its number: spread over the team, some nobody's. */
const ROTA: readonly (string | null)[] = ["lin-approver", "lin-dev", null, "lin-backend", "lin-approver", "lin-mobile", "lin-lead"];

/** Who sent an unassigned ticket, where someone did: by the one rule, the ticket is theirs. */
const SENT_BY: Readonly<Record<string, string>> = { "ENG-930": "web-dev" };
/** An unassigned ticket Autopilot worked that nobody sent: its creator's, by login, when they are in the team. */
const CREATED_BY: Readonly<Record<string, string>> = { "ENG-908": "sample-lead" };

/** Tickets taken by sending them while this page has been open: the sender's now. */
const taken = new Map<string, string>();

/** The Linear account a sample ticket is assigned to; null: nobody's. */
export function sampleOwner(key: string): string | null {
  const upper = key.toUpperCase();
  const kept = taken.get(upper);
  if (kept !== undefined) return kept;
  if (upper in OWNERS) return OWNERS[upper]!;
  const number = Number(/-(\d+)$/.exec(upper)?.[1] ?? Number.NaN);
  return Number.isNaN(number) ? null : (ROTA[number % ROTA.length] ?? null);
}

/** The assignee's name, as a ticket's backlog row says it. */
export const sampleOwnerName = (key: string): string | null => {
  const owner = sampleOwner(key);
  return owner === null ? null : sampleLinearName(owner);
};

interface SampleView {
  everyone: boolean;
  linear: string | null;
  /** Whose page it is, by login: an unassigned ticket they sent is theirs. */
  login: string | null;
  word: ViewWord;
}

/** Whose tickets the call asks for: an admin's Everyone, or one person's, only when the address says so. */
function viewOf(scenario: string | null, query: URLSearchParams | null): SampleView {
  const admin = sampleRole(scenario) === "admin";
  const everyone = admin && query?.get(VIEW_PARAM) === EVERYONE_VIEW;
  const picked = admin ? personInView(query?.get(VIEW_PARAM)) : null;
  const person = picked === null ? undefined : samplePersonLinear(picked);
  if (picked !== null && person !== undefined) {
    return { everyone: false, linear: person, login: sampleLoginOf(picked), word: { view: "person", canSwitch: true, linked: person !== null, person: picked } };
  }
  const linear = sampleLinkedLinear(scenario);
  return { everyone, linear, login: sampleSignedInAs(scenario), word: { view: everyone ? "everyone" : "mine", canSwitch: admin, linked: linear !== null } };
}

const seesIn = (view: SampleView) => (key: string | null | undefined) => {
  if (view.everyone || !key) return true;
  const owner = sampleOwner(key);
  if (owner !== null) return owner === view.linear;
  const sender = SENT_BY[key.toUpperCase()] ?? CREATED_BY[key.toUpperCase()];
  return sender === undefined || sender === view.login;
};

function homeFor(home: HomeScreen, view: SampleView): HomeScreen {
  const holds = seesIn(view);
  if (view.everyone) return { ...home, view: view.word };
  const tickets = home.tickets.filter((ticket) => holds(ticket.key));
  const gates = home.gates.filter((gate) => holds(gate.ticketKey));
  const ids = new Set(gates.map((gate) => gate.id));
  const backlog = home.backlog?.filter((row) => holds(row.key));
  const ready = (backlog ?? []).filter((row) => row.readiness === "ready");
  return {
    ...home,
    view: view.word,
    tickets,
    gates,
    pipeline: home.pipeline.map(({ status }) => ({ status, count: tickets.filter((ticket) => ticket.status === status).length })),
    activity: home.activity.filter((event) => holds(event.ticketKey)),
    ...(home.inFlight ? { inFlight: home.inFlight.filter((run) => holds(run.ticketKey)) } : {}),
    ...(home.cards ? { cards: Object.fromEntries(Object.entries(home.cards).filter(([id]) => ids.has(id))) } : {}),
    ...(backlog ? { backlog } : {}),
    ...(home.suggested !== undefined ? { suggested: [...ready].sort((a, b) => (a.priority || 5) - (b.priority || 5))[0]?.key ?? null } : {}),
  };
}

/** Home's frame count of what needs the person: from their own view, whatever the page shows. */
export function sampleOwnHome(home: HomeScreen, scenario: string | null): HomeScreen {
  // With the reviews asked of them: they count too.
  return { ...homeFor(home, viewOf(scenario, null)), reviews: sampleReviewAsks(scenario) };
}

/** The ticket a search hit opens: /features/ENG-1 or /run/ENG-1. */
const keyInPath = (path: string | null): string | null => /^\/(?:features|run)\/([A-Za-z][A-Za-z0-9]*-\d+)$/.exec(path ?? "")?.[1] ?? null;

/** A ticket's own address: its key, for a check before the answer. */
const TICKET_PATH = /^\/api\/(?:features|tickets)\/([A-Za-z][A-Za-z0-9]*-\d+)(?:\/|$)/;

/** A person's name as Autopilot shows it, by login: their name, else the login. */
const nameOfLogin = (login: string): string => {
  const id = sampleIdOf(login);
  return (id === null ? null : sampleNameOf(id)) || login;
};

/**
 * A member's refusal of another person's ticket, as the server's, before anything is done:
 * whose it is in Linear, or for an unassigned one, who sent it or created it.
 */
function refused(key: string): SampleAnswer {
  const upper = key.toUpperCase();
  const owner = sampleOwner(key);
  const sent = SENT_BY[upper];
  const created = CREATED_BY[upper];
  if (owner === null && (sent ?? created) !== undefined) {
    return { status: 403, body: { error: NOT_YOURS, ticket: upper, assignee: nameOfLogin((sent ?? created)!), by: sent !== undefined ? "sent" : "created" } };
  }
  return { status: 403, body: { error: NOT_YOURS, ticket: upper, assignee: sampleLinearName(owner ?? "") } };
}

/** Before the area answers: another person's ticket, opened or acted on by a member, is refused. */
export function sampleRefusal(method: string, path: string, body: unknown, scenario: string | null): SampleAnswer | null {
  if (sampleRole(scenario) === "admin") return null;
  const view = viewOf(scenario, null);
  const holds = seesIn(view);
  const named = TICKET_PATH.exec(path)?.[1];
  // A reviewer of the ticket reads it, and reviews it; the rest stays its person's (reviewing.ts).
  const reviews = method === "GET" || /^\/api\/features\/[^/]+\/review$/.test(path);
  if (named !== undefined && !holds(named) && !(reviews && sampleReviewed(scenario).has(named.toUpperCase()))) return refused(named);
  if (method === "POST" && path === "/api/send") {
    const key = typeof body === "object" && body !== null ? (body as { ticket?: unknown }).ticket : null;
    if (typeof key === "string" && !holds(key)) return refused(key);
  }
  return null;
}

/** After the area answers: each list cut to the view, and a ticket taken by its send. */
export function sampleCut(method: string, path: string, query: URLSearchParams, body: unknown, scenario: string | null, answer: SampleAnswer): SampleAnswer {
  if (answer.status !== 200 || answer.body === null || typeof answer.body !== "object") return answer;
  const view = viewOf(scenario, query);
  const holds = seesIn(view);
  const cut = (next: unknown): SampleAnswer => ({ status: 200, body: next });
  if (method === "POST") {
    // Sending an unassigned ticket assigns it to the sender first.
    const key = typeof body === "object" && body !== null ? (body as { ticket?: unknown }).ticket : null;
    if (path === "/api/send" && typeof key === "string" && sampleOwner(key) === null && view.linear !== null) taken.set(key.toUpperCase(), view.linear);
    return answer;
  }
  if (path === "/api/home") {
    const unlinked = sampleUnlinked(scenario);
    const token = sampleTokenWelcome(scenario);
    const reviews = sampleReviewAsks(scenario);
    return cut({
      ...homeFor(answer.body as HomeScreen, view),
      ...(unlinked === undefined ? {} : { unlinked }),
      ...(token === undefined ? {} : { token }),
      ...(reviews.length === 0 ? {} : { reviews }),
    });
  }
  // The tickets the person reviews are in their lists too, marked so (reviewing.ts).
  const reviewed = view.everyone ? new Set<string>() : sampleReviewed(scenario);
  const mark = <T extends object>(row: T, key: string | null): T => (key !== null && reviewed.has(key) && !holds(key) ? { ...row, reviewing: true } : row);
  const shows = (key: string | null) => holds(key) || (key !== null && reviewed.has(key));
  if (path === "/api/development/features") {
    const page = answer.body as FeaturesPage;
    const reviewedRow = (row: FeaturesPage["features"][number]) => {
      const marked = mark(row, row.key);
      return marked.reviewing && (row.next.kind === "merge" || row.next.kind === "answer") ? { ...marked, next: { kind: "open" as const, label: "Review" } } : marked;
    };
    return cut({ ...page, features: page.features.filter((row) => shows(row.key)).map(reviewedRow), view: view.word });
  }
  if (path === "/api/development/pulls") {
    const page = answer.body as PullsPage;
    return cut({ ...page, pulls: page.pulls.filter((row) => shows(row.ticketKey)).map((row) => mark(row, row.ticketKey)), view: view.word });
  }
  if (path === "/api/development/tickets") {
    const page = answer.body as TicketsPage;
    return cut({ ...page, tickets: page.tickets.filter((row) => shows(row.key)).map((row) => mark(row, row.key)), view: view.word });
  }
  if (path.startsWith("/api/features/") || /^\/api\/tickets\/[^/]+\/runs$/.test(path)) return sampleAsReviewer(path, answer, scenario);
  if (path === "/api/runners") {
    const data = answer.body as RunnersData;
    // Another person's draft goes too, as the server cuts it.
    const asked = (id: string) => view.everyone || SAMPLE_OWN_RUNS[id] === undefined || SAMPLE_OWN_RUNS[id] === view.login;
    const kept = (row: RunnersData["runs"][number]) => holds(row.ticketKey) && asked(row.id);
    const runs = data.runs.filter(kept);
    const hidden = data.runs.some((row) => row.id === data.failedId && !kept(row));
    const failedId = hidden ? (runs.find((row) => row.kind === "actions" && row.status === "failed")?.id ?? null) : data.failedId;
    return cut({ ...data, runs, failedId, view: view.word });
  }
  if (path === "/api/runs/active") {
    const active = answer.body as ActiveRuns;
    return cut({ ...active, runs: active.runs.filter((run) => holds(run.ticketKey)), view: view.word });
  }
  if (path === "/api/search" && sampleRole(scenario) === "member") {
    const results = answer.body as SearchResults;
    const own = seesIn(viewOf(scenario, null));
    return cut({ ...results, hits: results.hits.filter((hit) => own(hit.kind === "ticket" ? hit.label : keyInPath(hit.path))) });
  }
  if (/^\/api\/runners\/runs\/[^/]+(?:\/log)?$/.test(path) && sampleRole(scenario) === "member") {
    const key = (answer.body as { ticketKey?: unknown }).ticketKey;
    if (typeof key === "string" && !seesIn(viewOf(scenario, null))(key)) return refused(key);
    // Another person's draft: its log is theirs, and names nobody (apps/api/src/web/team/run-door.ts).
    const asker = SAMPLE_OWN_RUNS[path.split("/")[4] ?? ""];
    if (asker !== undefined && asker !== sampleSignedInAs(scenario)) return { status: 403, body: { error: NOT_YOUR_RUN } };
    return answer;
  }
  const ticket = /^\/api\/tickets\/([A-Za-z][A-Za-z0-9]*-\d+)$/.exec(path)?.[1];
  if (ticket !== undefined) {
    // The Send sheet: whose the ticket is, and whether sending it makes it the person's.
    const shown = answer.body as TicketView;
    const owner = sampleOwner(ticket);
    return cut({ ...shown, assignee: owner === null ? null : sampleLinearName(owner), assignsYou: owner === null && view.linear !== null });
  }
  return answer;
}

/** A person's open tickets in Linear, as Settings, Team counts them: those assigned to their Linear account. */
export function sampleOpenTickets(linear: string | null): number | null {
  if (linear === null) return null;
  return Object.values(OWNERS).filter((owner) => owner === linear).length;
}
