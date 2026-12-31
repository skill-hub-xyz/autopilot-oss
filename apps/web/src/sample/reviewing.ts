/**
 * Made-up reviews of the tickets' pull requests, and the Reviews card's answers (Reviewing.tsx).
 * Every person here is invented.
 *
 * - ENG-902 (sample-approver's) has backend #31 open: sample-dev is asked to review it by name,
 *   and qa-tester approved an earlier commit. `?sample=member` signs in as sample-dev, who opens
 *   it as a reviewer: the page as its person reads it, Approve, Request changes and Comment.
 * - ENG-901 (sample-approver's) has web #12 open: the web team is asked, sample-dev among them,
 *   and backend-dev asked for changes on the commit it is at. sample-dev can only read the web
 *   repository: their Request changes lands as a review, and the agent does not start.
 * - sample-approver, the default sign-in, is the person of both: no review buttons, and Ask for
 *   review. `?sample=github-off` has Autopilot hold none of their permission: Sign in again.
 *
 * Reviews given and people asked here are kept while the page is open, as the code host would keep them.
 */
import { ACT_AS_WORDS, REVIEW_WORDS } from "@autopilot/core/screens";
import type { Askable, FeatureReviewing, PullReviewing, ReviewAsk, ReviewEvent, ReviewLine, ReviewWord } from "../api/types";
import { sampleSha } from "./development";
import { ago, pullUrl as samplePullUrl } from "./home";
import type { SampleAnswer, SampleRoute } from "./registry";
import { sampleActsAs, sampleRole, sampleSignedInAs } from "./team";

const HOUR = 60 * 60_000;

interface SampleReview {
  login: string;
  state: ReviewWord;
  sha: string;
  at: string;
}

interface SamplePull {
  ticket: string;
  title: string;
  /** The ticket's person, by login. */
  owner: string;
  repo: string;
  number: number;
  /** People asked by name. */
  asked: string[];
  /** A team asked, with its members. */
  team: { name: string; members: string[] } | null;
  /** Who may only read the repository: their Request changes starts nothing. */
  readers: string[];
  reviews: SampleReview[];
  since: string;
}

/** As the other samples' pull requests: the repository's short name, on example.com. */
const pullUrl = (repo: string, number: number) => samplePullUrl(repo.split("/").pop() ?? repo, number);

/** The reviews as they stand, built at first use: `ago` reads the sample's clock. */
let pulls: SamplePull[] | null = null;

function pullsNow(): SamplePull[] {
  pulls ??= [
    {
      ticket: "ENG-902",
      title: "Paginate the audit log",
      owner: "sample-approver",
      repo: "example-org/backend",
      number: 31,
      asked: ["sample-dev"],
      team: null,
      readers: [],
      reviews: [{ login: "qa-tester", state: "approved", sha: sampleSha(30), at: ago(6 * HOUR) }],
      since: ago(5 * HOUR),
    },
    {
      ticket: "ENG-901",
      title: "Show the plan name on the billing page",
      owner: "sample-approver",
      repo: "example-org/web",
      number: 12,
      asked: [],
      team: { name: "web", members: ["sample-dev", "web-dev"] },
      readers: ["sample-dev"],
      reviews: [{ login: "backend-dev", state: "changes", sha: sampleSha(12), at: ago(2 * HOUR) }],
      since: ago(3 * HOUR),
    },
  ];
  return pulls;
}

/** The organization's members, as Ask for review offers them. */
const MEMBERS: readonly string[] = ["backend-dev", "mobile-dev", "qa-tester", "sample-approver", "sample-dev", "sample-lead", "web-dev"];

const asked = (pull: SamplePull, login: string) => pull.asked.includes(login) || (pull.team?.members.includes(login) ?? false);
const reviewed = (pull: SamplePull, login: string) => pull.reviews.some((review) => review.login === login);

/** The tickets the signed-in person reviews and that are not theirs. */
export function sampleReviewed(scenario: string | null): ReadonlySet<string> {
  const me = sampleSignedInAs(scenario);
  return new Set(pullsNow().filter((pull) => pull.owner !== me && (asked(pull, me) || reviewed(pull, me))).map((pull) => pull.ticket));
}

/** Home's "Needs your review" for the signed-in person: asked, and no review on the commit there now. */
export function sampleReviewAsks(scenario: string | null): ReviewAsk[] {
  const me = sampleSignedInAs(scenario);
  return pullsNow()
    .filter((pull) => pull.owner !== me && asked(pull, me) && !pull.reviews.some((review) => review.login === me && review.sha === sampleSha(pull.number)))
    .map((pull) => ({
      id: `review:${pull.repo}#${pull.number}`,
      ticketKey: pull.ticket,
      ticketTitle: pull.title,
      repo: pull.repo,
      number: pull.number,
      url: pullUrl(pull.repo, pull.number),
      from: null,
      team: pull.asked.includes(me) ? null : (pull.team?.name ?? null),
      again: reviewed(pull, me),
      since: pull.since,
    }))
    .sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
}

function lines(pull: SamplePull): ReviewLine[] {
  const head = sampleSha(pull.number);
  return [...pull.reviews]
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .map((review) => ({ login: review.login, state: review.state, commit: review.sha.slice(0, 12), current: review.sha === head, at: review.at }));
}

