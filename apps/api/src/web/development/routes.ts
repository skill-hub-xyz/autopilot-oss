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

/** What an answer, a request for changes or trying again may weigh: 4,000 characters, each escaped in JSON. */
const POST_BYTES = 32_000;

/** Development and Feature detail: the endpoints. */
export const DEVELOPMENT_ROUTES: readonly WebRoute[] = [
  { method: "GET", path: "/api/development/features", handle: async (call) => featuresPage(call.deps, await viewOf(call)) },
  { method: "GET", path: "/api/development/pulls", handle: async (call) => pullsPage(call.who.login, call.deps, await viewOf(call)) },
  { method: "GET", path: "/api/development/tickets", handle: async (call) => ticketsPage(call.deps, await viewOf(call)) },
  { method: "GET", path: "/api/development/commits", handle: ({ deps }) => commitsPage(deps) },
  {
    method: "GET",
    path: "/api/features/:key", ticket: "key",
    // The ticket's page: its read starts the explanation of a pull request that has none.
    handle: ({ request, params, deps }) => featureDetail(params.key ?? "", deps, publicBaseUrl(request, deps.publicBaseUrl)),
  },
  { method: "GET", path: "/api/features/:key/files", ticket: "key", handle: ({ params, deps }) => featureFiles(params.key ?? "", deps) },
  {
    method: "GET",
    path: "/api/features/:key/explanations", ticket: "key",
    handle: ({ params, deps }) => featureExplanations(params.key ?? "", deps),
  },
  { method: "POST", path: "/api/features/:key/explanations", ticket: "key", handle: (call) => explainPull(call) },
  {
    method: "GET",
    path: "/api/features/:key/conflicts", ticket: "key",
    handle: ({ params, deps }) => featureConflicts(params.key ?? "", deps),
  },
  { method: "POST", path: "/api/features/:key/conflicts", ticket: "key", handle: (call) => fixConflicts(call) },
  {
    method: "POST",
    path: "/api/features/:key/merge", ticket: "key",
    // A person's press: a pull request that conflicts has its conflicts fixed first, then is merged.
    handle: ({ request, params, body, who, deps }) =>
      mergeFeature(params.key ?? "", body, who.login, deps, {
        fix: { baseUrl: publicBaseUrl(request, deps.publicBaseUrl) },
      }),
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
