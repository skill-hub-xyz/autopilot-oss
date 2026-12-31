import type { FeatureConflicts, FeatureDetail, FeatureExplanations, FeatureRow, ThreadEntry } from "@autopilot/core";
import { json, type HttpResponse } from "../../http";
import type { PullDetailFacts } from "../development/facts";
import type { WebCall } from "../route";

/**
 * The ticket's page as a reviewer reads it, and the reviews in its thread (docs/how-it-works.md,
 * "Reviewers"). A reviewer reads the whole page, as the ticket's person does; what the page
 * offers to steer (merge, answer, request changes, try again, start over, take off) is its person's, so for a
 * reviewer it offers none of it, and the server refuses them each of those routes anyway.
 */

/**
 * The ticket's page for the caller: unchanged, or for a reviewer the same with nothing to steer.
 * An explanation already asked for is read as it stands; asking afresh (Explain again) is its
 * person's.
 */
export function asViewer(call: Pick<WebCall, "reviewer">, response: HttpResponse): HttpResponse {
  if (!call.reviewer || response.statusCode !== 200) return response;
  const detail = JSON.parse(response.body) as FeatureDetail;
  const read: FeatureDetail = {
    ...detail,
    viewer: "reviewer",
    can: { merge: [], mergeWait: detail.can.mergeWait, answer: false, requestChanges: false, retry: false, drop: false, startOver: false },
    // Update branch is steering too: the ticket's person's.
    repos: detail.repos.map(({ update: _update, ...row }) => row),
    ...(detail.explanations ? { explanations: { ...detail.explanations, canExplain: false } } : {}),
  };
  return json(200, read);
}

/** A ticket's explanations for the caller: a reviewer reads them, with none to ask afresh. */
export function explanationsAsViewer(call: Pick<WebCall, "reviewer">, response: HttpResponse): HttpResponse {
  if (!call.reviewer || response.statusCode !== 200) return response;
  return json(200, { ...(JSON.parse(response.body) as FeatureExplanations), canExplain: false });
}

/** Why a reviewer starts no fix of a pull request's conflicts: the card says it in the place of the button. */
export const REVIEWER_FIXES_NONE = "The ticket's person fixes them: you review it.";

/** A ticket's merge conflicts for the caller: a reviewer reads them, with no fix to start. */
export function conflictsAsViewer(call: Pick<WebCall, "reviewer">, response: HttpResponse): HttpResponse {
  if (!call.reviewer || response.statusCode !== 200) return response;
  const read = JSON.parse(response.body) as FeatureConflicts;
  return json(200, { ...read, pulls: read.pulls.map((pull) => ({ ...pull, blocked: pull.blocked ?? REVIEWER_FIXES_NONE })) });
}

/** A Features row of a ticket the person reviews: marked, and leading to its review where it led to its person's merge or answer. */
export function asReviewed(row: FeatureRow): FeatureRow {
  const steers = row.next.kind === "merge" || row.next.kind === "answer";
  return { ...row, reviewing: true, ...(steers ? { next: { kind: "open", label: "Review" } } : {}) };
}

const cut = (text: string, max: number) => {
  const clean = text.replace(/\r\n?/g, "\n").trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
};

const time = (iso: string) => Date.parse(iso) || 0;

/**
 * Each review of the ticket's pull requests as a thread entry, made in Autopilot or on GitHub
 * alike: GitHub has them all, each in its reviewer's name. People's reviews only; a bot's is not
 * a person's review.
 */
export function reviewEntries(details: ReadonlyMap<string, PullDetailFacts | null>): ThreadEntry[] {
  const entries: ThreadEntry[] = [];
  for (const detail of details.values()) {
    if (!detail) continue;
    const repo = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\//.exec(detail.url)?.[1] ?? null;
    if (repo === null) continue;
    for (const review of detail.history ?? []) {
      if (!review.author || review.author.bot) continue;
      entries.push({
        id: `review:${repo}#${detail.number}:${review.author.login}:${review.at}`.toLowerCase(),
        kind: "review",
        who: { kind: "person", name: review.author.login, avatarUrl: null },
        text: cut(review.body, 2_000),
        items: [],
        at: review.at,
        review: { state: review.state, repo, number: detail.number, commit: review.sha ? review.sha.slice(0, 12) : null, url: review.url },
      });
    }
  }
  return entries;
}

/** The thread with the reviews in it, oldest first, as the thread is. */
export function withReviewEntries(thread: ThreadEntry[], details: ReadonlyMap<string, PullDetailFacts | null>): ThreadEntry[] {
  const reviews = reviewEntries(details);
  if (reviews.length === 0) return thread;
  return [...thread, ...reviews].sort((a, b) => time(a.at) - time(b.at));
}
