import { repositories, type HomeScreen, type ReviewAsk } from "@autopilot/core";
import type { OpenPull } from "@autopilot/connectors/github-pulls";
import { ticketOf } from "../../github-mirror";
import type { Deps } from "../../ports";
import { openPullsOf, pullsIn } from "../development/facts";
import type { View } from "../team/mine";
import { askedOf, loginNow, reviewedBy } from "../team/reviewers";
import { holder } from "../team/shown";

/**
 * What a person reviews, from the open pull requests' lists that Home reads anyway (kept half a
 * minute): Development's lists hold those tickets as reviews, and Home's "Needs your review" the
 * ones that wait on them.
 */

/** One open pull request of a ticket that names the person as a reviewer. */
interface Reviewed {
  repo: string;
  pull: OpenPull;
  ticket: string;
  /** Asked now: by name (team null), or as a member of the named team. Null: not asked now, reviewed before. */
  asked: { team: string | null } | null;
}

/** The open pull requests of tickets the person is asked to review, or reviewed. A list GitHub did not give is left out. */
async function reviewedPulls(deps: Deps, login: string): Promise<Reviewed[]> {
  const me = login.toLowerCase();
  const found: Reviewed[] = [];
  for (const target of repositories()) {
    const list = await openPullsOf(deps, target).catch(() => null);
    if (!list) continue;
    for (const pull of pullsIn(list)) {
      const ticket = ticketOf({ branch: pull.branch, title: pull.title }, deps.env.teamKey);
      if (ticket === null) continue;
      if (pull.author && !pull.author.bot && pull.author.login.toLowerCase() === me) continue;
      const asked = await askedOf(deps, pull.asked, login);
      const reviewed = reviewedBy(pull.reviews).some((one) => one.toLowerCase() === me);
      if (asked || reviewed) found.push({ repo: `${target.owner}/${target.name}`, pull, ticket, asked });
    }
  }
  return found;
}

/**
 * The view with the tickets the shown person reviews and that are not theirs, for Development's
 * lists. Everyone's view holds every ticket already.
 */
export async function withReviews(deps: Deps, view: View): Promise<View> {
  if (view.everyone || !view.login) return view;
  const keys = [...new Set((await reviewedPulls(deps, view.login)).map((one) => one.ticket))];
  if (keys.length === 0) return view;
  const own = await holder(deps, view, keys);
  const reviews = new Set(keys.filter((key) => !own(key)));
  return reviews.size === 0 ? view : { ...view, reviews };
}

/**
 * Home's "Needs your review" for one person: each open pull request of a ticket that asks them to
 * review it (by name, or as a member of an asked team) and that they have not reviewed at the
 * commit it is at now, the longest waiting first. Never throws: none when it cannot be told.
 */
export async function reviewAsksFor(deps: Deps, who: { id: number; login: string }, titles: ReadonlyMap<string, string> = new Map()): Promise<ReviewAsk[]> {
  try {
    const login = await loginNow(deps, who);
    const me = login.toLowerCase();
    const asks: ReviewAsk[] = [];
    for (const one of await reviewedPulls(deps, login)) {
      if (one.asked === null || one.pull.draft) continue;
      const mine = one.pull.reviews.filter((review) => review.author?.login.toLowerCase() === me && review.state !== "pending");
      if (mine.some((review) => review.sha === one.pull.headSha)) continue;
      asks.push({
        id: `review:${one.repo}#${one.pull.number}`.toLowerCase(),
        ticketKey: one.ticket,
        ticketTitle: titles.get(one.ticket) ?? one.pull.title,
        repo: one.repo,
        number: one.pull.number,
        url: one.pull.url,
        from: one.pull.author && !one.pull.author.bot ? one.pull.author.login : null,
        team: one.asked.team,
        again: mine.length > 0,
        since: one.pull.updatedAt,
      });
    }
    return asks.sort((a, b) => (Date.parse(a.since) || 0) - (Date.parse(b.since) || 0));
  } catch {
    return [];
  }
}

/** Home with the person's "Needs your review": it counts in "Needs you" and the top bar. */
export async function withReviewAsks<T extends HomeScreen>(deps: Deps, home: T, who: { id: number; login: string }): Promise<T> {
  const titles = new Map(home.tickets.map((ticket) => [ticket.key, ticket.title]));
  const reviews = await reviewAsksFor(deps, who, titles);
  return reviews.length === 0 ? home : { ...home, reviews };
}
