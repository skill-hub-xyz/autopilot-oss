import {
  repositories,
  type Release,
  type ReleasePull,
  type ReleaseVia,
  type ReleasesData,
  type RepoKey,
  type ShipsBy,
  type ShipsNext,
  type SourceState,
} from "@autopilot/core";
import type { AmplifyJob, ApiService } from "@autopilot/connectors/aws-readonly";
import type { ShippedPull, Workflow, WorkflowJob, WorkflowRun } from "@autopilot/connectors/github-actions";
import { safeReason } from "../../errors";
import { loadHome } from "../../home";
import type { Deps } from "../../ports";
import { keptRepoToken } from "../../repo-tokens";
import { autoMergedIndex, autoMergedOf } from "../development/auto-merge";
import { jobsOf, mapLimit, newestFirst, readDeliveries, readWorkflows, AT_ONCE } from "./actions";
import { isDeployWorkflow, isIosWorkflow, isOtaJob, isTestflightJob } from "./kinds";
import { slotOf, together } from "./memory";
import { readProduction, type ProductionRead } from "./production";
import {
  DAY_MS,
  MAIN_BRANCH,
  MINUTE_MS,
  commitOfTag,
  commitUrl,
  isFailure,
  repoNames,
  sameCommit,
  shortSha,
  summaryOf,
  targetOf,
  ticketKeysIn,
  keyOfKind,
} from "./words";

/**
 * Releases: what went to production, and when. Merging deploys, so this is a log of deploys.
 *
 * - The backend: its deploy workflow's runs. ECS says which commit runs now, and that one is live.
 * - The website: Amplify's builds of the main branch, read through the read-only role.
 * - The mobile app: its iOS workflow's runs, an OTA update or a TestFlight upload, which a
 *   person starts. Its Android workflow builds an APK and ships nothing, so it is not here.
 *
 * Each deploy lists the pull requests it shipped: the ones merged since the deploy before it.
 * Their notes are their own summaries; no model writes anything.
 */

export const RELEASE_DAYS = 30;
/** Pull requests are read this much further back, to fill the oldest deploy shown. */
const PULL_MARGIN_DAYS = 7;
const PULLS_TTL_MS = 2 * MINUTE_MS;
const NEXT_TTL_MS = 30_000;
/** Who merged a pull request is asked about for at most this many per read. */
const MERGED_BY_PER_READ = 24;
/** ...and only for the pull requests of the newest deploys. */
const MERGED_BY_RELEASES = 8;
/** The most deploys listed. */
export const RELEASES_LISTED = 60;

export interface DeliveryRuns {
  /** Newest first. Null when they could not be read. */
  runs: WorkflowRun[] | null;
  state: SourceState;
  /**
   * When the runs were read: the oldest of the workflows' runs that were, not the list of
   * workflows, which is kept for ten minutes and says nothing of the runs. The list's own time
   * when no workflow was chosen. Null when nothing was read.
   */
  readAt: string | null;
}

/** The runs of a repository's workflows that `pick` chooses, newest first. */
export async function deliveryRuns(
  deps: Deps,
  repo: RepoKey | null,
  pick: (workflow: Workflow) => boolean,
  what: string,
): Promise<DeliveryRuns> {
  // No repository of that kind in Settings: nothing to read, and nothing is wrong.
  if (repo === null) return { runs: [], state: { at: null, failed: false, off: true }, readAt: null };
  const workflows = await readWorkflows(deps, repo, what);
  if (!workflows.value) return { runs: null, state: workflows.state, readAt: null };
  const chosen = workflows.value.filter(pick);
  const reads = await Promise.all(chosen.map((workflow) => readDeliveries(deps, repo, workflow.id, what)));
  const read = reads.length === 0 || reads.some((one) => one.value !== null);
  return {
    runs: read ? reads.flatMap((one) => one.value ?? []).sort(newestFirst) : null,
    state: together([workflows.state, ...reads.map((one) => one.state)]),
    readAt: reads.length === 0 ? workflows.state.at : together(reads.map((one) => one.state)).at,
  };
}

/** How an iOS run went: which way it shipped, and whether it worked. */
export interface IosDelivery {
  via: "ota" | "testflight";
  state: "done" | "failed" | "running";
}

