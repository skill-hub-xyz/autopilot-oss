import { emailHash, isRecord, type EmailsAccess, type MatchBasis } from "@autopilot/core";
import type { LinearTeamPerson } from "@autopilot/connectors/linear";
import type { WebConfig } from "../../config";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { moveStamp } from "../../stamp";
import type { WebCall } from "../route";
import { localPartOf, matchPeople, type GitHubSide, type LinearSide, type MatchOutcome } from "./match";
import { keptMembers, type KeptMembers } from "./members";
import { peopleNow } from "./mine";
import { asLinearPerson, changePeople, linearPeople, newPerson, teamIds, type KeptPerson, type PeopleDoc, type WhyUnlinked } from "./people";

/**
 * Autopilot links each person to their Linear account by itself (match.ts), at their sign-in and
 * whenever the team is read again (the tick, and Settings, Team). A match that holds is kept, with
 * how sure it is and what it rests on; one that no longer holds comes off, and admins are shown it.
 * An admin's choice, an account or Not linked, is never touched. A person's own pick from before
 * matching is kept only when the matching agrees.
 */

/** What the matching said this time. */
export interface Relinked {
  doc: PeopleDoc;
  outcomes: Map<number, MatchOutcome>;
  /** How many links it made, changed or took off. */
  changes: number;
}

const HOW_OF: Record<MatchBasis, "email" | "name" | "login"> = {
  "verified-email": "email",
  "public-email": "email",
  "commit-email": "email",
  name: "name",
  login: "login",
};

/**
 * Matches everyone in the team and keeps what changed, moving the change stamp when anything did.
 * Null when Linear, the bucket or the team cannot be read: nothing is changed then. Never throws.
 */
export async function relink(deps: Deps, web: WebConfig): Promise<Relinked | null> {
  if (!deps.ui.team.objects) return null;
  const linear = await linearPeople(deps);
  if (linear === null) return null;
  try {
    const [kept, key] = await Promise.all([keptMembers(deps), deps.secrets().then((secrets) => secrets.runTokenKey)]);
    const ids = teamIds(web, kept);
    const logins = new Map((kept?.members ?? []).map((one) => [one.id, one.login]));
    const accounts: LinearSide[] = linear.map((one) => ({
      id: one.id,
      name: one.name,
      displayName: one.displayName ?? null,
      emailHash: one.email ? emailHash(one.email, key) : null,
      localPart: localPartOf(one.email),
    }));
    let outcomes = new Map<number, MatchOutcome>();
    let notes: string[] = [];
    const at = new Date(deps.now()).toISOString();
    const changed = await changePeople(deps, (doc) => {
      const github: GitHubSide[] = ids.map((id) => {
        const person = doc.people[String(id)];
        return { id, login: logins.get(id) ?? person?.login ?? `#${id}`, name: person?.name ?? null, emails: person?.github?.emails ?? [] };
      });
      outcomes = matchPeople(github, accounts);
      const next = applyMatches({ doc, ids, outcomes, linear, at, logins });
      notes = next.notes;
      return next.doc;
    });
    if (changed === null || "refused" in changed) return null;
    if (notes.length > 0) {
      deps.recent.note("team", `Linear links: ${notes.join("; ")}`);
      await moveStamp(deps);
    }
    return { doc: changed, outcomes, changes: notes.length };
  } catch (error) {
    deps.recent.note("team", `the Linear links could not be matched: ${safeReason(error)}`);
    return null;
  }
}

/** The tick's part: everyone matched again, once a minute. A few words when a link changed. */
export async function relinkByTick(deps: Deps): Promise<string> {
  if (deps.env.web.state !== "on") return "";
  const relinked = await relink(deps, deps.env.web.config);
  return relinked && relinked.changes > 0 ? `team: ${relinked.changes} Linear link(s) changed` : "";
}

/**
 * The people with the matching applied: the very document given when nothing changes. First the
 * links that no longer hold come off, then everyone without one gets the account that fits them,
 * if nobody holds it.
 */
