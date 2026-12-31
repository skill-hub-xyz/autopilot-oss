import {
  EVERYONE_VIEW,
  INSIGHTS_TICKETS_KEY,
  NOT_YOURS,
  VIEW_PARAM,
  personInView,
  readInsightsRows,
  senderOfRuns,
  type NotYoursAnswer,
  type NotYoursBy,
  type Role,
  type RunOwner,
  type ViewWord,
} from "@autopilot/core";
import type { LinearAssignee, LinearIssue } from "@autopilot/connectors/linear";
import { claudeChoiceKey, sentByOfPick } from "../../claude-choice";
import { safeReason } from "../../errors";
import { UpstreamError } from "../../home";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { isTeamTicketKey } from "../../send";
import { sinceChange } from "../../stamp";
import type { WebCall } from "../route";
import { linksOf, readPeople, type PeopleDoc } from "./people";

/**
 * Team, step 2 (docs/design/README.md, "Whose tickets a screen shows"): a person sees their own
 * tickets and the unassigned ones that are nobody's, everywhere tickets and their runs appear.
 * An admin may ask for everyone's (`?view=everyone`); a member's lists are always their own,
 * whatever they ask. Cut here, on the server: a member who opens another person's ticket or run,
 * or acts on one, is refused with whose it is (NOT_YOURS), never shown its content. The lists
 * (sees) and the door (refuseFor) give the same answer for every ticket but one: an unassigned
 * ticket whose sender only its pick names (sentOfPick: a person with no Linear account linked
 * sent it, and no run of it has started yet; the first that starts keeps the Send, however long
 * it waited). The door, Send and the alerts read the pick, one ticket at a time; the lists do
 * not, so another member may find such a ticket listed as nobody's and be refused when they open it.
 *
 * Whose a ticket is follows the one rule (core's whose.ts): the person linked to its Linear
 * assignee; with no assignee, who sent it, else who created it; with none, nobody, and then
 * everyone sees it. The
 * assignee comes from Linear: Home's board and the open tickets bring it along, and are kept here
 * as they are read; any other ticket is asked for, 50 to a request, and kept a minute, or until
 * the change stamp moves (a webhook from Linear moves it when a ticket changes). Who sent an
 * unassigned ticket comes from Insights' rows, read once a minute at most. Each person's links
 * are kept a minute too, or until the stamp moves (a save in Settings, Team moves it). Every call
 * looks at the stamp first (web.ts), a write as a read; and a call let in or refused by whose a
 * ticket is never goes by links kept from before (doorView): when they cannot be read fresh, it
 * is answered that AWS could not be asked. The lists and the frame go on with the copy kept before.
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
  /** The shown person's GitHub account id, for the drafts they asked for (shown.ts). Left out: not known. */
  account?: number;
  /**
   * The tickets the shown person reviews and that are not theirs (reviews/lists.ts): Development's
   * lists hold them too, marked as reviews. Left out: none, or a view that is not a list's.
   */
  reviews?: ReadonlySet<string>;
}

/** How long this copy keeps whose a ticket is, and each person's links. */
export const ASSIGNEES_KEEP_MS = 60_000;
/** The most tickets asked about one at a time when the port cannot ask for many at once. */
const ONE_BY_ONE = 20;

/**
 * Each person's links, kept a minute by this copy, with when they were read (this copy's clock).
 * When the bucket does not answer: for a list, the frame or an alert, the copy kept before, and
 * when none is kept, what the bucket threw. For a call let in or refused by whose a ticket is
 * (`door`), never a copy kept before: it may be from before a link was moved, so the call is
 * answered that it could not ask (an UpstreamError, AWS), as when Linear cannot say whose a ticket is.
 */
async function peopleKept(deps: Deps, door = false): Promise<{ at: number; doc: PeopleDoc }> {
  const held = deps.webMemory.people;
  if (held && deps.now() - held.at < ASSIGNEES_KEEP_MS && sinceChange(deps, held.at)) return held;
  try {
    const kept = { at: deps.now(), doc: await readPeople(deps) };
    deps.webMemory.people = kept;
    return kept;
  } catch (error) {
    deps.recent.note("team", `the people's links could not be read: ${safeReason(error)}`);
    if (door) throw new UpstreamError("AWS", error);
    if (held) return held;
    throw error;
  }
}

/** Each person's links (peopleKept). Empty when the bucket does not answer and none is kept: nobody is linked. */
export async function peopleNow(deps: Deps): Promise<PeopleDoc> {
  return await peopleKept(deps).then(
    (kept) => kept.doc,
    () => ({ v: 1 as const, people: {} }),
  );
}

/** Each person's links as an alert is addressed by them: the copy kept before when the bucket does not answer. Throws when it does not, and none is kept. */
export async function peopleForAlerts(deps: Deps): Promise<PeopleDoc> {
  return (await peopleKept(deps)).doc;
}

/** Each person's links for the door: read fresh when due, never the copy kept before. Throws an UpstreamError (AWS) when they cannot be. */
async function peopleForDoor(deps: Deps): Promise<PeopleDoc> {
  return (await peopleKept(deps, true)).doc;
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
      return { everyone: false, linear: kept?.linear?.account.id ?? null, role: "admin", person, login: kept?.login ?? null, account: person };
    }
  }
  return await ownView(call.deps, call.who);
}