/**
 * Which way an iOS run went, from its jobs: the TestFlight job or the OTA job, whichever was
 * not skipped. Null when the jobs say neither.
 */
export function iosDeliveryOf(jobs: readonly WorkflowJob[]): IosDelivery | null {
  const lanes: { via: IosDelivery["via"]; job: WorkflowJob | undefined }[] = [
    { via: "testflight", job: jobs.find(isTestflightJob) },
    { via: "ota", job: jobs.find(isOtaJob) },
  ];
  for (const wanted of ["done", "failed", "running"] as const) {
    for (const { via, job } of lanes) {
      if (!job) continue;
      const state =
        job.status !== "completed"
          ? "running"
          : job.conclusion === "success"
            ? "done"
            : isFailure(job.conclusion)
              ? "failed"
              : null;
      if (state === wanted) return { via, state };
    }
  }
  return null;
}

/** Each iOS run with which way it went, for the runs that went one way. */
export async function iosDeliveries(
  deps: Deps,
  runs: readonly WorkflowRun[],
  since: number,
  what: string,
): Promise<{ run: WorkflowRun; delivery: IosDelivery }[]> {
  const mobile = keyOfKind("mobile");
  if (mobile === null) return [];
  const recent = runs.filter((run) => Date.parse(run.createdAt) >= since);
  const read = await mapLimit(recent, AT_ONCE, async (run) => {
    const jobs = await jobsOf(deps, mobile, run, what);
    const delivery = jobs ? iosDeliveryOf(jobs) : null;
    return delivery ? [{ run, delivery }] : [];
  });
  return read.flat();
}

export interface Draft extends Release {
  /** When it went out, in ms. */
  atMs: number;
  /** Its lane: the newest deploy that worked in a lane is live. */
  lane: string;
}

const runState = (run: WorkflowRun): Draft["state"] | null => {
  if (run.status !== "completed") return "running";
  if (run.conclusion === "success") return "live";
  if (isFailure(run.conclusion)) return "failed";
  return null;
};

const OUTCOMES: Record<ReleaseVia, Record<"done" | "failed" | "running", string>> = {
  ecs: { done: "Deployed to ECS", failed: "Deploy failed", running: "Deploying to ECS" },
  amplify: { done: "Amplify build succeeded", failed: "Amplify build failed", running: "Amplify is building" },
  ota: { done: "OTA update published", failed: "OTA update failed", running: "Publishing an OTA update" },
  testflight: { done: "Uploaded to TestFlight", failed: "TestFlight upload failed", running: "Building for TestFlight" },
};

export function fromRun(repo: RepoKey, via: ReleaseVia, run: WorkflowRun, state: Draft["state"]): Draft {
  const atMs = Date.parse(run.startedAt);
  return {
    id: `${repo}-${via}-${run.id}`,
    repo,
    via,
    commit: shortSha(run.sha),
    commitUrl: commitUrl(repo, run.sha),
    state,
    outcome: OUTCOMES[via][state === "failed" ? "failed" : state === "running" ? "running" : "done"],
    detail: null,
    at: new Date(atMs).toISOString(),
    url: run.url,
    branch: run.branch && run.branch !== MAIN_BRANCH ? run.branch : null,
    pulls: [],
    pullsMore: false,
    atMs,
    lane: `${repo}-${via}`,
  };
}

export function fromAmplify(job: AmplifyJob, repo: RepoKey): Draft | null {
  const state: Draft["state"] | null =
    job.status === "SUCCEED"
      ? "live"
      : job.status === "FAILED"
        ? "failed"
        : ["PENDING", "PROVISIONING", "RUNNING"].includes(job.status)
          ? "running"
          : null;
  const at = job.startTime ?? job.commitTime;
  if (!state || !at) return null;
  const atMs = Date.parse(at);
  return {
    id: `${repo}-amplify-${job.id}`,
    repo,
    via: "amplify",
    commit: shortSha(job.commitId),
    commitUrl: commitUrl(repo, job.commitId),
    state,
    outcome: OUTCOMES.amplify[state === "failed" ? "failed" : state === "running" ? "running" : "done"],
    detail: null,
    at: new Date(atMs).toISOString(),
    url: null,
    branch: null,
    pulls: [],
    pullsMore: false,
    atMs,
    lane: "web-amplify",
  };
}

