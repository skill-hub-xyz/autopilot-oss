import {
  repositories,
  type EnvironmentsData,
  type Health,
  type RepoKey,
  type RepoSync,
  type ServiceRow,
  type SourceState,
} from "@autopilot/core";
import type { CheckerCounts, TargetCounts, UptimeRead } from "@autopilot/connectors/aws-readonly";
import type { WorkflowRun } from "@autopilot/connectors/github-actions";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { keptRepoToken } from "../../repo-tokens";
import { isAndroidWorkflow } from "./kinds";
import { applyProductionSeed } from "../settings/install-seed";
import { slotOf, together } from "./memory";
import type { ProductionRead } from "./production";
import { apiCommitOf, deliveryRuns, iosDeliveries, readReleases, type IosDelivery } from "./releases";
import { MAIN_BRANCH, commitUrl, keyOfKind, sameCommit, shortSha, targetOf } from "./words";

/**
 * Environments: production, one row per service. The API and the website are read through
 * the read-only role: their tasks or builds, the commit they run, their health now and their
 * uptime over 7 days. The apps are delivered by hand, so Autopilot shows what their
 * workflows last delivered and asks a person to confirm the rest.
 */

const HEADS_TTL_MS = 60_000;
/** The iOS runs looked at for the newest delivery, of any age. */
const IOS_LOOKED_AT = 6;

/**
 * Route 53 calls an address healthy while more than 18% of its checkers find it answering.
 * Below that it is down; below 80% it is answering for some and not others.
 */
export function checkersHealth(counts: CheckerCounts | null): Health {
  if (!counts || counts.total === 0) return "unknown";
  const share = counts.healthy / counts.total;
  if (share >= 0.8) return "healthy";
  return share > 0.18 ? "degraded" : "down";
}

export function targetsHealth(counts: TargetCounts | null): Health {
  if (!counts) return "unknown";
  if (counts.total > 0 && counts.healthy === counts.total) return "healthy";
  return counts.healthy === 0 ? "down" : "degraded";
}

const RANK: Record<Health, number> = { unknown: 0, healthy: 1, degraded: 2, down: 3 };

/** The worst of the healths that are known. Unknown when none is. */
export function worstOf(healths: readonly Health[]): Health {
  return healths.reduce<Health>((worst, health) => (RANK[health] > RANK[worst] ? health : worst), "unknown");
}

const percent = (read: UptimeRead | null) => (read?.percent == null ? null : Math.round(read.percent * 100) / 100);
const days = (read: UptimeRead | null) => (read?.percent == null ? null : Math.round((read.hours / 24) * 10) / 10);

/** "production" from the cluster's ARN. */
export const clusterName = (arn: string) => arn.slice(arn.lastIndexOf("/") + 1) || arn;

/** Where a service is, when the install has not named its address (PROD_API_HOST, PROD_WEB_HOST). */
const NO_HOST = "Address not set";

const notRead = (state: SourceState) =>
  state.why === "no-aws-credentials" ? "Not read: no AWS credentials" : state.off ? "Not set up yet" : "Could not be read";

export function apiRow(deps: Deps, production: ProductionRead | null, state: SourceState): ServiceRow {
  const service = production?.apiService ?? null;
  const commit = apiCommitOf(service);
  const primary = service?.deployments.find((deployment) => deployment.status === "PRIMARY");
  const rollout =
    primary?.rollout === "COMPLETED"
      ? " · rollout completed"
      : primary?.rollout === "IN_PROGRESS"
        ? " · rolling out"
        : primary?.rollout === "FAILED"
          ? " · rollout failed"
          : "";
  const targets = production?.apiTargets ?? null;
  const checkers = production?.apiCheckers ?? null;
  const notes = [
    checkers && checkers.total > 0 ? `Route 53: ${checkers.healthy} of ${checkers.total} checkers` : null,
    targets ? `${targets.healthy} of ${targets.total} targets healthy` : null,
  ].filter((note): note is string => note !== null);
  return {
    key: "api",
    name: "API",
    host: deps.env.ui.prodApiHost ?? null,
    place: deps.env.ui.prodApiHost ?? NO_HOST,
    runsOn: `ECS · ${clusterName(deps.env.ui.prodCluster ?? deps.env.clusterArn)}`,
    state: service ? `${service.running} of ${service.desired} tasks${rollout}` : notRead(state),
    at: primary?.createdAt ?? null,
    commit: shortSha(commit),
    commitUrl: commitUrl(keyOfKind("backend"), commit),
    uptime: percent(production?.apiUptime ?? null),
    uptimeDays: days(production?.apiUptime ?? null),
    health: worstOf([targetsHealth(targets), checkersHealth(checkers)]),
    healthNote: notes.length > 0 ? notes.join(" · ") : null,
    byHand: false,
  };
}

export function websiteRow(deps: Deps, production: ProductionRead | null, state: SourceState): ServiceRow {
  const jobs = production?.webJobs ?? null;
  const live = jobs?.find((job) => job.status === "SUCCEED");
  const newest = jobs?.[0];
  let said: string;
  if (!jobs) said = notRead(state);
  else if (newest && ["PENDING", "PROVISIONING", "RUNNING"].includes(newest.status)) said = "Building";
  else if (newest?.status === "FAILED") said = "Last build failed";
  else said = live ? "Last build succeeded" : "No build yet";
  const checkers = production?.webCheckers ?? null;
  return {
    key: "website",
    name: "Website",
    host: deps.env.ui.prodWebHost ?? null,
    place: deps.env.ui.prodWebHost ?? NO_HOST,
    runsOn: "Amplify · main",
    state: said,
    at: live?.endTime ?? live?.startTime ?? null,
    commit: shortSha(live?.commitId),
    commitUrl: commitUrl(keyOfKind("web"), live?.commitId),
    uptime: percent(production?.webUptime ?? null),
    uptimeDays: days(production?.webUptime ?? null),
    health: checkersHealth(checkers),
    healthNote: checkers && checkers.total > 0 ? `Route 53: ${checkers.healthy} of ${checkers.total} checkers` : null,
    byHand: false,
  };
}

