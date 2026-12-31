import {
  repositories,
  TRIGGER_LABEL,
  isRecord,
  mapTitleToRepo,
  type CommitRow,
  type CommitsPage,
  type OpenPullRow,
  type PullsPage,
  type RepoKey,
  type Role,
  type TeamTicketRow,
  type TicketsPage,
  MERGE_AS_WORDS,
} from "@autopilot/core";
import { safeReason } from "../../errors";
import { ticketOf } from "../../github-mirror";
import { keepMerge } from "../../insights-days";
import { UpstreamError, readOpen } from "../../home";
import { json, type HttpResponse } from "../../http";
import type { Deps, OpenTickets } from "../../ports";
import { runsWorkflowsOnChanges } from "../../repo-checks";
import { sinceChange } from "../../stamp";
import { notBuilt } from "../route";
import { REVIEW_ROUTES } from "../review/routes";
import {
  byAutopilot,
  checkSetOf,
  commitsOf,
  forgetPull,
  freshPull,
  mergeBlock,
  openPullsOf,
  pullsIn,
  readerOf,
  reportedBlock,
  reviewOf,
  targetOf,
  type Kept,
} from "./facts";
import { PERMISSION_UNREAD, refusedWords, singleMergeGate, type SingleGate } from "./features";
import { mergeHand, type MergeHand } from "./as-person";
import { ownOf } from "./own-pulls";
import { githubNeeds } from "./gates";
import type { MergeMethod } from "@autopilot/connectors/github-pulls";
import { keepIssueAssignees, refuseOthers, sees, sendersForList, viewWord, type View } from "../team/mine";
import { pullsFor } from "../team/shown";

/** Development's Pull requests, Tickets and Commits tabs, and the merge of one pull request. */

const time = (iso: string | null | undefined) => Date.parse(iso ?? "") || 0;
const iso = (ms: number) => new Date(ms).toISOString();

/** The repositories shown from an answer GitHub gave before, as it could not give a new one. */
const staleOf = (read: readonly { target: { key: RepoKey }; list: Kept<unknown> | null }[]) =>
  read.flatMap(({ target, list }) => (list?.stale ? [{ repo: target.key, at: iso(list.at) }] : []));

/** Whether Codex can be asked from here yet: its endpoint is built. */
export const canReview = () =>
  REVIEW_ROUTES.some((route) => route.method === "POST" && route.path === "/api/pulls/review" && route.handle !== notBuilt);

/** GET /api/development/pulls: every open pull request of the repositories in Settings. */
export async function pullsPage(login: string, deps: Deps, view: View): Promise<HttpResponse> {
  const lists = await Promise.all(
    repositories().map(async (target) => {
      try {
        return { target, list: await openPullsOf(deps, target) };
      } catch (error) {
        deps.recent.note("GET /api/development/pulls", `GitHub could not list ${target.name}: ${safeReason(error)}`);
        return { target, list: null, error };
      }
    }),
  );
  const read = lists.filter((entry) => entry.list !== null);
  if (read.length === 0) throw new UpstreamError("GitHub", lists[0]?.error);
  // Autopilot's own, by their records (own-pulls.ts): never by the branch's name.
  const app = await ownOf(deps, read.flatMap(({ list }) => pullsIn(list!)));
  const me = login.toLowerCase();
  // What GitHub's merge rules say of each row that the page would offer to merge: in Merge's place.
  const github = new Map<string, { blocks: string | null; method: MergeMethod }>();
  const offered = read.flatMap(({ target, list }) =>
    pullsIn(list!)
      .filter((pull) => byAutopilot(pull, app) && !pull.draft && pull.checksStale !== true && (pull.checks === "passed" || pull.checks === "none"))
      .map((pull) => ({ target, pull })),
  );
  await Promise.all(
    offered.map(async ({ target, pull }) => {
      // A reader that cannot tell GitHub's rules is asked nothing more.
      if (!readerOf(deps, target.owner, target.name).gates) return;
      try {
        // Kept from the list's own read of the same commit.
        const checks = await checkSetOf(deps, target, pull.headSha);
        const needs = await githubNeeds(deps, target, { ...pull, checkList: checks.value.list }, false, "GET /api/development/pulls");
        if (needs) github.set(`${target.owner}/${target.name}#${pull.number}`.toLowerCase(), needs);
      } catch {
        // Not known: the row offers Merge as before, and the merge reads GitHub's rules again.
      }
    }),
  );
  const rows = read.flatMap(({ target, list }) =>
    pullsIn(list!).map((pull) => {
      const agent = byAutopilot(pull, app);
      const review = reviewOf(pull, app);
      const row: OpenPullRow = {
        repo: target.key,
        fullName: `${target.owner}/${target.name}`,
        number: pull.number,
        title: pull.title,
        url: pull.url,
        draft: pull.draft,
        author: {
          kind: agent ? "agent" : "person",
          login: pull.author?.login ?? null,
          you: !agent && pull.author?.bot === false && pull.author.login.toLowerCase() === me,
        },
        ticketKey: ticketOf({ branch: pull.branch, title: pull.title }, deps.env.teamKey),
        checks: pull.checks,
        checksStale: pull.checksStale === true,
        review: review.review,
        reviewBy: review.by,
        openedAt: pull.createdAt,
        headSha: pull.headSha,
      };
      const rules = github.get(`${target.owner}/${target.name}#${pull.number}`.toLowerCase());
      if (rules?.blocks) row.githubBlocks = rules.blocks;
      if (rules && rules.method !== "merge") row.method = rules.method;
      return { row, updatedAt: pull.updatedAt };
    }),
  );
  const page: PullsPage = {
    pulls: rows.sort((a, b) => time(b.updatedAt) - time(a.updatedAt)).map((entry) => entry.row),
    unread: lists.filter((entry) => entry.list === null).map((entry) => entry.target.key),
    stale: staleOf(read),
    more: read.some((entry) => entry.list!.value.more),
    canReview: canReview(),
    generatedAt: iso(Math.min(...read.map((entry) => entry.list!.at))),
  };
  // Cut to whose tickets the call asks for: a pull request of no ticket stays (web/team/shown.ts).
  return json(200, await pullsFor(deps, page, view));
}

