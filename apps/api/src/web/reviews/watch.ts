import { isRecord, repositories, reviewSentence, type PushAlert, type ReviewWord } from "@autopilot/core";
import { safeReason } from "../../errors";
import { ticketOf } from "../../github-mirror";
import type { Deps } from "../../ports";
import { alertOnce, anyBrowser, claimAlert, contactHere, LOOK_GAP_MS, sendClaimed } from "../alerts/moments";
import { clip } from "../alerts/push";
import { openPullsOf, pullsIn } from "../development/facts";
import { keptMembers } from "../team/members";
import { peopleNow } from "../team/mine";
import { askedOn, teamMembersOf, ticketOwner } from "../team/reviewers";

/**
 * The alerts of reviews (docs/alerts.md, "Reviews"), found by the tick from GitHub, so that a
 * review asked or given on GitHub alerts as one made in Autopilot does:
 *
 * - to a person when they are asked to review a ticket's pull request, by name or as a member of
 *   an asked team: "Review asked: ENG-1";
 * - to the ticket's person when a review lands ("qa-tester approved ENG-1", "backend-dev asked
 *   for changes on ENG-1", "backend-dev commented on ENG-1");
 * - to the ticket's person when an approval no longer counts: GitHub dismissed it after a new
 *   commit.
 *
 * Each goes once (moments.ts: claimed in config/alerted.json) and only to its person's browsers.
 * What the open pull requests' lists said at the last look is kept in REVIEW_WATCH_KEY; the first
 * look, and one after LOOK_GAP_MS without one, alerts nothing and only takes note: nothing for
 * what already stood. The lists are the ones Home reads anyway, kept half a minute.
 */

export const REVIEW_WATCH_KEY = "config/review-watch.json";
/** The most review alerts one tick sends: the rest come at the next. */
export const REVIEW_ALERTS_PER_TICK = 10;
/** The most members of one asked team who are alerted. */
const TEAM_ALERTS = 30;

/** What one open pull request said at a look. */
interface PullSeen {
  ticket: string;
  title: string;
  head: string;
  /** People asked by login, lower case; teams as "team:<slug>". */
  asked: string[];
  /** Each person's newest review, lower-case login to "<state>@<sha>". */
  reviews: Record<string, string>;
}

interface Watched {
  v: 1;
  looked: string;
  pulls: Record<string, PullSeen>;
}

function readWatched(value: unknown): Watched | null {
  if (!isRecord(value) || value.v !== 1 || typeof value.looked !== "string" || !isRecord(value.pulls)) return null;
  const pulls: Record<string, PullSeen> = {};
  for (const [key, raw] of Object.entries(value.pulls)) {
    if (!isRecord(raw) || typeof raw.ticket !== "string" || typeof raw.head !== "string" || !Array.isArray(raw.asked) || !isRecord(raw.reviews)) continue;
    const reviews: Record<string, string> = {};
    for (const [login, word] of Object.entries(raw.reviews)) if (typeof word === "string") reviews[login] = word;
    pulls[key] = {
      ticket: raw.ticket,
      title: typeof raw.title === "string" ? raw.title : "",
      head: raw.head,
      asked: raw.asked.filter((one): one is string => typeof one === "string"),
      reviews,
    };
  }
  return { v: 1, looked: value.looked, pulls };
}

const WORDS: readonly ReviewWord[] = ["approved", "changes", "commented", "dismissed"];
const featurePath = (key: string) => `/features/${encodeURIComponent(key)}`;

/** The alert for a review asked of a person. */
export function askedAlert(pull: string, seen: Pick<PullSeen, "ticket" | "title" | "head">, login: string, repo: string, number: number): Omit<PushAlert, "v"> {
  return {
    id: `review-asked:${pull}:${login.toLowerCase()}:${seen.head}`,
    title: clip(`Review asked: ${seen.ticket}`, 120),
    body: clip(`${seen.title ? `${seen.title} · ` : ""}${repo} #${number}`, 300),
    path: featurePath(seen.ticket),
  };
}

/** The alert for a review that landed, to the ticket's person. */
export function landedAlert(pull: string, ticket: string, title: string, login: string, state: ReviewWord, sha: string): Omit<PushAlert, "v"> {
  const said = reviewSentence(login, state);
  return {
    id: `review:${pull}:${login.toLowerCase()}:${state}:${sha}`,
    title: clip(state === "approved" ? `${said} ${ticket}` : `${said} on ${ticket}`, 120),
    body: clip(title || "Open the ticket to see the review.", 300),
    path: featurePath(ticket),
  };
}

/** The alert for an approval that no longer counts after a new commit, to the ticket's person. */
export function staleAlert(pull: string, ticket: string, login: string, sha: string): Omit<PushAlert, "v"> {
  return {
    id: `review-stale:${pull}:${login.toLowerCase()}:${sha}`,
    title: clip(`${login}'s approval no longer counts on ${ticket}`, 120),
    body: "A new commit came after it, and GitHub dismissed it. Ask for review again on the ticket's page.",
    path: featurePath(ticket),
  };
}

/** An account's number for a login, from the organization's members, else the people who signed in. Null: not known. */
export async function accountOf(deps: Deps, login: string): Promise<number | null> {
  const me = login.toLowerCase();
  const kept = await keptMembers(deps).catch(() => null);
  const member = kept?.members.find((one) => one.login.toLowerCase() === me);
  if (member) return member.id;
  const people = await peopleNow(deps);
  const found = Object.entries(people.people).find(([, one]) => one.login.toLowerCase() === me);
  return found ? Number(found[0]) : null;
}

