import {
  isRecord,
  repositories,
  type CheckTicketsResult,
  type CiStatus,
  type RepoKey,
  type RunnerRow,
  type RunnersData,
  titleFor,
} from "@autopilot/core";
import type { TaskSummary } from "@autopilot/connectors/aws";
import type { WorkflowRun } from "@autopilot/connectors/github-actions";
import { safeReason } from "../../errors";
import { UpstreamError } from "../../home";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { checkRepos } from "../../repo-checks";
import { readUsageWindow } from "../../usage-rollup";
import type { WebCall } from "../route";
import { runLimit } from "../settings/runs-at-once";
import { FlakyBusy, FlakyUnreadable, actionsOf, durationsOf, flakyIds, readRuns, writeFlaky } from "./actions";
import { agentRows, draftRunsOf, scanAgents, workerTrigger } from "./agents";
import { failedRunDetail } from "./failed-run";
import { ticketIdFor } from "./linear-tickets";
import { together } from "./memory";
import {
  checkRerun,
  holdsRerunLease,
  jobFailed,
  leaseTooShort,
  releaseRerunLease,
  rerunLeaseKey,
  takeRerunLease,
  type RerunLease,
} from "./rerun";
import {
  DAY_MS,
  ciStatusOf,
  isPullRequestRun,
  parseRunnerId,
  repoNames,
  runnerIdOf,
  targetOf,
  ticketKeysIn,
  triggerOf,
  workflowTitle,
} from "./words";
import { refuseOthers } from "../team/mine";

/**
 * Runners: GitHub Actions in the repositories Autopilot works on and Autopilot's own workers, the
 * last 30 days, newest first; a failed run opened; and what a person may do about it.
 */

/** The rows Runners lists at most. */
export const RUNNER_ROWS = 60;

const READ = "GET /api/runners";

/** A failed run whose workflow later passed on the same branch was fixed. */
export function statusesOf(runs: readonly WorkflowRun[]): Map<number, CiStatus> {
  const passedAt = new Map<string, number[]>();
  for (const run of runs) {
    if (run.conclusion !== "success") continue;
    const key = `${run.workflowId} ${run.branch ?? ""}`;
    passedAt.set(key, [...(passedAt.get(key) ?? []), Date.parse(run.createdAt)]);
  }
  const statuses = new Map<number, CiStatus>();
  for (const run of runs) {
    let status = ciStatusOf(run.status, run.conclusion);
    if (status === "failed") {
      const created = Date.parse(run.createdAt);
      const later = (passedAt.get(`${run.workflowId} ${run.branch ?? ""}`) ?? []).some((at) => at > created);
      if (later) status = "fixed";
    }
    statuses.set(run.id, status);
  }
  return statuses;
}

/** The title of the ticket Runners makes for a repository with no checks on pull requests. */
export function checkTicketTitle(repo: RepoKey): string {
  return titleFor(targetOf(repo), "Run checks on pull requests");
}

function checkTicketDescription(repo: RepoKey): string {
  const target = targetOf(repo);
  return [
    `${target.owner}/${target.name} has no GitHub Actions workflow that runs on pull requests. A change that breaks the build or the tests is found only after it is merged, and merging deploys it.`,
    "",
    "Add a workflow under `.github/workflows/` that runs on `pull_request` against the main branch and runs the repository's own checks: install, build or type check, and the tests where there are some. Keep it quick, and make it fail when they fail.",
    "",
    "Made from Autopilot's Runners screen. It has no label, so nothing starts on it until a person adds one.",
  ].join("\n");
}

/** The open tickets Runners made, or that have the same title, by repository. */
function checkTicketsKnown(deps: Deps): RunnersData["checkTickets"] {
  const known = new Map(deps.ui.ops.memory.checkTickets);
  for (const issue of deps.webMemory.open?.issues ?? []) {
    for (const target of repositories()) {
      if (!known.has(target.key) && issue.title.trim() === checkTicketTitle(target.key)) {
        known.set(target.key, { key: issue.identifier, url: issue.url });
      }
    }
  }
  return [...known].map(([repo, ticket]) => ({ repo, ...ticket }));
}