/** The commit the API's tasks run, from their image tag. Null when it cannot be told. */
export function apiCommitOf(service: ApiService | null): string | null {
  for (const tag of service?.tags ?? []) {
    const commit = commitOfTag(tag);
    if (commit) return commit;
  }
  return null;
}

/**
 * Settles which deploy in each lane is live. For the backend, ECS says: the deploy of the
 * commit the API's tasks run, with its rollout and task definition revision. Elsewhere, and
 * when ECS cannot be read, the newest deploy that worked.
 */
export function settleLive(drafts: Draft[], production: ProductionRead | null): void {
  const byLane = new Map<string, Draft[]>();
  for (const draft of drafts) byLane.set(draft.lane, [...(byLane.get(draft.lane) ?? []), draft]);
  const service = production?.apiService ?? null;
  const running = apiCommitOf(service);
  for (const [lane, list] of byLane) {
    const worked = list.filter((draft) => draft.state === "live").sort((a, b) => b.atMs - a.atMs);
    let live = worked[0];
    if (lane === "backend-ecs" && service) {
      live = running ? worked.find((draft) => sameCommit(draft.commit, running)) : undefined;
      if (live) {
        const primary = service.deployments.find((deployment) => deployment.status === "PRIMARY");
        live.outcome =
          primary?.rollout === "COMPLETED"
            ? "ECS rollout completed"
            : primary?.rollout === "IN_PROGRESS"
              ? "ECS rollout in progress"
              : primary?.rollout === "FAILED"
                ? "ECS rollout failed"
                : "Running on ECS";
        live.detail = primary?.revision ? `task definition revision ${primary.revision}` : null;
      }
    }
    for (const draft of worked) if (draft !== live) draft.state = "replaced";
  }
}

/** Who merged it is filled in afterwards, for the newest deploys only. */
const toPull = (pull: ShippedPull, teamKey: string): ReleasePull => ({
  number: pull.number,
  title: pull.title,
  url: pull.url,
  author: pull.author,
  mergedBy: null,
  mergedAt: pull.mergedAt,
  tickets: ticketKeysIn([pull.title, pull.branch], teamKey),
  notes: summaryOf(pull.body),
});

/**
 * Gives each deploy of one repository the pull requests it shipped: those merged on the main
 * branch after the deploy before it. A failed deploy shipped nothing; it lists the pull
 * request it was for. `coverFrom`: pull requests merged before this were not read.
 */
export function assignPulls(
  drafts: readonly Draft[],
  pulls: readonly ShippedPull[],
  coverFrom: number,
  teamKey: string,
): void {
  const pending = [...pulls].sort((a, b) => Date.parse(a.mergedAt) - Date.parse(b.mergedAt));
  let previous: number | null = null;
  for (const draft of [...drafts].sort((a, b) => a.atMs - b.atMs)) {
    if (draft.state === "failed") {
      draft.pulls = pulls.filter((pull) => sameCommit(pull.mergeSha, draft.commit)).map((pull) => toPull(pull, teamKey));
      continue;
    }
    if (draft.branch !== null) continue;
    const shipped: ShippedPull[] = [];
    while (pending[0] && Date.parse(pending[0].mergedAt) <= draft.atMs) shipped.push(pending.shift()!);
    draft.pulls = shipped.reverse().map((pull) => toPull(pull, teamKey));
    draft.pullsMore = previous === null || previous < coverFrom;
    previous = draft.atMs;
  }
}

/** A repository's pull requests merged in the period, kept for two minutes. */
async function readPulls(
  deps: Deps,
  repo: RepoKey,
  since: number,
  what: string,
): Promise<{ value: { pulls: ShippedPull[]; more: boolean } | null; state: SourceState }> {
  const slot = slotOf(deps.ui.ops.memory.pulls, repo);
  await slot.read(
    deps.now(),
    PULLS_TTL_MS,
    async () => {
      const target = targetOf(repo);
      const token = await keptRepoToken(deps, target.owner, target.name, "pulls");
      return deps.ui.ops.shipped(token, target.owner, target.name).mergedPulls(since);
    },
    (error) => deps.recent.note(what, `${targetOf(repo).name}: merged pull requests could not be read: ${safeReason(error)}`),
  );
  return { value: slot.value, state: slot.state() };
}

