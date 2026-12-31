import {
  ACT_AS_WORDS,
  REVIEW_WORDS,
  THREAD_POST_MAX,
  isRecord,
  reviewSentence,
  type ActAsWhy,
  type Askable,
  type FeatureReviewing,
  type Owner,
  type PullReviewing,
  type ReviewEvent,
  type ReviewLine,
  type ReviewRefused,
  type ReviewResult,
  type ReviewWord,
  type TicketViewer,
} from "@autopilot/core";
import { GitHubUserError, type UserReviewEvent } from "@autopilot/connectors/github-user";
import type { PullInfo, PullReview } from "@autopilot/connectors/github-pulls";
import { safeReason } from "../../errors";
import { UpstreamError } from "../../home";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { forgetPull, readerOf, targetOf } from "../development/facts";
import { postToTicket } from "../development/features";
import type { WebCall, WebRoute } from "../route";
import { actAsPerson, whyNot } from "../team/github-token";
import { keptMembers } from "../team/members";
import { forgetReviewers, isTicketOwner, loginNow, reviewersOf, ticketOwner, type ReviewedPull } from "../team/reviewers";
import { canWrite } from "./permission";
import { accountOf, alertTo, landedAlert } from "./watch";

/**
 * Reviewing from inside Autopilot (docs/how-it-works.md, "Reviewers"): the Reviews card's read,
 * a review, and a request for one. Each review and each request goes to GitHub in the name of
 * whoever pressed it, with the permission they gave at sign-in (team/github-token.ts), never the
 * App's: where Autopilot cannot act as them, it says why and does nothing.
 *
 * - GET  /api/features/:key/reviewing: who the caller is to the ticket, and each open pull
 *   request's reviews, with what the caller may do there. Open to a reviewer.
 * - POST /api/features/:key/review: Approve, Request changes or Comment, on the commit the page
 *   showed. Open to a reviewer, and to anyone else who may see the ticket, but never to its person
 *   or to whoever opened the pull request. A request for changes also goes to the agent, as the
 *   ticket's person's does, when GitHub lets the reviewer write to the repository: its next run
 *   starts with the reviewer's words and name. From anyone else the review lands, nothing starts,
 *   and the ticket's person decides on it.
 * - POST /api/features/:key/ask-review: ask members of the organization to review one pull
 *   request. Steering: the ticket's person or an admin, not a reviewer.
 */

const SHA = /^[0-9a-f]{40}$/;
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const POST_KEY = /^[A-Za-z0-9_-]{8,64}$/;
/** The most people asked at once. */
export const ASK_AT_ONCE = 10;

const EVENTS: Record<ReviewEvent, UserReviewEvent> = { approve: "APPROVE", changes: "REQUEST_CHANGES", comment: "COMMENT" };
const WORDS: readonly ReviewWord[] = ["approved", "changes", "commented", "dismissed"];

/**
 * A refusal a person can act on, in plain words. Never a 403: the web app reads a 403 as "no
 * longer let in", which this is not.
 */
const refused = (status: 400 | 404 | 409, said: string, why?: ActAsWhy): HttpResponse => {
  const body: ReviewRefused = { error: said, refused: true, ...(why ? { why } : {}) };
  return json(status, body);
};

const pullKeyOf = (repo: string, number: number) => `${repo}#${number}`.toLowerCase();

/** Each person's newest review, newest first, as the page shows it. A bot's, and one still pending, are left out. */
export function reviewLines(reviews: readonly PullReview[], headSha: string): ReviewLine[] {
  return reviews
    .flatMap((review): ReviewLine[] => {
      if (!review.author || review.author.bot || !WORDS.includes(review.state as ReviewWord)) return [];
      return [{
        login: review.author.login,
        state: review.state as ReviewWord,
        commit: review.sha ? review.sha.slice(0, 12) : null,
        current: review.sha === headSha,
        at: review.at ?? null,
      }];
    })
    .sort((a, b) => (Date.parse(b.at ?? "") || 0) - (Date.parse(a.at ?? "") || 0));
}

/** Who the caller is to the ticket. */
function viewerOf(call: Pick<WebCall, "reviewer" | "who">, owner: Owner | null, login: string): TicketViewer {
  if (isTicketOwner(owner, { id: call.who.id, login })) return "owner";
  if (call.reviewer) return "reviewer";
  return call.who.role === "admin" ? "admin" : "other";
}

