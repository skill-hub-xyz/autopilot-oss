import { isOwner, type Owner } from "@autopilot/core";
import type { PullAsked, PullReview } from "@autopilot/connectors/github-pulls";
import { safeReason } from "../../errors";
import { UpstreamError } from "../../home";
import type { Deps } from "../../ports";
import { sinceChange } from "../../stamp";
import type { PullDetailFacts } from "../development/facts";
import { ticketPulls } from "../development/features";
import { keptMembers, teamOrg } from "./members";
import { assigneeOfTicket, runOwnerOf, sendersOf } from "./mine";

/**
 * Who reviews a ticket (docs/how-it-works.md, "Reviewers"). Anyone GitHub lists on one of the
 * ticket's pull requests: asked to review (a person by login, or a member of an asked team, read
 * with the App's Members permission), or having reviewed it. Worked out from GitHub, never declared
 * by the person, and kept by this copy for REVIEWERS_KEEP_MS: taken off a pull request, a person is
 * no longer one within a minute (the pull requests themselves are kept 15 seconds). A pull request
 * that is merged or closed still lists them, so they keep their reading.
 *
 * A reviewer reads what the ticket's person reads, and reviews; steering stays with its person and
 * admins (route.ts, `reviewers`). Who a caller is on GitHub is the login GitHub lists for their
 * account now (the organization's members, as the tick keeps them), not the one in their session.
 */

/** How long this copy keeps who reviews a ticket. */
export const REVIEWERS_KEEP_MS = 45_000;
/** How long this copy keeps a team's members, and the App's installation on the organization. */
export const TEAM_KEEP_MS = 45_000;
const INSTALL_KEEP_MS = 10 * 60_000;

/** One pull request of the ticket, as a review reads it. */
export interface ReviewedPull {
  /** owner/name#number, lower case. */
  key: string;
  detail: PullDetailFacts;
}

/** Who GitHub lists on a ticket's pull requests. */
export interface TicketReviewers {
  title: string;
  /** People asked or having reviewed, by login, lower case. */
  people: Set<string>;
  /** Teams asked, by slug. */
  teams: { slug: string; name: string }[];
  pulls: ReviewedPull[];
}

interface Memory {
  tickets: Map<string, { at: number; value: TicketReviewers | null }>;
  teams: Map<string, { at: number; logins: Set<string> | null }>;
  install?: { at: number; id: number | null };
}

const memories = new WeakMap<Deps, Memory>();

function memoryOf(deps: Deps): Memory {
  let memory = memories.get(deps);
  if (!memory) {
    memory = { tickets: new Map(), teams: new Map() };
    memories.set(deps, memory);
  }
  return memory;
}

const lower = (text: string) => text.toLowerCase();

/** Whoever reviewed a pull request: people, not bots; a review still pending is nobody's yet. */
export const reviewedBy = (reviews: readonly PullReview[]): string[] =>
  reviews.flatMap((review) => (review.author && !review.author.bot && review.state !== "pending" ? [review.author.login] : []));

/** Who is asked to review it now, by kind. */
export const askedOn = (asked: readonly PullAsked[] | undefined) => ({
  people: (asked ?? []).filter((one) => one.kind === "person").map((one) => one.login),
  teams: (asked ?? []).filter((one) => one.kind === "team"),
});

/**
 * Who reviews a ticket, as GitHub lists them on its pull requests now, kept REVIEWERS_KEEP_MS.
 * Null when the team has no such ticket of Autopilot's. Throws UpstreamError when Linear or GitHub
 * cannot be asked and nothing was kept.
 */
export async function reviewersOf(deps: Deps, key: string): Promise<TicketReviewers | null> {
  const memory = memoryOf(deps);
  const held = memory.tickets.get(key);
  if (held && deps.now() - held.at < REVIEWERS_KEEP_MS && sinceChange(deps, held.at)) return held.value;
  const found = await ticketPulls(key, deps);
  let value: TicketReviewers | null = null;
  if (found) {
    const people = new Set<string>();
    const teams = new Map<string, string>();
    const pulls: ReviewedPull[] = [];
    for (const [pull, detail] of found.details) {
      if (!detail) continue;
      pulls.push({ key: pull, detail });
      for (const login of reviewedBy(detail.reviews)) people.add(lower(login));
      for (const review of detail.history ?? []) if (review.author && !review.author.bot) people.add(lower(review.author.login));
      const asked = askedOn(detail.asked);
      for (const login of asked.people) people.add(lower(login));
      for (const team of asked.teams) teams.set(team.login, team.name);
    }
    value = { title: found.title, people, teams: [...teams].map(([slug, name]) => ({ slug, name })), pulls };
  }
  memory.tickets.set(key, { at: deps.now(), value });
  return value;
}

