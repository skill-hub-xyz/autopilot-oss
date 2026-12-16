import {
  EVERYONE_VIEW,
  INSIGHTS_TICKETS_KEY,
  NOT_YOURS,
  RUN_ID,
  VIEW_PARAM,
  personInView,
  readInsightsRows,
  readRunRecord,
  senderOfRuns,
  runRecordKey,
  type NotYoursAnswer,
  type Role,
  type RunOwner,
  type ViewWord,
} from "@autopilot/core";
import type { LinearAssignee, LinearIssue } from "@autopilot/connectors/linear";
import { safeReason } from "../../errors";
import { UpstreamError } from "../../home";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { isTeamTicketKey } from "../../send";
import { sinceChange } from "../../stamp";
import type { WebCall } from "../route";
import { startedFor } from "../runs/provide";
import { linksOf, readPeople, type PeopleDoc } from "./people";

/**
 * Team, step 2 (docs/design/README.md, "Whose tickets a screen shows"): a person sees their own
 * tickets and the unassigned ones, everywhere tickets and their runs appear. "Their own" is the
 * ticket's assignee in Linear being the Linear account linked to them in Settings, Team. An admin
 * may ask for everyone's (`?view=everyone`); a member's lists are always their own, whatever they
 * ask. Cut here, on the server: a member who opens another person's ticket or run, or acts on
 * one, is refused with whose it is (NOT_YOURS), never shown its content.
 *
 * Whose a ticket is follows the one rule (core's whose.ts): the person linked to its Linear
 * assignee; with no assignee, who sent it; with neither, nobody, and then everyone sees it. The
 * assignee comes from Linear: Home's board and the open tickets bring it along, and are kept here
 * as they are read; any other ticket is asked for, 50 to a request, and kept a minute, or until
 * the change stamp moves (a webhook from Linear moves it when a ticket changes). Who sent an
 * unassigned ticket comes from Insights' rows, read once a minute at most.
 */

/** Whose tickets one call's lists hold. */
export interface View {
  /** An admin who asked for everyone's. */
  everyone: boolean;
  /** The shown person's linked Linear account, by Linear's id. Null: none linked, or the people could not be read. */
  linear: string | null;
  /** The caller's role. */
  role: Role;
  /**
   * An admin who picked one other person (Team, step 4), by GitHub's number: the lists hold what
   * that person sees. Null: the caller's own, or everyone's.
   */
  person: number | null;
  /** The shown person's login, for the unassigned tickets they sent. Left out: not known, and an unassigned ticket is everyone's. */
  login?: string | null;
}

/** How long this copy keeps whose a ticket is, and each person's links. */
export const ASSIGNEES_KEEP_MS = 60_000;
/** The most tickets asked about one at a time when the port cannot ask for many at once. */
const ONE_BY_ONE = 20;

/** Each person's links, kept a minute by this copy. Empty when the bucket does not answer: nobody is linked. */
export async function peopleNow(deps: Deps): Promise<PeopleDoc> {
  const held = deps.webMemory.people;
  if (held && deps.now() - held.at < ASSIGNEES_KEEP_MS && sinceChange(deps, held.at)) return held.doc;
  try {
    const doc = await readPeople(deps);
    deps.webMemory.people = { at: deps.now(), doc };
    return doc;
  } catch (error) {
    deps.recent.note("team", `the people's links could not be read: ${safeReason(error)}`);
    return held?.doc ?? { v: 1, people: {} };
  }
}

/** The Linear account linked to a person, by Linear's id. Null: none. */
export async function linkedLinear(deps: Deps, githubId: number): Promise<string | null> {
  return (await peopleNow(deps)).people[String(githubId)]?.linear?.account.id ?? null;
}

/**
 * Whose tickets a call's lists hold: the caller's own; everyone's, or one other person's (`?view=`
 * with their GitHub id), only for an admin who asks. A member's ask is ignored: their own.
 */
export async function viewOf(call: Pick<WebCall, "who" | "query" | "deps">): Promise<View> {
  const asked = call.query.get(VIEW_PARAM);
  if (call.who.role === "admin") {
    if (asked === EVERYONE_VIEW) return { everyone: true, linear: await linkedLinear(call.deps, call.who.id), role: "admin", person: null };
    const person = personInView(asked);
    if (person !== null && person !== call.who.id) {
      const kept = (await peopleNow(call.deps)).people[String(person)];
      return { everyone: false, linear: kept?.linear?.account.id ?? null, role: "admin", person, login: kept?.login ?? null };
    }
  }
  return await ownView(call.deps, call.who);
}

/** The person's own view, whatever the address asks: the frame's counts and the alerts. */
export async function ownView(deps: Deps, who: { id: number; role: Role; login?: string }): Promise<View> {
  return { everyone: false, linear: await linkedLinear(deps, who.id), role: who.role, person: null, ...(who.login !== undefined ? { login: who.login } : {}) };
}