const authorOf = (pull: Pick<PullInfo, "author">): string | null => (pull.author && !pull.author.bot ? pull.author.login : null);

/** Whether Autopilot can act as the caller on one of these repositories now. */
async function actAsWord(deps: Deps, who: { id: number; login: string }, pulls: readonly ReviewedPull[]): Promise<FeatureReviewing["actAs"]> {
  const first = pulls[0];
  const target = first ? targetOf(first.key.split("#")[0]!) : undefined;
  if (!target) return "ok";
  const act = await actAsPerson(deps, who, target);
  return act.ok ? "ok" : act.why;
}

/** GET /api/features/:key/reviewing */
async function reviewing(call: WebCall): Promise<HttpResponse> {
  const { deps } = call;
  const key = (call.params.key ?? "").toUpperCase();
  const found = await reviewersOf(deps, key);
  if (!found) return json(404, { error: "no such ticket" });
  const [owner, login] = await Promise.all([ticketOwner(deps, key), loginNow(deps, call.who)]);
  const viewer = viewerOf(call, owner, login);
  const me = login.toLowerCase();
  const canAsk = viewer !== "reviewer";
  const open = found.pulls.filter((pull) => pull.detail.state === "open");
  const pulls: PullReviewing[] = await Promise.all(open.map(async ({ key: pullKey, detail }) => {
    const repo = pullKey.split("#")[0]!;
    const target = targetOf(repo);
    const author = authorOf(detail);
    const reviews = reviewLines(detail.reviews, detail.headSha);
    const mine = author !== null && author.toLowerCase() === me;
    const canReview = viewer !== "owner" && !mine && !detail.draft;
    return {
      repo: target ? `${target.owner}/${target.name}` : repo,
      number: detail.number,
      url: detail.url,
      headSha: detail.headSha,
      author: author ?? detail.author?.login ?? null,
      asked: (detail.asked ?? []).map((one) => one.name),
      reviews,
      canReview,
      cannot: viewer === "owner" ? null : mine ? REVIEW_WORDS.author : null,
      yours: reviews.find((line) => line.login.toLowerCase() === me) ?? null,
      // What the Request changes form says will happen: kept a few minutes, read again at the press.
      changesStart: canReview && target !== undefined && (await canWrite(deps, { id: call.who.id, login }, target, detail.number)) === true,
      canAsk,
    };
  }));
  let askable: Askable[] = [];
  if (canAsk && pulls.length > 0) {
    const members = (await keptMembers(deps).catch(() => null))?.members ?? [];
    askable = members
      .filter((one) => one.login.toLowerCase() !== me)
      .map((one) => ({ login: one.login, avatarUrl: one.avatarUrl }))
      .sort((a, b) => a.login.localeCompare(b.login));
  }
  const body: FeatureReviewing = {
    key,
    viewer,
    owner: owner?.login ?? null,
    pulls,
    actAs: pulls.length === 0 ? "ok" : await actAsWord(deps, { id: call.who.id, login }, open),
    askable,
    generatedAt: new Date(deps.now()).toISOString(),
  };
  return json(200, body);
}

/** One of the ticket's pull requests, named by the body, read afresh. Or the refusal. */
async function pullOfTicket(
  deps: Deps,
  key: string,
  body: unknown,
): Promise<{ target: NonNullable<ReturnType<typeof targetOf>>; pull: PullInfo } | { refusal: HttpResponse }> {
  const repo = isRecord(body) && typeof body.repo === "string" ? body.repo : "";
  const number = isRecord(body) ? body.number : undefined;
  const target = targetOf(repo);
  if (!target || typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) {
    return { refusal: json(400, { error: "name a pull request of the ticket" }) };
  }
  const found = await reviewersOf(deps, key);
  if (!found) return { refusal: json(404, { error: "no such ticket" }) };
  const wanted = pullKeyOf(`${target.owner}/${target.name}`, number);
  if (!found.pulls.some((pull) => pull.key === wanted)) return { refusal: refused(404, REVIEW_WORDS.notOne) };
  let pull: PullInfo | null;
  try {
    // As GitHub has it this moment: a review names the commit the page showed.
    pull = await readerOf(deps, target.owner, target.name).pull(number);
  } catch (error) {
    throw new UpstreamError("GitHub", error);
  }
  if (!pull) return { refusal: refused(404, REVIEW_WORDS.notOne) };
  if (pull.state !== "open") return { refusal: refused(409, REVIEW_WORDS.closed) };
  return { target, pull };
}