export function applyMatches(input: {
  doc: PeopleDoc;
  ids: readonly number[];
  outcomes: ReadonlyMap<number, MatchOutcome>;
  linear: readonly LinearTeamPerson[];
  at: string;
  logins: ReadonlyMap<number, string>;
}): { doc: PeopleDoc; notes: string[] } {
  const { doc, ids, outcomes, linear, at } = input;
  const people: Record<string, KeptPerson> = { ...doc.people };
  const notes: string[] = [];
  const accountOf = (id: string) => linear.find((one) => one.id === id);

  for (const id of ids) {
    const person = people[String(id)];
    const link = person?.linear;
    if (!person || !link || link.how === "admin") continue;
    // A match by email from before matching was scored, of someone not signed in since: as it was.
    if (link.how === "email" && link.confidence === undefined && person.github === undefined) continue;
    const outcome = outcomes.get(id);
    if (outcome && "account" in outcome && outcome.account === link.account.id) {
      const how = HOW_OF[outcome.basis];
      const confirmedPick = link.how === "self" ? at : link.confirmedPick;
      if (link.how === how && link.confidence === outcome.confidence && link.basis === outcome.basis) continue;
      const found = accountOf(link.account.id);
      people[String(id)] = {
        ...person,
        linear: {
          account: asLinearPerson(found ?? link.account),
          how,
          by: null,
          at: link.at,
          confidence: outcome.confidence,
          basis: outcome.basis,
          ...(confirmedPick === undefined ? {} : { confirmedPick }),
        },
      };
      notes.push(link.how === "self" ? `${person.login}'s own pick is confirmed by ${how}` : `${person.login}'s match now rests on ${outcome.basis}`);
      continue;
    }
    people[String(id)] = { ...person, linear: null, dropped: { account: asLinearPerson(link.account), was: link.how === "self" ? "pick" : "match", at } };
    notes.push(link.how === "self" ? `${person.login}'s own pick is not confirmed, so it is taken off` : `${person.login}'s match no longer holds, so it is taken off`);
  }

  const held = new Set(Object.values(people).flatMap((one) => (one.linear ? [one.linear.account.id] : [])));
  for (const id of ids) {
    const outcome = outcomes.get(id);
    if (!outcome || !("account" in outcome) || held.has(outcome.account)) continue;
    const before = people[String(id)] ?? newPerson(input.logins.get(id) ?? `#${id}`);
    const found = accountOf(outcome.account);
    if (before.linear || before.noLink || !found) continue;
    const { dropped: _dropped, ...person } = before;
    people[String(id)] = {
      ...person,
      linear: { account: asLinearPerson(found), how: HOW_OF[outcome.basis], by: null, at, confidence: outcome.confidence, basis: outcome.basis },
    };
    held.add(outcome.account);
    notes.push(`${person.login} is matched by ${outcome.basis}`);
  }
  return { doc: notes.length === 0 ? doc : { v: 1, people }, notes };
}

/** Why each person without a link has none, for Settings, Team. Without a matching (Linear unread): "unread". */
export function whyUnlinked(relinked: Relinked | null): WhyUnlinked {
  return (id, kept) => {
    if (kept?.noLink) return { why: "admin", by: kept.noLink.by, dropped: null };
    const dropped = kept?.dropped ?? null;
    if (relinked === null) return { why: "unread", by: null, dropped };
    const outcome = relinked.outcomes.get(id);
    if (outcome === undefined) return { why: "no-match", by: null, dropped };
    return { why: "none" in outcome ? outcome.none : "taken", by: null, dropped };
  };
}

/** Whether the App asks for the Email addresses permission, as the tick last read it (members.ts). */
function emailsAsked(kept: KeptMembers | null): { asked: boolean; url: string } | null {
  const said: unknown = kept?.emails;
  return isRecord(said) && typeof said.asked === "boolean" && typeof said.url === "string" ? { asked: said.asked, url: said.url } : null;
}

/**
 * Whether people's verified emails can be read. The newest sign-in that read them settles it;
 * otherwise whether the App asks for the permission, as GitHub last said; otherwise a newest
 * sign-in that could not read them. Undefined while nothing says.
 */
export function emailsAccess(kept: KeptMembers | null, people: PeopleDoc): EmailsAccess | undefined {
  const newest = Object.values(people.people)
    .flatMap((one) => (one.github ? [one.github] : []))
    .sort((a, b) => b.at.localeCompare(a.at))[0];
  if (newest?.read) return { state: "granted" };
  const asked = emailsAsked(kept);
  if (asked) return asked.asked ? { state: "granted" } : { state: "not-asked", url: asked.url };
  return newest ? { state: "not-asked", url: null } : undefined;
}

/** For an admin's Home: how many others have no Linear account linked. Null for a member, and when it cannot be told. */
export async function unlinkedFor(call: Pick<WebCall, "who" | "deps" | "web">): Promise<number | null> {
  if (call.who.role !== "admin" || !call.deps.ui.team.objects) return null;
  try {
    const [kept, people] = await Promise.all([keptMembers(call.deps), peopleNow(call.deps)]);
    return unlinkedCount(call.web, kept, people, call.who.id);
  } catch {
    return null;
  }
}

/** How many people other than `me`, in the team and signed in at least once, have no Linear account linked. */
export function unlinkedCount(web: WebConfig, kept: KeptMembers | null, people: PeopleDoc, me: number): number {
  return teamIds(web, kept).filter((id) => {
    const person = people.people[String(id)];
    return id !== me && person !== undefined && person.lastSignedInAt !== null && person.linear === null;
  }).length;
}
