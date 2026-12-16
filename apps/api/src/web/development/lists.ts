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
  appLoginOf,
  byAutopilot,
  commitsOf,
  forgetPull,
  freshPull,
  mergeBlock,
  mergeToken,
  openPullsOf,
  pullsIn,
  reportedBlock,
  reviewOf,
  targetOf,
  type Kept,
} from "./facts";
import { refusedWords, singleMergeGate, type SingleGate } from "./features";
import { keepIssueAssignees, refuseOthers, sees, sendersOf, viewWord, type View } from "../team/mine";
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
  const [app, lists] = await Promise.all([
    appLoginOf(deps),
    Promise.all(
      repositories().map(async (target) => {
        try {
          return { target, list: await openPullsOf(deps, target) };
        } catch (error) {
          deps.recent.note("GET /api/development/pulls", `GitHub could not list ${target.name}: ${safeReason(error)}`);
          return { target, list: null, error };
        }
      }),
    ),
  ]);
  const read = lists.filter((entry) => entry.list !== null);
  if (read.length === 0) throw new UpstreamError("GitHub", lists[0]?.error);
  const me = login.toLowerCase();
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
  // unassigned one is its sender's, as Insights' rows say.
  const unassigned = view.everyone || view.login === undefined ? [] : open.issues.filter((issue) => !issue.assignedTo).map((issue) => issue.identifier);
  const senders = unassigned.length === 0 ? new Map<string, string>() : await sendersOf(deps, unassigned);
  const tickets: TeamTicketRow[] = open.issues
    .filter((issue) => /^https:\/\/linear\.app\//.test(issue.url))
    .filter((issue) => sees(view, issue.assignedTo, senders.get(issue.identifier) ?? null))
    .map((issue) => {
      const mapped = mapTitleToRepo(issue.title);
      return {
        key: issue.identifier,
        title: mapped?.rest || issue.title,
        url: issue.url,
        state: issue.stateName,
        repo: mapped?.target.key ?? null,
        labelled: carriesLabel(issue.labels),
        updatedAt: issue.updatedAt,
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
  const [app, workflows] = await Promise.all([appLoginOf(deps), runsWorkflowsOnChanges(deps, target.key)]);
  let block: string | null;
  let gate: SingleGate | null = null;
  let ticket: string | null = null;
  try {
    const pull = await freshPull(deps, target.owner, target.name, number, workflows !== false);
    // Another person's ticket's pull request: a member is told whose it is (web/team/mine.ts).
    const refused = pull ? await refuseOthers({ who, deps }, ticketOf({ branch: pull.branch, title: pull.title }, deps.env.teamKey)) : null;
    if (refused) return refused;
    block = mergeBlock(pull, app, workflows, { sha, noChecks: noChecks === true });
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
  if (block) {
    deps.recent.note("POST /api/pulls/merge", `${login} could not merge ${target.name}#${number}: ${block}`);
    return json(200, { merged: false, reason: block });
  }
  let outcome;
  try {
    // Only now is a token made that can merge.
    const token = await mergeToken(deps, target.owner, target.name);
    // Linear last, just before the merge call: nothing is read after it.
    const late = await gate!.again();
    if (late) {
      deps.recent.note("POST /api/pulls/merge", `${login} could not merge ${target.name}#${number}: ${late}`);
      return json(200, { merged: false, reason: late });
    }
    // At the commit the page showed: one pushed since is refused.
    outcome = await deps.ui.development.githubToMerge(target.owner, target.name, token).merge(number, sha);
  } catch (error) {
    throw new UpstreamError("GitHub", error);
  } finally {
    forgetPull(deps, target.owner, target.name, number);
  }
  deps.webMemory.home = undefined;
  if (!outcome.merged) {
    deps.recent.note("POST /api/pulls/merge", `${login} could not merge ${target.name}#${number}: ${outcome.why}`);
    return json(200, { merged: false, reason: refusedWords(outcome.why, outcome.message) });
  }
  deps.recent.note("POST /api/pulls/merge", `${login} merged ${target.name}#${number}`);
  // GitHub will name the App's bot: who pressed Merge is kept for Insights (insights-days.ts).
  await keepMerge(deps, { owner: target.owner, name: target.name, number, ticket, by: login, how: "autopilot" });
  return json(200, { merged: true, sha: outcome.sha });
}