/** What a screen says of GitHub refusing a call made as the person, or null for a failure of GitHub itself. */
function githubRefusal(error: unknown, fallback: string): HttpResponse | null {
  const why = whyNot(error);
  if (why === "sign_in_again") return refused(409, ACT_AS_WORDS.sign_in_again, why);
  if (!(error instanceof GitHubUserError)) return null;
  if (error.status === 422) return refused(409, error.said ?? fallback);
  if (why === "no_access") return refused(409, fallback);
  return null;
}

/** POST /api/features/:key/review */
async function review(call: WebCall): Promise<HttpResponse> {
  const { deps, body } = call;
  const key = (call.params.key ?? "").toUpperCase();
  const where = `POST /api/features/${key}/review`;
  const event = isRecord(body) && typeof body.event === "string" && body.event in EVENTS ? (body.event as ReviewEvent) : null;
  const sha = isRecord(body) && typeof body.sha === "string" ? body.sha : "";
  const text = isRecord(body) && typeof body.text === "string" ? body.text.replace(/\r\n?/g, "\n").trim() : "";
  const postKey = isRecord(body) && typeof body.key === "string" ? body.key : "";
  if (event === null || !SHA.test(sha)) return json(400, { error: "name the review and the commit" });
  if ((event !== "approve" && text === "") || text.length > THREAD_POST_MAX) return refused(400, REVIEW_WORDS.needsText);
  if (event === "changes" && !POST_KEY.test(postKey)) return json(400, { error: "send the post's key" });

  const [owner, login] = await Promise.all([ticketOwner(deps, key), loginNow(deps, call.who)]);
  // The ticket's person does not review it, whoever opened the pull request: they ask for changes as before.
  if (isTicketOwner(owner, { id: call.who.id, login })) return refused(409, REVIEW_WORDS.owner);
  const read = await pullOfTicket(deps, key, body);
  if ("refusal" in read) return read.refusal;
  const { target, pull } = read;
  if (authorOf(pull)?.toLowerCase() === login.toLowerCase()) return refused(409, REVIEW_WORDS.author);
  if (pull.headSha !== sha) return refused(409, REVIEW_WORDS.moved);

  const act = await actAsPerson(deps, { id: call.who.id, login }, target);
  if (!act.ok) return refused(409, ACT_AS_WORDS[act.why], act.why);
  try {
    await act.github.review({ pull: pull.number, commit: sha, event: EVENTS[event], ...(text === "" ? {} : { body: text }) });
  } catch (error) {
    const said = githubRefusal(error, REVIEW_WORDS.noAccess);
    deps.recent.note(where, `${login}'s review of ${target.name}#${pull.number} was not taken: ${safeReason(error)}`);
    if (said) return said;
    throw new UpstreamError("GitHub", error);
  } finally {
    forgetPull(deps, target.owner, target.name, pull.number);
    forgetReviewers(deps, key);
  }
  deps.recent.note(where, `${reviewSentence(login, event === "approve" ? "approved" : event === "changes" ? "changes" : "commented")}: ${target.name}#${pull.number}`);
  const result: ReviewResult = { reviewed: true };
  if (event !== "changes") return json(200, result);

  // Changes go to the agent too, as the ticket's person's do (the ticket's next run, on its own
  // person's Claude token, with the reviewer's words and name), but only from someone GitHub lets
  // write to the repository: read now, as the reviewer, never from the page (permission.ts).
  const writes = await canWrite(deps, { id: call.who.id, login }, target, pull.number, { fresh: true });
  if (writes !== true) {
    deps.recent.note(where, `${login}'s changes on ${target.name}#${pull.number} did not start the agent: ${writes === false ? "GitHub does not let them write there" : "GitHub did not say whether they can write there"}`);
    result.started = false;
    result.agent = writes === false ? REVIEW_WORDS.writersOnly : REVIEW_WORDS.writeUnknown;
  } else {
    const posted = await postToTicket("changes", key, { text, key: postKey }, login, deps).catch((error: unknown) => {
      deps.recent.note(where, `${login}'s changes did not reach the agent: ${safeReason(error instanceof UpstreamError ? error.cause : error)}`);
      return json(502, { error: "upstream" });
    });
    result.started = posted.statusCode === 200;
    if (!result.started) {
      const said = (() => {
        try {
          const error = (JSON.parse(posted.body) as { error?: unknown }).error;
          return typeof error === "string" && error !== "upstream" ? error : null;
        } catch {
          return null;
        }
      })();
      result.agent = said ? `The agent did not start: ${said}.` : "The agent did not start: Linear or AWS could not be reached.";
    }
  }
  // The ticket's person is told at once, either way, and once: the tick's look gives the same
  // alert, and its id is claimed. That the agent is making the changes only when it started.
  const to = owner === null ? null : (owner.id ?? (await accountOf(deps, owner.login)));
  const told = result.started ? "The agent is making the changes now. Open the ticket to stop it." : "The agent did not start on them. Open the ticket to decide.";
  if (to !== null) await alertTo(deps, landedAlert(pullKeyOf(`${target.owner}/${target.name}`, pull.number), key, told, login, "changes", sha), [to]);
  return json(200, result);
}