/**
 * GET /api/runners. Never fails as a whole: each source says how it stands. With it, the run of
 * each listed worker row that may be a draft, by the row's id, for the cut to the view (team/shown.ts).
 */
export async function runnersData(deps: Deps): Promise<{ data: RunnersData; drafts: ReadonlyMap<string, string> }> {
  const now = deps.now();
  const [repoRuns, agents, used, limit, ecs, readiness, flaky, window] = await Promise.all([
    Promise.all(repositories().map(async (target) => ({ repo: target.key, ...(await readRuns(deps, target.key, READ)) }))),
    scanAgents(deps, READ),
    deps.launcher.countRunning().catch(() => null),
    runLimit(deps, "GET /api/runners"),
    deps.launcher.recentTasks().catch((): TaskSummary[] | null => null),
    checkRepos(deps).catch(() => []),
    flakyIds(deps, READ),
    readUsageWindow(deps),
  ]);

  const actions: { repo: RepoKey; run: WorkflowRun; status: CiStatus }[] = [];
  for (const { repo, value } of repoRuns) {
    if (!value) continue;
    const statuses = statusesOf(value.runs);
    for (const run of value.runs) actions.push({ repo, run, status: statuses.get(run.id) ?? "unknown" });
  }
  // A count of only the runs that were read would pass for the whole. So none is given unless
  // every repository's runs of the 30 days were read, now or before: not when a repository
  // could not be read, nor when GitHub has more runs than were. The region's age says when.
  const cut = repoRuns.some(({ value }) => value?.more === true);
  const everyRepo = !cut && repoRuns.every(({ value }) => value !== null);
  const actionsState = together(repoRuns.map(({ state }) => state));

  const agentList = agentRows(agents.scan, ecs, now, workerTrigger(deps.env.runtime));
  const newest = [
    ...actions.map((item) => ({ at: Date.parse(item.run.startedAt), item })),
    ...agentList.map((row) => ({ at: Date.parse(row.startedAt), row })),
  ]
    .sort((a, b) => b.at - a.at)
    .slice(0, RUNNER_ROWS);

  // How long the listed runs took: their own times, or GitHub's timing for a few.
  const listed = newest.flatMap((entry) => ("item" in entry && entry.item ? [entry.item] : []));
  const durations = new Map<string, number | null>();
  await Promise.all(
    repositories().map(async ({ key }) => {
      const runs = listed.filter((item) => item.repo === key).map((item) => item.run);
      if (runs.length === 0) return;
      for (const [id, seconds] of await durationsOf(deps, key, runs)) durations.set(runnerIdOf(key, id), seconds);
    }),
  );

  const rows: RunnerRow[] = newest.map((entry) => {
    if ("row" in entry && entry.row) return entry.row;
    const { repo, run, status } = (entry as { item: (typeof actions)[number] }).item;
    const id = runnerIdOf(repo, run.id);
    return {
      id,
      kind: "actions",
      title: workflowTitle(run),
      repo,
      trigger: triggerOf(run),
      branch: run.branch,
      status,
      durationSeconds: durations.get(id) ?? null,
      startedAt: run.startedAt,
      url: run.url,
      flaky: flaky.has(id),
      ticketKey: ticketKeysIn([run.branch ?? "", run.title], deps.env.teamKey)[0] ?? null,
    };
  });

  const dayAgo = now - DAY_MS;
  const pullRuns = actions.filter(({ run }) => isPullRequestRun(run));
  const passed = pullRuns.filter(({ status }) => status === "passed").length;
  const failedPulls = pullRuns.filter(({ status }) => status === "failed" || status === "fixed").length;
  const byRepo = new Map<RepoKey, { passed: number; failed: number }>();
  for (const { repo, status } of pullRuns) {
    const passedOne = status === "passed";
    if (!passedOne && status !== "failed" && status !== "fixed") continue;
    const counts = byRepo.get(repo) ?? { passed: 0, failed: 0 };
    if (passedOne) counts.passed++;
    else counts.failed++;
    byRepo.set(repo, counts);
  }
  const total = actions.length + agentList.length;
  // The newest failure of any repository opens beside the list.
  const failed = actions
    .filter(({ status }) => status === "failed")
    .sort((a, b) => Date.parse(b.run.createdAt) - Date.parse(a.run.createdAt));
  const listedIds = new Set(rows.map((row) => row.id));
  const drafts = new Map([...draftRunsOf(agents.scan, ecs)].filter(([id]) => listedIds.has(id)));

  const data: RunnersData = {
    agentsActive: used === null ? null : { used, total: limit },
    ciRunning: everyRepo ? actions.filter(({ status }) => status === "running" || status === "queued").length : null,
    failed24h: everyRepo
      ? actions.filter(({ run, status }) => (status === "failed" || status === "fixed") && Date.parse(run.createdAt) >= dayAgo).length
      : null,
    passRate30d: everyRepo && passed + failedPulls > 0 ? Math.round((passed / (passed + failedPulls)) * 1000) / 10 : null,
    passRateRuns: everyRepo ? passed + failedPulls : 0,
    passRateRepos: everyRepo
      ? [...byRepo]
          .map(([repo, counts]) => ({ repo, ...counts }))
          .sort((a, b) => b.failed - a.failed || (a.repo < b.repo ? -1 : 1))
      : [],
    withoutChecks: readiness
      .filter((item) => item.checks?.find((check) => check.key === "pr_checks")?.ok === false)
      .map((item) => item.repo),
    checkTickets: checkTicketsKnown(deps),
    runs: rows,
    more: total > RUNNER_ROWS || cut,
    failedId: failed[0] ? runnerIdOf(failed[0].repo, failed[0].run.id) : null,
    sources: { actions: cut ? { ...actionsState, partial: true } : actionsState, agents: agents.state },
    names: repoNames(),
    used: window,
    generatedAt: new Date(now).toISOString(),
  };
  return { data, drafts };
}