/** Who merged each of these pull requests, from what is kept and a few new questions. */
async function readMergedBy(deps: Deps, repo: RepoKey, numbers: readonly number[]): Promise<void> {
  const memory = deps.ui.ops.memory.mergedBy;
  const ask = numbers.filter((number) => !memory.has(`${repo}#${number}`)).slice(0, MERGED_BY_PER_READ);
  if (ask.length === 0) return;
  const target = targetOf(repo);
  let token: string;
  try {
    token = await keptRepoToken(deps, target.owner, target.name, "pulls");
  } catch {
    return;
  }
  const github = deps.repo(token, target.owner, target.name);
  await mapLimit(ask, AT_ONCE, async (number) => {
    try {
      const pull = await github.pull(number);
      if (pull?.state === "merged") memory.set(`${repo}#${number}`, pull.mergedBy);
    } catch {
      // Not known this time. It is asked again on the next read.
    }
  });
}

export interface ReleasesRead {
  /** Newest first, every repository, the last 30 days. */
  releases: Release[];
  ships: ShipsBy[];
  sources: Record<RepoKey, SourceState>;
  production: ProductionRead | null;
  productionState: SourceState;
  backend: DeliveryRuns;
  ios: DeliveryRuns;
  iosShipped: { run: WorkflowRun; delivery: IosDelivery }[];
}

/** Every repository's deploys of the last 30 days, with the pull requests each shipped. */
export async function readReleases(deps: Deps, what: string): Promise<ReleasesRead> {
  const now = deps.now();
  const since = now - RELEASE_DAYS * DAY_MS;
  const pullsFrom = since - PULL_MARGIN_DAYS * DAY_MS;
  // The repository each part of production is built from: the first of its kind in Settings.
  const kinds = { backend: keyOfKind("backend"), mobile: keyOfKind("mobile"), web: keyOfKind("web") };
  const [production, backend, ios, pulls] = await Promise.all([
    readProduction(deps, what),
    deliveryRuns(deps, kinds.backend, isDeployWorkflow, what),
    deliveryRuns(deps, kinds.mobile, isIosWorkflow, what),
    Promise.all(repositories().map(async ({ key }) => [key, await readPulls(deps, key, pullsFrom, what)] as const)),
  ]);
  // The boundaries go back further than what is shown: the deploy before the oldest one shown.
  const iosShipped = await iosDeliveries(deps, ios.runs ?? [], pullsFrom, what);

  const drafts: Draft[] = [];
  for (const run of kinds.backend === null ? [] : (backend.runs ?? [])) {
    const state = runState(run);
    if (state) drafts.push(fromRun(kinds.backend!, "ecs", run, state));
  }
  for (const { run, delivery } of kinds.mobile === null ? [] : iosShipped) {
    const state = delivery.state === "done" ? "live" : delivery.state;
    drafts.push(fromRun(kinds.mobile!, delivery.via, run, state));
  }
  for (const job of kinds.web === null ? [] : (production.value?.webJobs ?? [])) {
    const draft = fromAmplify(job, kinds.web!);
    if (draft) drafts.push(draft);
  }
  settleLive(drafts, production.value);

  const pullsOf = new Map(pulls);
  for (const { key } of repositories()) {
    const read = pullsOf.get(key)?.value;
    if (!read) continue;
    const own = drafts.filter((draft) => draft.repo === key);
    const oldestRead = read.pulls.reduce((oldest, pull) => Math.min(oldest, Date.parse(pull.mergedAt)), now);
    const coverFrom = read.more ? oldestRead : pullsFrom;
    assignPulls(own, read.pulls, coverFrom, deps.env.teamKey);
  }

  const shown = drafts.filter((draft) => draft.atMs >= since).sort((a, b) => b.atMs - a.atMs).slice(0, RELEASES_LISTED);
  // Who merged them: for the newest deploys' pull requests, a few at a time.
  const newest = shown.slice(0, MERGED_BY_RELEASES);
  await Promise.all(
    repositories().map(({ key }) =>
      readMergedBy(
        deps,
        key,
        newest.filter((draft) => draft.repo === key).flatMap((draft) => draft.pulls.map((pull) => pull.number)),
      ),
    ),
  );
  const memory = deps.ui.ops.memory.mergedBy;
  // The ones Autopilot merged by itself say so (auto-merge.ts).
  const auto = await autoMergedIndex(deps);
  const fullName = (key: RepoKey) => {
    const target = repositories().find((each) => each.key === key);
    return target ? `${target.owner}/${target.name}` : key;
  };
  const releases: Release[] = shown.map(({ atMs: _atMs, lane: _lane, ...release }) => ({
    ...release,
    pulls: release.pulls.map((pull) => ({
      ...pull,
      mergedBy: memory.get(`${release.repo}#${pull.number}`) ?? null,
      ...(autoMergedOf(auto, fullName(release.repo), pull.number) ? { autoMerged: true as const } : {}),
    })),
  }));

  return {
    releases,
    ships: shipsBy(kinds, backend.runs, production.value?.webJobs ?? null, iosShipped, ios.runs),
    sources: Object.fromEntries(
      repositories().map(({ key }) => {
        const own = pullsOf.get(key)!.state;
        const parts =
          key === kinds.backend
            ? [backend.state, own, production.state]
            : key === kinds.mobile
              ? [ios.state, own]
              : key === kinds.web
                ? [production.state, own]
                : [own];
        return [key, together(parts)];
      }),
    ),
    production: production.value,
    productionState: production.state,
    backend,
    ios,
    iosShipped,
  };
}