export type IosDelivered = { run: WorkflowRun; delivery: IosDelivery } | undefined;

/** The newest iOS run that delivered, however old: the app may not have shipped for months. */
export async function newestIosDelivery(deps: Deps, runs: WorkflowRun[] | null, what: string): Promise<IosDelivered> {
  const delivered = await iosDeliveries(deps, (runs ?? []).slice(0, IOS_LOOKED_AT), 0, what);
  return delivered.find(({ delivery }) => delivery.state === "done");
}

export function iosRow(delivered: IosDelivered, read: boolean): ServiceRow {
  return {
    key: "ios",
    name: "iOS app",
    host: null,
    place: "TestFlight",
    runsOn: "Build plus OTA",
    state: !read
      ? "Could not be read"
      : !delivered
        ? "No delivery yet"
        : delivered.delivery.via === "testflight"
          ? "Uploaded to TestFlight"
          : "OTA update published",
    at: delivered?.run.startedAt ?? null,
    commit: shortSha(delivered?.run.sha),
    commitUrl: commitUrl(keyOfKind("mobile"), delivered?.run.sha),
    uptime: null,
    uptimeDays: null,
    health: "unknown",
    healthNote: null,
    byHand: true,
  };
}

function androidRow(runs: WorkflowRun[] | null): ServiceRow {
  const newest = runs?.find((run) => run.status !== "completed" || run.conclusion !== "cancelled");
  const built = runs?.find((run) => run.conclusion === "success");
  let said: string;
  if (!runs) said = "Could not be read";
  else if (newest && newest.status !== "completed") said = "Release build running";
  else if (newest && newest.conclusion !== "success") said = "Last release build failed";
  else said = built ? "Release APK built" : "No release build yet";
  return {
    key: "android",
    name: "Android app",
    host: null,
    place: "Play Console",
    runsOn: "Release build",
    state: said,
    at: built?.startedAt ?? null,
    commit: shortSha(built?.sha),
    commitUrl: commitUrl(keyOfKind("mobile"), built?.sha),
    uptime: null,
    uptimeDays: null,
    health: "unknown",
    healthNote: null,
    byHand: true,
  };
}

/** The newest commit of a repository's main branch, kept for a minute. */
async function readHead(deps: Deps, repo: RepoKey, what: string): Promise<{ value: string | null; state: SourceState }> {
  const slot = slotOf(deps.ui.ops.memory.heads, repo);
  await slot.read(
    deps.now(),
    HEADS_TTL_MS,
    async () => {
      const target = targetOf(repo);
      const token = await keptRepoToken(deps, target.owner, target.name, "read");
      return deps.ui.ops.shipped(token, target.owner, target.name).headSha(MAIN_BRANCH);
    },
    (error) => deps.recent.note(what, `${targetOf(repo).name}: the main branch could not be read: ${safeReason(error)}`),
  );
  return { value: slot.value, state: slot.state() };
}

const syncOf = (running: string | null | undefined, head: string | null): boolean | null =>
  running && head ? sameCommit(running, head) : null;

/** GET /api/environments. Never fails as a whole: each source says how it stands. */
export async function environmentsData(deps: Deps, what = "GET /api/environments"): Promise<EnvironmentsData> {
  const [read, android, heads] = await Promise.all([
    readReleases(deps, what),
    deliveryRuns(deps, keyOfKind("mobile"), isAndroidWorkflow, what),
    Promise.all(repositories().map(async ({ key }) => [key, await readHead(deps, key, what)] as const)),
    // The addresses the install sets no variable for, from its seed (install-seed.ts), before
    // the rows name them. Production's cluster is taken in readProduction.
    applyProductionSeed(deps),
  ]);
  const production = read.production;
  const delivered = await newestIosDelivery(deps, read.ios.runs, what);

  const services = [
    apiRow(deps, production, read.productionState),
    websiteRow(deps, production, read.productionState),
    iosRow(delivered, read.ios.runs !== null),
    androidRow(android.runs),
  ];
  const head = new Map(heads.map(([key, one]) => [key, one.value]));
  const live = production?.webJobs?.find((job) => job.status === "SUCCEED");
  // Each part of production against the main branch of the repository of its kind, where Settings has one.
  const running: [RepoKey | null, string | null | undefined][] = [
    [keyOfKind("backend"), apiCommitOf(production?.apiService ?? null)],
    [keyOfKind("mobile"), delivered?.run.sha],
    [keyOfKind("web"), live?.commitId],
  ];
  const sync: RepoSync[] = running.flatMap(([repo, commit]) =>
    repo === null ? [] : [{ repo, inSync: syncOf(commit, head.get(repo) ?? null) }],
  );
  const last = read.releases.find((release) => release.state === "live" || release.state === "replaced");
  return {
    services,
    overall: worstOf(services.filter((service) => !service.byHand).map((service) => service.health)),
    sync,
    lastDeploy: last
      ? {
          repo: last.repo,
          at: last.at,
          tickets: [...new Set(last.pulls.flatMap((pull) => pull.tickets))],
          by: last.pulls[0]?.mergedBy ?? null,
        }
      : null,
    sources: {
      aws: read.productionState,
      github: together([read.backend.state, read.ios.state, android.state, ...heads.map(([, one]) => one.state)]),
    },
    generatedAt: new Date(deps.now()).toISOString(),
  };
}