/** The error a failed call to a service answers with: the web app names the service. */
export const upstream = (connector: "GitHub" | "Linear" | "AWS") => json(502, { error: "upstream", connector });

/** GET /api/runners/runs/:id */
export async function getFailedRun(call: WebCall): Promise<HttpResponse> {
  const what = "GET /api/runners/runs/:id";
  try {
    const detail = await failedRunDetail(call.deps, call.params.id ?? "", what);
    if (detail === "not found") return json(404, { error: "no such run" });
    return json(200, detail);
  } catch (error) {
    call.deps.recent.note(what, `GitHub could not be asked: ${safeReason(error)}`);
    return upstream("GitHub");
  }
}

const isJobId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * POST /api/runners/rerun: re-runs a failed job of a run that is over and is still the newest
 * of its workflow; see rerun.ts. A run that may deploy is re-run only with the commit the person
 * agreed to. One re-run of a workflow at a time: each holds a lease while it checks, and checks
 * again just before the re-run goes out, since a newer run may begin meanwhile. The token that
 * re-runs it is made for this one call, may do nothing else, and is not kept.
 */
export async function rerunJob(call: WebCall): Promise<HttpResponse> {
  const what = "POST /api/runners/rerun";
  const { deps, body } = call;
  const parsed = isRecord(body) ? parseRunnerId(body.runnerId) : null;
  if (!parsed || !isRecord(body) || !isJobId(body.jobId)) return json(400, { error: "a run and one of its jobs are needed" });
  if (body.deploys !== undefined && typeof body.deploys !== "string") {
    return json(400, { error: "a run and one of its jobs are needed" });
  }
  const objects = deps.ui.ops.writes;
  if (!objects) return json(409, { error: "Autopilot has no bucket to hold re-runs in yet" });
  const jobId = body.jobId;
  const target = targetOf(parsed.repo);
  /** The commit the re-run may deploy, as the server knows it. Null for a run known to ship nothing. */
  let deploys: string | null = null;
  let lease: RerunLease | null = null;
  /** Once the re-run went out, its lease is not let go: it runs out. */
  let sent = false;
  try {
    const actions = await actionsOf(deps, parsed.repo);
    const run = await actions.run(parsed.runId);
    if (!run) return json(404, { error: "no such run" });
    // A run of another person's ticket's branch: a member is told whose it is (web/team/mine.ts).
    const refused = await refuseOthers(call, ticketKeysIn([run.branch ?? "", run.title], deps.env.teamKey)[0] ?? null);
    if (refused) return refused;
    const jobs = await actions.jobs(run.id, run.runAttempt);
    if (!jobs.jobs.some((job) => job.id === jobId)) return json(404, { error: "no such job in this run" });
    try {
      lease = await takeRerunLease(objects, rerunLeaseKey(parsed.repo, run, jobs), deps.now());
    } catch (error) {
      deps.recent.note(what, `The re-run's lease could not be taken: ${safeReason(error)}`);
      return upstream("AWS");
    }
    if (!lease) return json(409, { error: "another re-run of this workflow is under way" });
    const check = await checkRerun(actions, run, jobs);
    if (check.refusal) return json(409, { error: check.refusal });
    if (!jobFailed(jobs.jobs, jobId)) return json(409, { error: "only a failed job can be re-run" });
    if (check.deploys !== null && body.deploys !== check.deploys) {
      return json(409, { error: "the deploy is not confirmed", commit: check.deploys });
    }
    deploys = check.deploys;
    const app = await deps.githubApp();
    const installation = await app.repoInstallationId(target.owner, target.name);
    if (installation === null) throw new Error(`The GitHub App is not installed on ${target.name}`);
    const token = await app.createRepoToken(installation, target.name, "rerun");
    // Again, just before it goes out: a newer run may have begun while the token was made.
    const now = await actions.run(run.id);
    if (!now) return json(404, { error: "no such run" });
    if (now.runAttempt !== run.runAttempt) return json(409, { error: "the run changed while it was checked" });
    const again = await checkRerun(actions, now, jobs);
    if (again.refusal) return json(409, { error: again.refusal });
    if (leaseTooShort(lease, deps.now())) return json(409, { error: "the checks took too long" });
    // And that the lease is still this copy's: another may have taken it once it ran out.
    if (!(await holdsRerunLease(objects, lease))) return json(409, { error: "another re-run of this workflow is under way" });
    sent = true;
    await deps.ui.ops.actions(token.token, target.owner, target.name).rerunJob(jobId);
  } catch (error) {
    deps.recent.note(what, `${target.name}: the job could not be re-run: ${safeReason(error)}`);
    // Whose the run's ticket is may be what could not be read (team/mine.ts): Linear, or AWS.
    return upstream(error instanceof UpstreamError ? error.connector : "GitHub");
  } finally {
    if (lease && !sent) await releaseRerunLease(objects, lease, deps.now());
  }
  deps.ui.ops.memory.runs.get(parsed.repo)?.forget();
  const deployed = deploys === null ? "" : `, which may deploy ${deploys}`;
  deps.recent.note(what, `${call.who.login} re-ran job ${jobId} of run ${parsed.runId} in ${target.name}${deployed}`);
  return json(200, { runnerId: body.runnerId, jobId, status: "queued" });
}