/** What a list's answer says of the view. */
export const viewWord = (view: View): ViewWord => ({
  view: view.everyone ? "everyone" : view.person !== null ? "person" : "mine",
  canSwitch: view.role === "admin",
  linked: view.linear !== null,
  ...(view.person !== null && !view.everyone ? { person: view.person } : {}),
});

/**
 * Whether the view holds a ticket, by the one rule (whose.ts): everyone's; one assigned to the
 * person's linked Linear account; or one with no assignee that they sent, or that nobody sent.
 * `sender` left out: not known, and an unassigned ticket is everyone's.
 */
export const sees = (view: View, assignee: LinearAssignee | null | undefined, sender?: string | null): boolean => {
  if (view.everyone) return true;
  if (assignee) return assignee.id === view.linear;
  if (!sender || view.login === undefined) return true;
  return view.login !== null && sender.toLowerCase() === view.login.toLowerCase();
};

/**
 * Whose each of these tickets is when nobody has it in Linear, as Insights' rows say (core's
 * whose.ts): who sent it (the first of its runs that says who sent or started it), else the person
 * linked to the Linear account that created it. A ticket Autopilot never worked has no row, so an
 * unassigned one in the backlog stays everyone's to take. Read once a minute at most by this copy, or when the
 * change stamp moves. Empty when the rows cannot be read: then an unassigned ticket is everyone's.
 */
export async function sendersOf(deps: Deps, keys: Iterable<string>): Promise<Map<string, string>> {
  const held = deps.webMemory.senders;
  let all: Map<string, string>;
  if (held && deps.now() - held.at < ASSIGNEES_KEEP_MS && sinceChange(deps, held.at)) all = held.byKey;
  else {
    all = new Map();
    try {
      const there = await deps.ui.development.writes?.getJsonTagged(INSIGHTS_TICKETS_KEY);
      const rows = readInsightsRows(there?.value ?? null)?.rows ?? [];
      const people = rows.some((row) => row.creator) ? await peopleNow(deps) : null;
      const links = people === null ? new Map<string, number>() : linksOf(people);
      for (const row of rows) {
        const creator = row.creator ? links.get(row.creator) : undefined;
        const sender = senderOfRuns(row.runs) ?? (creator !== undefined ? (people!.people[String(creator)]?.login ?? null) : null);
        if (sender) all.set(row.key, sender);
      }
      deps.webMemory.senders = { at: deps.now(), byKey: all };
    } catch (error) {
      deps.recent.note("team", `who sent the tickets could not be read: ${safeReason(error)}`);
      return new Map();
    }
  }
  const out = new Map<string, string>();
  for (const key of keys) {
    const sender = all.get(key);
    if (sender) out.set(key, sender);
  }
  return out;
}

/** Keeps whose each ticket is, as a read of Linear just gave it. */
export function keepAssignees(deps: Deps, found: Iterable<readonly [string, LinearAssignee | null]>, at: number = deps.now()): void {
  const kept = (deps.webMemory.assignees ??= new Map());
  for (const [key, assignee] of found) kept.set(key, { at, assignee });
  // A copy lives for hours: what is long out of date is let go.
  if (kept.size > 2_000) for (const [key, entry] of kept) if (deps.now() - entry.at > ASSIGNEES_KEEP_MS) kept.delete(key);
}

/** Keeps the assignees a read of tickets brought along. A ticket read without them is left out. */
export function keepIssueAssignees(deps: Deps, issues: readonly { identifier: string; assignee?: LinearAssignee | null }[], at?: number): void {
  keepAssignees(
    deps,
    issues.flatMap((issue) => (issue.assignee === undefined ? [] : [[issue.identifier, issue.assignee] as const])),
    at,
  );
}

/**
 * Whose each of these tickets is: its assignee, null when nobody is (or Linear does not have it).
 * What this copy kept in the last minute is used; the rest is asked of Linear. Throws an
 * UpstreamError when Linear cannot say: a list that cannot be cut is not shown.
 */