const whenOfEvent = (event: string | undefined): ShipsBy["when"] =>
  event === "push" ? "merge" : event === "workflow_dispatch" ? "hand" : null;

/** How each repository reaches production, as its newest deploy shows. */
function shipsBy(
  kinds: Record<"backend" | "mobile" | "web", RepoKey | null>,
  backend: WorkflowRun[] | null,
  amplify: AmplifyJob[] | null,
  iosShipped: { run: WorkflowRun; delivery: IosDelivery }[],
  ios: WorkflowRun[] | null,
): ShipsBy[] {
  const job = (amplify ?? []).find((one) => one.type !== "RETRY");
  const ships: ShipsBy[] = [];
  if (kinds.backend !== null) ships.push({ repo: kinds.backend, via: "ecs", when: whenOfEvent(backend?.[0]?.event) });
  if (kinds.mobile !== null) {
    ships.push({ repo: kinds.mobile, via: iosShipped[0]?.delivery.via ?? "ota", when: whenOfEvent(ios?.[0]?.event) });
  }
  if (kinds.web !== null) {
    ships.push({
      repo: kinds.web,
      via: "amplify",
      when: !job ? null : job.type === "MANUAL" ? "hand" : job.type === "WEB_HOOK" || job.type === "RELEASE" ? "merge" : null,
    });
  }
  return ships;
}

/** The features that are ready to merge, from Home's gates, kept for half a minute. */
async function readNext(deps: Deps, what: string): Promise<{ value: ShipsNext[] | null; state: SourceState }> {
  const slot = deps.ui.ops.memory.next;
  await slot.read(
    deps.now(),
    NEXT_TTL_MS,
    async () => {
      const home = await loadHome(deps);
      return home.gates
        .filter((gate) => gate.kind === "ready_to_merge")
        .map((gate) => ({
          ticketKey: gate.ticketKey,
          title: gate.ticketTitle,
          href: gate.action.href,
          repos: gate.parts
            ? gate.parts.filter((part) => part.pull?.state !== "merged").map((part) => part.repo)
            : gate.repo
              ? [gate.repo]
              : [],
        }));
    },
    (error) => deps.recent.note(what, `What is ready to merge could not be read: ${safeReason(error)}`),
    undefined,
    // Not what was ready before something changed (stamp.ts).
    deps.webMemory.changedAt,
  );
  return { value: slot.value, state: slot.state() };
}

/** GET /api/releases. Never fails as a whole: each repository says how it stands. */
export async function releasesData(deps: Deps): Promise<ReleasesData> {
  const what = "GET /api/releases";
  const [read, next] = await Promise.all([readReleases(deps, what), readNext(deps, what)]);
  return {
    next: next.value ?? [],
    releases: read.releases,
    ships: read.ships,
    since: new Date(deps.now() - RELEASE_DAYS * DAY_MS).toISOString(),
    sources: { ...read.sources, next: next.state },
    names: repoNames(),
    generatedAt: new Date(deps.now()).toISOString(),
  };
}