/**
 * The person's own view, whatever the address asks: the frame's counts and the alerts. Their
 * links from `people` when given, else as the lists read them (peopleNow).
 */
export async function ownView(deps: Deps, who: { id: number; role: Role; login?: string }, people?: PeopleDoc): Promise<View> {
  return {
    everyone: false,
    linear: (people ?? (await peopleNow(deps))).people[String(who.id)]?.linear?.account.id ?? null,
    role: who.role,
    person: null,
    ...(who.login !== undefined ? { login: who.login } : {}),
    account: who.id,
  };
}

/**
 * The person's own view for a call let in or refused by whose a ticket is (refuseOthers, Send):
 * their links read fresh when due, never the copy kept before (peopleForDoor). Throws an
 * UpstreamError when they cannot be read.
 */
export async function doorView(deps: Deps, who: { id: number; role: Role; login?: string }): Promise<View> {
  return await ownView(deps, who, await peopleForDoor(deps));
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

/** Whose an unassigned ticket is by Insights' rows: the login of who sent it, or of who created it when nobody sent it. */
export interface SentBy {
  login: string;
  by: NotYoursBy;
}

/**
 * Whose each unassigned ticket is, as Insights' rows say (core's whose.ts): who sent it (the
 * first of its runs that says who sent or started it), else the person linked to the Linear
 * account that created it. A ticket Autopilot never worked has no row, so an unassigned one in
 * the backlog stays everyone's to take; with no rows yet (a new install, or no bucket) nobody
 * sent anything. Read once a minute at most by this copy, or when the change stamp moves.
 *
 * Throws an UpstreamError (AWS) when the rows, or the people they need, cannot be read, or are
 * not in the form Autopilot writes: "could not be read" is never "nobody sent it", which would
 * make every unassigned ticket everyone's. A copy read before does not stand in for a fresh read
 * that failed: it cannot know the tickets sent since, and those would be everyone's. For the
 * door (`door`), the people's links a creator is found by are as fresh as the door's own
 * (peopleForDoor): what was kept on older links is read again.
 */
async function sentByAll(deps: Deps, door = false): Promise<Map<string, SentBy>> {
  const held = deps.webMemory.senders;
  const fresh = (at: number) => deps.now() - at < ASSIGNEES_KEEP_MS && sinceChange(deps, at);
  if (held && fresh(held.at) && (!door || held.linksAt === undefined || fresh(held.linksAt))) return held.byKey;
  const all = new Map<string, SentBy>();
  let linksAt: number | undefined;
  try {
    const there = (await deps.ui.development.writes?.getJsonTagged(INSIGHTS_TICKETS_KEY)) ?? null;
    const doc = there === null ? null : readInsightsRows(there.value);
    if (there !== null && doc === null) throw new Error(`${INSIGHTS_TICKETS_KEY} is not in the form Autopilot writes`);
    const rows = doc?.rows ?? [];
    const kept = rows.some((row) => row.creator && !senderOfRuns(row.runs)) ? await peopleKept(deps, door) : null;
    linksAt = kept?.at;
    const people = kept?.doc ?? null;
    const links = people === null ? new Map<string, number>() : linksOf(people);
    for (const row of rows) {
      const sender = senderOfRuns(row.runs);
      if (sender) {
        all.set(row.key, { login: sender, by: "sent" });
        continue;
      }
      const creator = row.creator ? links.get(row.creator) : undefined;
      const login = creator !== undefined ? (people!.people[String(creator)]?.login ?? null) : null;
      if (login) all.set(row.key, { login, by: "created" });
    }
  } catch (error) {
    deps.recent.note("team", `who sent the tickets could not be read: ${safeReason(error instanceof UpstreamError ? error.cause : error)}`);
    throw error instanceof UpstreamError ? error : new UpstreamError("AWS", error);
  }
  deps.webMemory.senders = { at: deps.now(), byKey: all, ...(linksAt !== undefined ? { linksAt } : {}) };
  return all;
}

/** Whose each of these unassigned tickets is, by login (sentByAll). A ticket nobody's is left out. Throws as sentByAll. */
export async function sendersOf(deps: Deps, keys: Iterable<string>): Promise<Map<string, string>> {
  const all = await sentByAll(deps);
  const out = new Map<string, string>();
  for (const key of keys) {
    const sent = all.get(key);
    if (sent) out.set(key, sent.login);
  }
  return out;
}

/**
 * Whose these unassigned tickets are, for a list cut to the view (sendersOf). Null when that
 * cannot be read now: a member's list, or the one person an admin picked, then leaves every
 * unassigned ticket out, as it may be another person's. An admin's own list reads them as
 * nobody's, as it always has: an admin may open any ticket.
 */
export async function sendersForList(deps: Deps, view: View, keys: readonly string[]): Promise<Map<string, string> | null> {
  if (keys.length === 0 || view.everyone || view.login === undefined) return new Map();
  try {
    return await sendersOf(deps, keys);
  } catch {
    return view.role === "admin" && view.person === null ? new Map() : null;
  }
}

/**
 * Whose one unassigned ticket is, as the door and the alerts read it: who sent it, as Insights'
 * rows say (sentByAll; `door` as there), else as its pick says (sentOfPick: a Send put the label
 * on before any run of it started), else who created it, as the rows say. Null: nobody's. Throws
 * as sentByAll, and as sentOfPick when the rows name no sender.
 */
export async function sentByOf(deps: Deps, key: string, door = false): Promise<SentBy | null> {
  const rows = (await sentByAll(deps, door)).get(key) ?? null;
  if (rows?.by === "sent") return rows;
  const sent = await sentOfPick(deps, key);
  return sent !== null ? { login: sent, by: "sent" } : rows;
}

/**
 * Who put the label on a ticket with a Send, by login, as its pick says (claude-choice.ts,
 * SentMark). The Send marks it as the label goes on, so a ticket sent by a person with no Linear
 * account linked, which nobody can be assigned, is theirs from the Send on, while its first run
 * waits to start. Null: no Send did, a pick kept before the mark was, or no bucket. Kept a minute
 * per ticket by this copy, or until the change stamp moves (a Send moves it). Throws an
 * UpstreamError (AWS) when the pick cannot be read: "could not be read" is never "nobody sent it".
 */
async function sentOfPick(deps: Deps, key: string): Promise<string | null> {
  const objects = deps.ui.objects;
  if (!objects) return null;
  const kept = (deps.webMemory.sentPicks ??= new Map());
  const held = kept.get(key);
  if (held && deps.now() - held.at < ASSIGNEES_KEEP_MS && sinceChange(deps, held.at)) return held.by;
  let by: string | null;
  try {
    by = sentByOfPick(await objects.getJson(claudeChoiceKey(key)));
  } catch (error) {
    deps.recent.note("team", `who sent ${key} could not be read from its pick: ${safeReason(error)}`);
    throw new UpstreamError("AWS", error);
  }
  kept.set(key, { at: deps.now(), by });
  // A copy lives for hours: what is long out of date is let go.
  if (kept.size > 2_000) for (const [one, entry] of kept) if (deps.now() - entry.at > ASSIGNEES_KEEP_MS) kept.delete(one);
  return by;
}

/** Forgets what this copy kept of who sent a ticket by its pick: a Send just marked it. */
export function forgetSentPick(deps: Deps, key: string): void {
  deps.webMemory.sentPicks?.delete(key);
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

/**
 * The refusal of another person's ticket: assigned to them in Linear, by the name Linear gives;
 * or unassigned and theirs by Insights' rows (`by`), by their name in Autopilot.
 */
export function notYours(key: string, assignee: Pick<LinearAssignee, "name">, by?: NotYoursBy): HttpResponse {
  const body: NotYoursAnswer = { error: NOT_YOURS, ticket: key, assignee: assignee.name, ...(by ? { by } : {}) };
  return json(403, body);
}

/** A person's name as Autopilot shows it, by their login: as GitHub gave it at sign-in, else the login. */
async function nameOfLogin(deps: Deps, login: string): Promise<string> {
  const wanted = login.toLowerCase();
  const kept = Object.values((await peopleNow(deps)).people).find((person) => person.login.toLowerCase() === wanted);
  return kept?.name || login;
}

/**
 * Null when the view holds the ticket by the one rule (whose.ts), as the lists hold it (sees,
 * shown.ts' holder): its assignee is the view's person; or it has none, and the view's person
 * sent it, or nobody did and they created it, or it is nobody's. Otherwise the refusal, with
 * whose it is. `assignee` is the ticket's in Linear now, and `view` the door's (doorView); who
 * sent an unassigned one is read only then, on links as fresh as the view's. Throws an
 * UpstreamError when Linear was not asked and who sent it cannot be read: the door then answers
 * that it could not ask (502), as when Linear cannot say whose it is.
 */
export async function refuseFor(deps: Deps, view: View, key: string, assignee: LinearAssignee | null): Promise<HttpResponse | null> {
  if (assignee) return sees(view, assignee) ? null : notYours(key, assignee);
  if (view.everyone || view.login === undefined) return null;
  const sent = await sentByOf(deps, key, true);
  if (sent === null || sees(view, null, sent.login)) return null;
  return notYours(key, { name: await nameOfLogin(deps, sent.login) }, sent.by);
}

/**
 * Null when the caller may open and act on this ticket: an admin always, a member when it is
 * theirs or nobody's by the one rule, as their lists hold it (refuseFor). Otherwise the refusal,
 * with whose it is.
 */
export async function refuseOthers(call: { who: { id: number; login: string; role: Role }; deps: Deps }, key: string | null): Promise<HttpResponse | null> {
  if (call.who.role === "admin" || key === null || !isTeamTicketKey(key, call.deps.env.teamKey)) return null;
  const [assignee, view] = await Promise.all([assigneeOfTicket(call.deps, key), doorView(call.deps, call.who)]);
  return await refuseFor(call.deps, view, key, assignee);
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