/**
 * POST /api/runners/flaky: marks a run as flaky, or takes the mark off. Only a run GitHub has
 * is marked. A member marks, and takes the mark off, only a run of their own ticket, or of one
 * that is nobody's, or of no ticket, as a re-run (rerunJob): the run is read from GitHub, and its
 * ticket found from its branch and title. An admin may take the mark off without the read, so a
 * run GitHub no longer has can be cleared. Saved marks that cannot be read are never written
 * over, and a mark made at the same moment is kept.
 */
export async function markFlaky(call: WebCall): Promise<HttpResponse> {
  const what = "POST /api/runners/flaky";
  const { deps, body } = call;
  const runnerId = isRecord(body) ? body.runnerId : undefined;
  const parsed = parseRunnerId(runnerId);
  if (!isRecord(body) || !parsed || typeof body.flaky !== "boolean") {
    return json(400, { error: "a run and whether it is flaky are needed" });
  }
  if (!deps.ui.store || !deps.ui.ops.writes) {
    return json(409, { error: "Autopilot has no bucket to keep the setting in yet" });
  }
  if (body.flaky || call.who.role !== "admin") {
    try {
      const run = await (await actionsOf(deps, parsed.repo)).run(parsed.runId);
      if (!run) return json(404, { error: "no such run" });
      // A run of another person's ticket's branch: a member is told whose it is (web/team/mine.ts).
      const refused = await refuseOthers(call, ticketKeysIn([run.branch ?? "", run.title], deps.env.teamKey)[0] ?? null);
      if (refused) return refused;
    } catch (error) {
      deps.recent.note(what, `${targetOf(parsed.repo).name}: the run could not be looked up: ${safeReason(error instanceof UpstreamError ? error.cause : error)}`);
      // Whose the run's ticket is may be what could not be read (team/mine.ts): Linear, or AWS.
      return upstream(error instanceof UpstreamError ? error.connector : "GitHub");
    }
  }
  try {
    await writeFlaky(deps, runnerId as string, body.flaky, call.who.login);
  } catch (error) {
    if (error instanceof FlakyUnreadable) {
      deps.recent.note(what, `The saved flaky marks were left as they are: ${error.message}`);
      return json(409, { error: "the saved flaky marks cannot be read" });
    }
    if (error instanceof FlakyBusy) {
      deps.recent.note(what, `The flaky mark was not saved: ${error.message}`);
      return json(409, { error: "the flaky marks kept changing" });
    }
    deps.recent.note(what, `The flaky mark could not be saved: ${safeReason(error)}`);
    return upstream("AWS");
  }
  deps.recent.note(what, `${call.who.login} ${body.flaky ? "marked" : "unmarked"} ${runnerId as string} as flaky`);
  return json(200, { runnerId, flaky: body.flaky });
}