export async function assigneesOf(deps: Deps, keys: Iterable<string>): Promise<Map<string, LinearAssignee | null>> {
  const team = deps.env.teamKey;
  const kept = deps.webMemory.assignees;
  const found = new Map<string, LinearAssignee | null>();
  const missing: string[] = [];
  for (const key of new Set(keys)) {
    const entry = kept?.get(key);
    if (entry && deps.now() - entry.at < ASSIGNEES_KEEP_MS && sinceChange(deps, entry.at)) found.set(key, entry.assignee);
    else if (isTeamTicketKey(key, team)) missing.push(key);
    // Not one of the team's tickets: nobody's in this team.
    else found.set(key, null);
  }
  if (missing.length === 0) return found;
  let asked: Map<string, LinearAssignee | null>;
  try {
    const linear = await deps.linear();
    if (linear.assignees) asked = await linear.assignees(team, missing);
    else {
      asked = new Map();
      for (const key of missing.slice(0, ONE_BY_ONE)) {
        const issue: LinearIssue | null = await linear.getIssue(key);
        if (issue) asked.set(key, issue.assignee ?? null);
      }
    }
  } catch (error) {
    throw new UpstreamError("Linear", error);
  }
  const at = deps.now();
  // A ticket Linear does not have is nobody's.
  const answered = missing.map((key) => [key, asked.get(key) ?? null] as const);
  keepAssignees(deps, answered, at);
  for (const [key, assignee] of answered) found.set(key, assignee);
  return found;
}

/** Whose one ticket is. */
export async function assigneeOfTicket(deps: Deps, key: string): Promise<LinearAssignee | null> {
  return (await assigneesOf(deps, [key])).get(key) ?? null;
}

/** The refusal of another person's ticket. */
export function notYours(key: string, assignee: LinearAssignee): HttpResponse {
  const body: NotYoursAnswer = { error: NOT_YOURS, ticket: key, assignee: assignee.name };
  return json(403, body);
}

/**
 * Null when the caller may open and act on this ticket: an admin always, a member when it is
 * theirs or nobody's. Otherwise the refusal, with whose it is.
 */
export async function refuseOthers(call: { who: { id: number; role: Role }; deps: Deps }, key: string | null): Promise<HttpResponse | null> {
  // Only a ticket assigned to someone else is refused: an unassigned one may be opened and taken.
  if (call.who.role === "admin" || key === null || !isTeamTicketKey(key, call.deps.env.teamKey)) return null;
  const [assignee, view] = await Promise.all([assigneeOfTicket(call.deps, key), ownView(call.deps, call.who)]);
  return assignee !== null && !sees(view, assignee) ? notYours(key, assignee) : null;
}

/**
 * The ticket a run is of: from its record, else from the worker task ECS still has. Null when
 * it is of none (a draft, an explanation) or neither knows it. Kept for good once known.
 */
export async function ticketOfRun(deps: Deps, runId: string): Promise<string | null> {
  if (!RUN_ID.test(runId)) return null;
  const kept = (deps.webMemory.runTickets ??= new Map());
  const held = kept.get(runId);
  if (held && (held.ticket !== null || deps.now() - held.at < ASSIGNEES_KEEP_MS)) return held.ticket;
  let ticket: string | null = null;
  const objects = deps.ui.development.writes;
  if (objects) {
    const there = await objects.getJsonTagged(runRecordKey(runId)).catch(() => null);
    ticket = readRunRecord(there?.value ?? null, runId)?.ticket ?? null;
  }
  if (ticket === null) {
    const tasks = await deps.launcher.recentTasks().catch(() => null);
    const task = tasks?.find((one) => one.runId === runId);
    ticket = task ? startedFor(task.startedBy).ticketKey : null;
  }
  kept.set(runId, { at: deps.now(), ticket });
  return ticket;
}

/**
 * Whose a run is as it starts: the ticket's assignee, and the person linked to that Linear
 * account. Null when the ticket is unassigned, or its assignee is not known. Never throws.
 */
export async function runOwnerOf(deps: Deps, assignee: LinearAssignee | null | undefined): Promise<RunOwner | null> {
  if (!assignee) return null;
  const people = await peopleNow(deps);
  const person = linksOf(people).get(assignee.id) ?? null;
  return { linear: assignee.id, person, login: person === null ? null : (people.people[String(person)]?.login ?? null) };
}

/**
 * Taking a ticket: when a person sends an unassigned ticket to Autopilot, or starts its run,
 * it is assigned to them in Linear first. Nothing to do when it has an assignee, or the person
 * has no Linear account linked. Throws when Linear refuses.
 */
export async function takeTicket(deps: Deps, who: { id: number; login: string }, issue: { id: string; identifier: string; assignee?: LinearAssignee | null }): Promise<boolean> {
  if (issue.assignee) return false;
  const people = await peopleNow(deps);
  const link = people.people[String(who.id)]?.linear;
  if (!link) return false;
  const linear = await deps.linear();
  // A ticket read without its assignee is asked about first: it may have one.
  if (issue.assignee === undefined && (await assigneeOfTicket(deps, issue.identifier)) !== null) return false;
  if (!linear.assign) return false;
  await linear.assign(issue.id, link.account.id);
  keepAssignees(deps, [[issue.identifier, { id: link.account.id, name: link.account.name }]]);
  deps.recent.note("team", `${issue.identifier} assigned to ${who.login} as they took it`);
  return true;
}