/** How long the team's open tickets are reused here: Home reads them too. */
const TICKETS_TTL_MS = 30_000;

const carriesLabel = (labels: readonly string[]) =>
  labels.some((name) => name.trim().toLowerCase() === TRIGGER_LABEL);

/** GET /api/development/tickets: the team's open tickets, the most recently changed first. */
export async function ticketsPage(deps: Deps, view: View): Promise<HttpResponse> {
  let open: OpenTickets | undefined = deps.webMemory.open;
  if (!open || !sinceChange(deps, open.at ?? 0) || deps.now() - (open.at ?? 0) >= TICKETS_TTL_MS) {
    try {
      open = await readOpen(deps, await deps.linear());
    } catch (error) {
      throw new UpstreamError("Linear", error);
    }
  }
  if (!open) throw new UpstreamError("Linear", new Error("Linear could not list the open tickets"));
  keepIssueAssignees(deps, open.issues.map((issue) => ({ identifier: issue.identifier, assignee: issue.assignedTo })), open.at);
  // Whose tickets the call asks for (whose.ts): Linear gave each one's assignee with the list; an
  // unassigned one is its sender's, as Insights' rows say. When that cannot be read, a member's
  // list leaves the unassigned ones out (sendersForList).
  const unassigned = open.issues.filter((issue) => !issue.assignedTo).map((issue) => issue.identifier);
  const senders = await sendersForList(deps, view, unassigned);
  const held = (issue: (typeof open.issues)[number]) =>
    issue.assignedTo || senders !== null ? sees(view, issue.assignedTo, senders?.get(issue.identifier) ?? null) : false;
  const tickets: TeamTicketRow[] = open.issues
    .filter((issue) => /^https:\/\/linear\.app\//.test(issue.url))
    // And the ones the person reviews, marked so (reviews/lists.ts).
    .filter((issue) => held(issue) || view.reviews?.has(issue.identifier))
    .map((issue) => {
      const mapped = mapTitleToRepo(issue.title);
      const reviewing = view.reviews?.has(issue.identifier) === true;
      return {
        key: issue.identifier,
        title: mapped?.rest || issue.title,
        url: issue.url,
        state: issue.stateName,
        repo: mapped?.target.key ?? null,
        labelled: carriesLabel(issue.labels),
        updatedAt: issue.updatedAt,
        ...(reviewing ? { reviewing: true as const } : {}),
      };
    })
    .sort((a, b) => time(b.updatedAt) - time(a.updatedAt));
  const page: TicketsPage = {
    tickets,
    more: open.more,
    generatedAt: new Date(open.at ?? deps.now()).toISOString(),
    view: viewWord(view),
  };
  return json(200, page);
}

/** How many of each repository's newest commits are read. */
export const COMMITS_PER_REPO = 20;

/** GET /api/development/commits: the newest commits of each repository's default branch. */
export async function commitsPage(deps: Deps): Promise<HttpResponse> {
  const lists = await Promise.all(
    repositories().map(async (target) => {
      try {
        return { target, list: await commitsOf(deps, target, COMMITS_PER_REPO) };
      } catch (error) {
        deps.recent.note("GET /api/development/commits", `GitHub could not list ${target.name}: ${safeReason(error)}`);
        return { target, list: null, error };
      }
    }),
  );
  const read = lists.filter((entry) => entry.list !== null);
  if (read.length === 0) throw new UpstreamError("GitHub", lists[0]?.error);
  const commits: CommitRow[] = read
    .flatMap(({ target, list }) =>
      list!.value.map((commit) => ({
        repo: target.key as RepoKey,
        sha: commit.sha,
        title: commit.title,
        author: commit.author,
        url: commit.url,
        at: commit.at,
        ticketKey: ticketOf({ branch: "", title: commit.title }, deps.env.teamKey),
      })),
    )
    .sort((a, b) => time(b.at) - time(a.at));
  const page: CommitsPage = {
    commits,
    unread: lists.filter((entry) => entry.list === null).map((entry) => entry.target.key),
    stale: staleOf(read),
    generatedAt: iso(Math.min(...read.map((entry) => entry.list!.at))),
  };
  return json(200, page);
}

const SHA = /^[0-9a-f]{40}$/;

/**
 * POST /api/pulls/merge: one of Autopilot's open pull requests, at the commit the person saw.
 * It is looked at as GitHub has it this moment and merged only as mergeBlock and reportedBlock
 * allow. Its ticket then has to pass the merge gate, and every part before it in the plan be
 * merged already (see singleMergeGate). Only then is a token made for the merge, and Linear read
 * once more just before the merge call: a cancel or a new run meanwhile stops it.
 */
export async function mergePull(body: unknown, who: { id: number; login: string; role: Role }, deps: Deps): Promise<HttpResponse> {
  const login = who.login;
  const target = isRecord(body) && typeof body.repo === "string" ? targetOf(body.repo) : undefined;
  const number = isRecord(body) ? body.number : undefined;
  const sha = isRecord(body) ? body.sha : undefined;
  const noChecks = isRecord(body) ? body.noChecks : undefined;
  if (
    !target ||
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number <= 0 ||
    typeof sha !== "string" ||
    !SHA.test(sha) ||
    (noChecks !== undefined && typeof noChecks !== "boolean")
  ) {
    return json(400, { error: "name a pull request and its head commit" });
  }
  const workflows = await runsWorkflowsOnChanges(deps, target.key);
  let block: string | null;
  let gate: SingleGate | null = null;
  let ticket: string | null = null;
  let method: MergeMethod = "merge";
  let hand: MergeHand | null = null;
  try {
    const pull = await freshPull(deps, target.owner, target.name, number, workflows !== false);
    // Another person's ticket's pull request: a member is told whose it is (web/team/mine.ts).
    const refused = pull ? await refuseOthers({ who, deps }, ticketOf({ branch: pull.branch, title: pull.title }, deps.env.teamKey)) : null;
    if (refused) return refused;
    // GitHub's rules, read afresh, before Autopilot's own.
    const github = pull?.state === "open" ? await githubNeeds(deps, target, pull, true, "POST /api/pulls/merge") : undefined;
    if (github) method = github.method;
    block = github?.blocks ?? mergeBlock(pull, await ownOf(deps, pull ? [pull] : [], true), workflows, { sha, noChecks: noChecks === true });
    if (!block && pull) block = reportedBlock(pull, workflows, deps.now());
    if (!block && pull) {
      ticket = ticketOf({ branch: pull.branch, title: pull.title }, deps.env.teamKey);
      gate = await singleMergeGate(deps, pull, target, number);
      block = gate.block;
    }
    if (!block && !gate) block = "GitHub has no such pull request.";
  } catch (error) {
    if (error instanceof UpstreamError) throw error;
    throw new UpstreamError("GitHub", error);
  }
  // In the name of who pressed, never the App's for them (as-person.ts).
  if (!block) {
    try {
      const how = await mergeHand(deps, { id: who.id, login }, target);
      if ("why" in how) block = MERGE_AS_WORDS[how.why];
      else hand = how;
    } catch (error) {
      deps.recent.note("POST /api/pulls/merge", `whether ${login} may merge ${target.name}#${number} could not be read: ${safeReason(error)}`);
      block = PERMISSION_UNREAD;
    }
  }
  if (block || !hand) {
    deps.recent.note("POST /api/pulls/merge", `${login} could not merge ${target.name}#${number}: ${block}`);
    return json(200, { merged: false, reason: block });
  }
  let outcome;
  try {
    // Only now is a token made that can merge, where the App's own merges.
    const merge = await hand.ready();
    // Linear last, just before the merge call: nothing is read after it.
    const late = await gate!.again();
    if (late) {
      deps.recent.note("POST /api/pulls/merge", `${login} could not merge ${target.name}#${number}: ${late}`);
      return json(200, { merged: false, reason: late });
    }
    // At the commit the page showed: one pushed since is refused. As GitHub allows it: a merge
    // commit, as before, unless the repository allows none.
    outcome = await merge(number, sha, method);
  } catch (error) {
    throw new UpstreamError("GitHub", error);
  } finally {
    forgetPull(deps, target.owner, target.name, number);
  }
  deps.webMemory.home = undefined;
  if (!outcome.merged) {
    deps.recent.note("POST /api/pulls/merge", `${login} could not merge ${target.name}#${number}: ${outcome.why}`);
    return json(200, { merged: false, reason: outcome.why === "as_you" ? outcome.message : refusedWords(outcome.why, outcome.message) });
  }
  deps.recent.note("POST /api/pulls/merge", `${login} merged ${target.name}#${number}`);
  // Who pressed Merge is kept for Insights (insights-days.ts), with the commit the merge made.
  await keepMerge(deps, { owner: target.owner, name: target.name, number, ticket, by: login, how: "autopilot", sha: outcome.sha });
  return json(200, { merged: true, sha: outcome.sha });
}