const repoKeys = (): readonly string[] => repositories().map((target) => target.key);

/**
 * POST /api/runners/tickets: one ticket for each repository named that runs no checks on
 * pull requests. A repository that has one already, open or made here before, is skipped.
 * The tickets get no label: nothing starts on them.
 */
export async function createCheckTickets(call: WebCall): Promise<HttpResponse> {
  const what = "POST /api/runners/tickets";
  const { deps, body } = call;
  const asked = isRecord(body) && Array.isArray(body.repos) ? body.repos : null;
  if (
    !asked ||
    asked.length === 0 ||
    asked.length > repoKeys().length ||
    !asked.every((repo): repo is RepoKey => typeof repo === "string" && repoKeys().includes(repo)) ||
    new Set(asked).size !== asked.length
  ) {
    return json(400, { error: "name the repositories" });
  }
  // Only a repository that is known to run no checks on pull requests gets one. One whose
  // checks could not be read is not said to run them.
  const readiness = await checkRepos(deps).catch(() => []);
  const runsChecks = (repo: RepoKey) =>
    readiness.find((item) => item.repo === repo)?.checks?.find((check) => check.key === "pr_checks")?.ok ?? null;
  const known = asked.map(runsChecks);
  if (known.some((ok) => ok === true)) return json(409, { error: "that repository runs checks already" });
  if (known.some((ok) => ok !== false)) return json(503, { error: "the checks could not be read" });

  const result: CheckTicketsResult = { created: [], skipped: [] };
  try {
    const linear = await deps.linear();
    const open = await linear.openIssues({ teamKey: deps.env.teamKey, first: 250 });
    for (const repo of asked) {
      const title = checkTicketTitle(repo);
      const same = open.issues.find((issue) => issue.title.trim() === title);
      if (same) {
        result.skipped.push({ repo, key: same.identifier });
        deps.ui.ops.memory.checkTickets.set(repo, { key: same.identifier, url: same.url });
        continue;
      }
      const made = await deps.ui.ops.tickets.create({
        id: ticketIdFor(`pr-checks/${repo}`),
        teamKey: deps.env.teamKey,
        title,
        description: checkTicketDescription(repo),
      });
      deps.ui.ops.memory.checkTickets.set(repo, { key: made.key, url: made.url });
      if (made.made) result.created.push({ repo, key: made.key, url: made.url });
      else result.skipped.push({ repo, key: made.key });
    }
  } catch (error) {
    deps.recent.note(what, `Linear could not make the tickets: ${safeReason(error)}`);
    return upstream("Linear");
  }
  deps.recent.note(
    what,
    `${call.who.login} asked for check tickets: made ${result.created.map((item) => item.key).join(", ") || "none"}`,
  );
  return json(200, result);
}