/** POST /api/features/:key/ask-review */
async function askReview(call: WebCall): Promise<HttpResponse> {
  const { deps, body } = call;
  const key = (call.params.key ?? "").toUpperCase();
  const where = `POST /api/features/${key}/ask-review`;
  const raw = isRecord(body) && Array.isArray(body.people) ? body.people : null;
  if (raw === null || raw.length === 0 || raw.length > ASK_AT_ONCE || !raw.every((one) => typeof one === "string" && NAME.test(one))) {
    return json(400, { error: `name 1 to ${ASK_AT_ONCE} people` });
  }
  const people = [...new Set((raw as string[]).map((one) => one.toLowerCase()))];
  const login = await loginNow(deps, call.who);
  if (people.includes(login.toLowerCase())) return refused(409, "You cannot ask yourself to review it.");
  const read = await pullOfTicket(deps, key, body);
  if ("refusal" in read) return read.refusal;
  const { target, pull } = read;
  const author = authorOf(pull);
  if (author !== null && people.includes(author.toLowerCase())) return refused(409, `${author} opened it: someone else reviews it.`);
  // Only the organization's members, as the tick last read them.
  const kept = await keptMembers(deps).catch(() => null);
  const members = new Map((kept?.members ?? []).map((one) => [one.login.toLowerCase(), one.login]));
  const strangers = people.filter((one) => !members.has(one));
  if (strangers.length > 0) return refused(409, `Not a member of the organization: ${strangers.join(", ")}.`);
  const named = people.map((one) => members.get(one)!);

  const act = await actAsPerson(deps, { id: call.who.id, login }, target);
  if (!act.ok) return refused(409, ACT_AS_WORDS[act.why], act.why);
  try {
    await act.github.askForReview({ pull: pull.number, people: named });
  } catch (error) {
    const said = githubRefusal(error, "GitHub does not let you ask for reviews in this repository.");
    deps.recent.note(where, `${login} could not ask for reviews of ${target.name}#${pull.number}: ${safeReason(error)}`);
    if (said) return said;
    throw new UpstreamError("GitHub", error);
  } finally {
    forgetPull(deps, target.owner, target.name, pull.number);
    forgetReviewers(deps, key);
  }
  deps.recent.note(where, `${login} asked ${named.join(", ")} to review ${target.name}#${pull.number}`);
  return json(200, { asked: named });
}

/** The review routes. Bodies are small: a review's words, 4,000 characters, each escaped. */
export const REVIEW_ACTION_ROUTES: readonly WebRoute[] = [
  { method: "GET", path: "/api/features/:key/reviewing", ticket: "key", reviewers: true, handle: reviewing },
  { method: "POST", path: "/api/features/:key/review", ticket: "key", reviewers: true, maxBytes: 32_000, handle: review },
  { method: "POST", path: "/api/features/:key/ask-review", ticket: "key", handle: askReview },
];