/** Forgets who reviews a ticket, after a review or a request for one from here. */
export function forgetReviewers(deps: Deps, key: string): void {
  memoryOf(deps).tickets.delete(key);
}

/** The App's installation on the organization, kept a while. Null when it is not installed or cannot read its members. */
async function installation(deps: Deps): Promise<number | null> {
  const memory = memoryOf(deps);
  if (memory.install && deps.now() - memory.install.at < INSTALL_KEEP_MS) return memory.install.id;
  const org = await teamOrg(deps);
  const access = org ? await deps.ui.team.orgAccess(org) : null;
  const id = access?.members ? access.installationId : null;
  memory.install = { at: deps.now(), id };
  return id;
}

/**
 * The logins of a team's members, lower case, kept TEAM_KEEP_MS. Null when they cannot be read:
 * the App cannot read the organization's teams, or GitHub has no such team. Never throws.
 */
export async function teamMembersOf(deps: Deps, slug: string): Promise<Set<string> | null> {
  const memory = memoryOf(deps);
  const held = memory.teams.get(slug);
  if (held && deps.now() - held.at < TEAM_KEEP_MS) return held.logins;
  const read = deps.ui.team.teamMembers;
  let logins: Set<string> | null = null;
  try {
    const id = read ? await installation(deps) : null;
    const found = id === null || !read ? null : await read(id, await teamOrg(deps), slug);
    logins = found === null ? null : new Set(found.map(lower));
  } catch (error) {
    deps.recent.note("team", `the ${slug} team's members could not be read: ${safeReason(error)}`);
    logins = held?.logins ?? null;
  }
  memory.teams.set(slug, { at: deps.now(), logins });
  return logins;
}

/** The login GitHub has for an account now: from the organization's members, else the session's. */
export async function loginNow(deps: Deps, who: { id: number; login: string }): Promise<string> {
  const kept = await keptMembers(deps).catch(() => null);
  return kept?.members.find((one) => one.id === who.id)?.login ?? who.login;
}

/** How a person is asked to review one pull request: by name, as a member of a team, or not at all. */
export async function askedOf(deps: Deps, asked: readonly PullAsked[] | undefined, login: string): Promise<{ team: string | null } | null> {
  const me = lower(login);
  const { people, teams } = askedOn(asked);
  if (people.some((one) => lower(one) === me)) return { team: null };
  for (const team of teams) if ((await teamMembersOf(deps, team.login))?.has(me)) return { team: team.name };
  return null;
}

/**
 * Whether the caller reviews this ticket: GitHub lists them on one of its pull requests, as asked
 * (by name, or in an asked team) or having reviewed it. False when that cannot be told now: the
 * door then refuses, as it would anyone else.
 */
export async function isReviewer(deps: Deps, key: string, who: { id: number; login: string }): Promise<boolean> {
  try {
    const found = await reviewersOf(deps, key);
    if (!found) return false;
    const me = lower(await loginNow(deps, who));
    if (found.people.has(me)) return true;
    for (const team of found.teams) if ((await teamMembersOf(deps, team.slug))?.has(me)) return true;
    return false;
  } catch (error) {
    deps.recent.note("team", `who reviews ${key} could not be read: ${safeReason(error instanceof UpstreamError ? error.cause : error)}`);
    return false;
  }
}

/**
 * The ticket's person, by the one rule (whose.ts): the person linked to its assignee; with no
 * assignee, who sent it, else who created it. Null when it is nobody's, or its assignee is linked
 * to nobody here. Throws an UpstreamError when Linear, or who sent it, cannot be read: "nobody's"
 * would let its own person review it.
 */
export async function ticketOwner(deps: Deps, key: string): Promise<Owner | null> {
  const assignee = await assigneeOfTicket(deps, key);
  if (assignee) {
    const owner = await runOwnerOf(deps, assignee);
    return owner?.person != null && owner.login ? { id: owner.person, login: owner.login, name: null } : null;
  }
  const sender = (await sendersOf(deps, [key])).get(key) ?? null;
  return sender ? { id: null, login: sender, name: null } : null;
}

/** Whether the caller is the ticket's person. */
export const isTicketOwner = (owner: Owner | null, who: { id: number; login: string }): boolean => isOwner(owner, who);
