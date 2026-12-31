import { startAnyway } from "../../held";
import { publicBaseUrl } from "../../http";
import type { WebCall, WebRoute } from "../route";
import { json, type HttpResponse } from "../../http";
import { safeReason } from "../../errors";
import { takeTicket, viewOf } from "../team/mine";
import { featureConflicts, fixConflicts } from "./conflicts";
import { explainPull, featureExplanations } from "./explanations";
import { dropTicket, featureDetail, featureFiles, featuresPage, mergeFeature, postToTicket } from "./features";
import { commitsPage, mergePull, pullsPage, ticketsPage } from "./lists";
import { updateBranch } from "./update-branch";
import { asViewer, conflictsAsViewer, explanationsAsViewer } from "../reviews/detail";
import { withReviews } from "../reviews/lists";
import { REVIEW_ACTION_ROUTES } from "../reviews/routes";

/** What an answer, a request for changes or trying again may weigh: 4,000 characters, each escaped in JSON. */
const POST_BYTES = 32_000;

/** Development and Feature detail: the endpoints. */
export const DEVELOPMENT_ROUTES: readonly WebRoute[] = [
  // Each list holds the tickets the person reviews too, marked so (reviews/lists.ts).
  { method: "GET", path: "/api/development/features", handle: async (call) => featuresPage(call.deps, await withReviews(call.deps, await viewOf(call))) },
  { method: "GET", path: "/api/development/pulls", handle: async (call) => pullsPage(call.who.login, call.deps, await withReviews(call.deps, await viewOf(call))) },
  { method: "GET", path: "/api/development/tickets", handle: async (call) => ticketsPage(call.deps, await withReviews(call.deps, await viewOf(call))) },
  { method: "GET", path: "/api/development/commits", handle: ({ deps }) => commitsPage(deps) },
  {
    method: "GET",
    path: "/api/features/:key", ticket: "key", reviewers: true,
    // The ticket's page: its read starts the explanation of a pull request that has none. Merge
    // and Update branch go out in the reader's name: the page says whether Autopilot can act as
    // them. A reviewer reads it whole, with nothing to steer (reviews/detail.ts), so whether
    // Autopilot could act as them is not asked.
    handle: async (call) =>
      asViewer(
        call,
        await featureDetail(call.params.key ?? "", call.deps, publicBaseUrl(call.request, call.deps.publicBaseUrl), call.reviewer ? undefined : call.who),
      ),
  },
  { method: "GET", path: "/api/features/:key/files", ticket: "key", reviewers: true, handle: ({ params, deps }) => featureFiles(params.key ?? "", deps) },
  {
    method: "GET",
    path: "/api/features/:key/explanations", ticket: "key", reviewers: true,
    handle: async (call) => explanationsAsViewer(call, await featureExplanations(call.params.key ?? "", call.deps)),
  },
  { method: "POST", path: "/api/features/:key/explanations", ticket: "key", handle: (call) => explainPull(call) },
  {
    method: "GET",
    path: "/api/features/:key/conflicts", ticket: "key", reviewers: true,
    handle: async (call) => conflictsAsViewer(call, await featureConflicts(call.params.key ?? "", call.deps)),
  },
  { method: "POST", path: "/api/features/:key/conflicts", ticket: "key", handle: (call) => fixConflicts(call) },
  {
    method: "POST",
    path: "/api/features/:key/merge", ticket: "key",
    // A person's press: a pull request that conflicts has its conflicts fixed first, then is merged.
    // It is merged in the name of whoever pressed (as-person.ts).
    handle: ({ request, params, body, who, deps }) =>
      mergeFeature(params.key ?? "", body, who.login, deps, {
        fix: { baseUrl: publicBaseUrl(request, deps.publicBaseUrl) },
        presser: { id: who.id, login: who.login },
      }),
  },
  {
    method: "POST",
    path: "/api/features/:key/update-branch", ticket: "key",
    handle: ({ params, body, who, deps }) => updateBranch(params.key ?? "", body, who, deps),
  },
  {
    method: "POST",
    path: "/api/features/:key/answer", ticket: "key",
    maxBytes: POST_BYTES,
    handle: ({ params, body, who, deps }) => postToTicket("answer", params.key ?? "", body, who.login, deps),
  },
  {
    method: "POST",
    path: "/api/features/:key/request-changes", ticket: "key",
    maxBytes: POST_BYTES,
    handle: ({ params, body, who, deps }) => postToTicket("changes", params.key ?? "", body, who.login, deps),
  },
  {
    method: "POST",
    path: "/api/features/:key/retry", ticket: "key",
    maxBytes: POST_BYTES,
    handle: async (call) => (await taking(call)) ?? postToTicket("retry", call.params.key ?? "", call.body, call.who.login, call.deps),
  },
  {
    method: "POST",
    // Whoever may try the ticket again may start it over: the same check, the same steps.
    path: "/api/features/:key/start-over", ticket: "key",
    maxBytes: POST_BYTES,
    handle: async (call) => (await taking(call)) ?? postToTicket("start_over", call.params.key ?? "", call.body, call.who.login, call.deps),
  },
  {
    method: "POST",
    path: "/api/features/:key/drop", ticket: "key",
    handle: ({ params, who, deps }) => dropTicket(params.key ?? "", who.login, deps),
  },
  {
    method: "POST",
    path: "/api/features/:key/start-anyway", ticket: "key",
    // A held ticket, started though what blocks it has not merged (held.ts).
    handle: async (call) =>
      (await taking(call)) ?? startAnyway(call.params.key ?? "", call.who.login, publicBaseUrl(call.request, call.deps.publicBaseUrl), call.deps),
  },
  { method: "POST", path: "/api/pulls/merge", handle: ({ body, who, deps }) => mergePull(body, who, deps) },
  ...REVIEW_ACTION_ROUTES,
];

/**
 * Starting a ticket's run (Try again, Start anyway) takes it: an unassigned ticket is assigned to
 * whoever starts it, in Linear, first (web/team/mine.ts). Null: go on. Linear's failure stops it.
 */
async function taking(call: WebCall): Promise<HttpResponse | null> {
  const { deps } = call;
  const key = call.params.key ?? "";
  try {
    const issue = await (await deps.linear()).getIssue(key);
    if (issue && issue.teamKey === deps.env.teamKey) await takeTicket(deps, call.who, issue);
    return null;
  } catch (error) {
    deps.recent.note(`POST /api/features/${key}`, `the ticket could not be assigned in Linear: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "Linear" });
  }
}