/** Sends one alert to the given accounts, once, now. Never throws. */
export async function alertTo(deps: Deps, alert: Omit<PushAlert, "v">, to: readonly number[]): Promise<boolean> {
  return to.length > 0 && (await alertOnce(deps, alert, contactHere(deps), to));
}

/** Every open pull request of a ticket, as the lists say now; and the repositories whose list could not be read. */
async function lookNow(deps: Deps): Promise<{ pulls: Record<string, PullSeen & { repo: string; number: number }>; unread: Set<string> }> {
  const pulls: Record<string, PullSeen & { repo: string; number: number }> = {};
  const unread = new Set<string>();
  for (const target of repositories()) {
    const repo = `${target.owner}/${target.name}`;
    const list = await openPullsOf(deps, target).catch(() => null);
    if (list === null || list.stale) {
      unread.add(repo.toLowerCase());
      continue;
    }
    for (const pull of pullsIn(list)) {
      const ticket = ticketOf({ branch: pull.branch, title: pull.title }, deps.env.teamKey);
      if (ticket === null) continue;
      const asked = askedOn(pull.asked);
      const reviews: Record<string, string> = {};
      for (const review of pull.reviews) {
        if (!review.author || review.author.bot || !WORDS.includes(review.state as ReviewWord) || !review.sha) continue;
        reviews[review.author.login.toLowerCase()] = `${review.state}@${review.sha}`;
      }
      pulls[`${repo}#${pull.number}`.toLowerCase()] = {
        ticket,
        title: pull.title,
        head: pull.headSha,
        asked: [...asked.people.map((one) => one.toLowerCase()), ...asked.teams.map((team) => `team:${team.login}`)],
        reviews,
        repo,
        number: pull.number,
      };
    }
  }
  return { pulls, unread };
}

/**
 * The tick's look for reviews asked and given (each minute, while any browser takes alerts and the
 * copy has read the team). Gives what it sent, for the tick's outcome: empty when nothing. Never throws.
 */
export async function watchReviews(deps: Deps): Promise<string> {
  const objects = deps.ui.alerts.objects;
  const contact = contactHere(deps);
  if (!objects || contact === null || deps.env.web.state !== "on") return "";
  try {
    if (!(await anyBrowser(objects))) return "";
    const read = await objects.getJsonTagged(REVIEW_WATCH_KEY);
    const before = readWatched(read?.value ?? null);
    const { pulls, unread } = await lookNow(deps);
    const since = before ? Date.parse(before.looked) : Number.NaN;
    const fresh = before === null || Number.isNaN(since) || deps.now() - since >= LOOK_GAP_MS;

    const alerts: { alert: Omit<PushAlert, "v">; to: number[] }[] = [];
    if (!fresh) {
      const owners = new Map<string, number | null>();
      const ownerOf = async (ticket: string): Promise<number | null> => {
        if (!owners.has(ticket)) {
          const owner = await ticketOwner(deps, ticket).catch(() => null);
          owners.set(ticket, owner === null ? null : (owner.id ?? (await accountOf(deps, owner.login))));
        }
        return owners.get(ticket) ?? null;
      };
      for (const [key, now] of Object.entries(pulls)) {
        const was = before.pulls[key];
        // Newly asked: people by name, and each member of a newly asked team.
        for (const one of now.asked) {
          if (was?.asked.includes(one)) continue;
          const logins = one.startsWith("team:") ? [...((await teamMembersOf(deps, one.slice(5))) ?? [])].slice(0, TEAM_ALERTS) : [one];
          for (const login of logins) {
            const id = await accountOf(deps, login);
            if (id !== null) alerts.push({ alert: askedAlert(key, now, login, now.repo, now.number), to: [id] });
          }
        }
        // Reviews that landed, and approvals GitHub dismissed: to the ticket's person.
        for (const [login, word] of Object.entries(now.reviews)) {
          const prior = was?.reviews[login];
          if (prior === word) continue;
          const [state, sha] = word.split("@") as [ReviewWord, string];
          const owner = await ownerOf(now.ticket);
          if (owner === null || owner === (await accountOf(deps, login))) continue;
          if (state === "dismissed") {
            if (prior?.startsWith("approved@")) alerts.push({ alert: staleAlert(key, now.ticket, login, prior.slice("approved@".length)), to: [owner] });
            continue;
          }
          alerts.push({ alert: landedAlert(key, now.ticket, now.title, login, state, sha), to: [owner] });
        }
      }
    }

    // What the lists say now is kept; a repository not read keeps what it said before.
    const kept: Record<string, PullSeen> = {};
    for (const [key, seen] of Object.entries(before?.pulls ?? {})) if (unread.has(key.split("#")[0]!)) kept[key] = seen;
    for (const [key, { repo: _repo, number: _number, ...seen }] of Object.entries(pulls)) kept[key] = seen;
    const next: Watched = { v: 1, looked: new Date(deps.now()).toISOString(), pulls: kept };
    const wrote = await objects.putJsonIf(REVIEW_WATCH_KEY, next, read ? { ifMatch: read.etag } : { ifNoneMatch: "*" });
    // Another copy looked meanwhile: its look stands, and alerts what this one would.
    if (wrote === null) return "";
    if (fresh) return "";

    const given: string[] = [];
    for (const { alert, to } of alerts.slice(0, REVIEW_ALERTS_PER_TICK)) {
      if (!(await claimAlert(objects, alert, contact, deps.now(), to))) continue;
      if (await sendClaimed(deps, objects, alert, contact, to)) given.push(alert.id.split(":")[0]!);
    }
    return given.length === 0 ? "" : `alerted ${given.length} review${given.length === 1 ? "" : "s"}`;
  } catch (error) {
    deps.recent.note("push", `the look for reviews failed: ${safeReason(error)}`);
    return "";
  }
}