function reviewing(key: string, scenario: string | null): FeatureReviewing {
  const me = sampleSignedInAs(scenario);
  const shown = pullsNow().filter((pull) => pull.ticket === key);
  const owner = shown[0]?.owner ?? null;
  const viewer = owner === me ? "owner" : sampleReviewed(scenario).has(key) && sampleRole(scenario) !== "admin" ? "reviewer" : sampleRole(scenario) === "admin" ? "admin" : "other";
  const canAsk = viewer !== "reviewer";
  const askable: Askable[] = canAsk ? MEMBERS.filter((login) => login !== me).map((login) => ({ login, avatarUrl: null })) : [];
  return {
    key,
    viewer,
    owner,
    pulls: shown.map((pull): PullReviewing => {
      const reviews = lines(pull);
      return {
        repo: pull.repo,
        number: pull.number,
        url: pullUrl(pull.repo, pull.number),
        headSha: sampleSha(pull.number),
        // Opened by Autopilot's app, which is nobody's review.
        author: null,
        asked: [...pull.asked, ...(pull.team ? [pull.team.name] : [])],
        reviews,
        canReview: viewer !== "owner",
        cannot: null,
        yours: reviews.find((line) => line.login === me) ?? null,
        changesStart: viewer !== "owner" && !pull.readers.includes(me),
        canAsk,
      };
    }),
    actAs: sampleActsAs(scenario),
    askable,
    generatedAt: new Date().toISOString(),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const refusal = (status: number, words: string): SampleAnswer => ({ status, body: { error: words, refused: true } });
const STATE: Record<ReviewEvent, ReviewWord> = { approve: "approved", changes: "changes", comment: "commented" };

export const REVIEWING_SAMPLES: readonly SampleRoute[] = [
  {
    method: "GET",
    path: "/api/features/:key/reviewing",
    answer: ({ params, scenario }) => ({ status: 200, body: reviewing((params.key ?? "").toUpperCase(), scenario) }),
  },
  {
    method: "POST",
    path: "/api/features/:key/review",
    answer({ params, body, scenario }) {
      const key = (params.key ?? "").toUpperCase();
      const me = sampleSignedInAs(scenario);
      if (!isRecord(body) || typeof body.event !== "string" || !(body.event in STATE) || typeof body.sha !== "string") {
        return { status: 400, body: { error: "name the review and the commit" } };
      }
      const pull = pullsNow().find((one) => one.ticket === key && `${one.repo}` === body.repo && one.number === body.number);
      if (!pull) return refusal(404, "It is not one of this ticket's pull requests.");
      if (pull.owner === me) return refusal(409, "This is your ticket: someone else reviews it.");
      if (body.sha !== sampleSha(pull.number)) return refusal(409, "It changed since this page read it.");
      const actAs = sampleActsAs(scenario);
      if (actAs !== "ok") return refusal(409, ACT_AS_WORDS[actAs]);
      const event = body.event as ReviewEvent;
      pull.reviews = [...pull.reviews.filter((review) => review.login !== me), { login: me, state: STATE[event], sha: body.sha, at: new Date().toISOString() }];
      if (event !== "changes") return { status: 200, body: { reviewed: true } };
      return { status: 200, body: pull.readers.includes(me) ? { reviewed: true, started: false, agent: REVIEW_WORDS.writersOnly } : { reviewed: true, started: true } };
    },
  },
  {
    method: "POST",
    path: "/api/features/:key/ask-review",
    answer({ params, body, scenario }) {
      const key = (params.key ?? "").toUpperCase();
      const me = sampleSignedInAs(scenario);
      const people = isRecord(body) && Array.isArray(body.people) ? body.people.filter((one): one is string => typeof one === "string") : [];
      if (people.length === 0) return { status: 400, body: { error: "name 1 to 10 people" } };
      if (people.includes(me)) return refusal(409, "You cannot ask yourself to review it.");
      const pull = pullsNow().find((one) => one.ticket === key && isRecord(body) && one.repo === body.repo && one.number === body.number);
      if (!pull) return refusal(404, "It is not one of this ticket's pull requests.");
      const actAs = sampleActsAs(scenario);
      if (actAs !== "ok") return refusal(409, ACT_AS_WORDS[actAs]);
      // The code host's own refusal, in its words, for the case that shows it.
      if (scenario === "review-limit") return refusal(409, "Review cannot be requested from more than one reviewer on this plan.");
      pull.asked = [...new Set([...pull.asked, ...people])];
      return { status: 200, body: { asked: people } };
    },
  },
];

/** A ticket's page, its explanations, its conflicts or its runs as a reviewer reads them: nothing to steer. */
export function sampleAsReviewer(path: string, answer: SampleAnswer, scenario: string | null): SampleAnswer {
  const key = /^\/api\/(?:features|tickets)\/([A-Za-z][A-Za-z0-9]*-\d+)(\/explanations|\/conflicts|\/runs)?$/.exec(path);
  if (!key || answer.status !== 200 || !isRecord(answer.body) || sampleRole(scenario) === "admin") return answer;
  if (!sampleReviewed(scenario).has(key[1]!.toUpperCase())) return answer;
  const body = answer.body;
  if (key[2] === "/runs") return path.startsWith("/api/tickets/") ? { status: 200, body: { ...body, viewer: "reviewer" } } : answer;
  if (path.startsWith("/api/tickets/")) return answer;
  if (key[2] === "/explanations") return { status: 200, body: { ...body, canExplain: false } };
  if (key[2] === "/conflicts") {
    const pulls = Array.isArray(body.pulls) ? body.pulls.map((pull: unknown) => (isRecord(pull) ? { ...pull, blocked: pull.blocked ?? "The ticket's person fixes them: you review it." } : pull)) : body.pulls;
    return { status: 200, body: { ...body, pulls } };
  }
  const can = isRecord(body.can) ? body.can : {};
  const explanations = isRecord(body.explanations) ? { explanations: { ...body.explanations, canExplain: false } } : {};
  return {
    status: 200,
    body: { ...body, ...explanations, viewer: "reviewer", can: { merge: [], mergeWait: can.mergeWait ?? null, answer: false, requestChanges: false, retry: false, drop: false } },
  };
}
