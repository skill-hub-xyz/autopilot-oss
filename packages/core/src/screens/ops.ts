/**
 * Runners, Releases and Environments: GitHub Actions, Autopilot's own workers, deploys, and
 * production as read through the read-only role. Browser-safe: types only.
 */
import type { UsageWindow } from "../usage-rollup";
import type { RepoKey } from "../web";
import type { ViewWord } from "./team";

export type Health = "healthy" | "degraded" | "down" | "unknown";

/** A count, or null when the source did not answer. */
export type Maybe<T> = T | null;

/**
 * How one source of a region stands. A source that fails keeps its last answer, and says so:
 * what is shown is from `at`.
 */
export interface SourceState {
  /** When what is shown was read. ISO 8601. Null: never read. */
  at: string | null;
  /** The last try to read it failed. */
  failed: boolean;
  /** Not set up: the setting it needs is not there yet. */
  off: boolean;
  /**
   * Why it is off, when that is not a setting: "no-aws-credentials", an install without AWS
   * (docker) that has no AWS credentials, so production on AWS is not read at all.
   */
  why?: "no-aws-credentials";
  /**
   * The last read stopped before it had read the whole period, at a limit on pages or time:
   * what is listed is part of it, and nothing is counted from it.
   */
  partial?: boolean;
}

// --- Environments ---------------------------------------------------------------------

export type ServiceKey = "api" | "website" | "ios" | "android";

/** One row of Production: a service, where it runs, and how it is. */
export interface ServiceRow {
  key: ServiceKey;
  /** "API", "Website", "iOS app", "Android app". */
  name: string;
  /** The address people use. Null for the apps. */
  host: string | null;
  /** Under the name: the address, or where an app is delivered ("TestFlight and OTA"). */
  place: string;
  /** "ECS · acme-production", "Amplify · main". */
  runsOn: string;
  /** "1 of 1 tasks · rollout completed". Says so when it could not be read. */
  state: string;
  /** When that last changed: the deploy, build or delivery it shows. ISO 8601. */
  at: string | null;
  /** The commit it runs, as 7 hex digits. Null when it cannot be told. */
  commit: Maybe<string>;
  /** The commit on GitHub. */
  commitUrl: string | null;
  /** 0 to 100, over the days in `uptimeDays`. Null when it is not measured or not read. */
  uptime: Maybe<number>;
  /** How many of the last 7 days the uptime covers: fewer while the check is new. */
  uptimeDays: Maybe<number>;
  health: Health;
  /** What the health is read from: "Route 53: 16 of 16 checkers", "1 of 1 targets healthy". */
  healthNote: string | null;
  /** True when Autopilot cannot see it and a person has to confirm it. */
  byHand: boolean;
}

/** Whether production runs the newest commit of a repository's main branch. */
export interface RepoSync {
  repo: RepoKey;
  /** Null when either side could not be read. */
  inSync: boolean | null;
}

/** GET /api/environments */
export interface EnvironmentsData {
  services: ServiceRow[];
  /** The services Autopilot can see, together: the worst of them. */
  overall: Health;
  sync: RepoSync[];
  /** The newest production deploy, of any repository. */
  lastDeploy: {
    repo: RepoKey;
    /** ISO 8601 */
    at: string;
    tickets: string[];
    /** Who merged its newest pull request, by GitHub login. */
    by: string | null;
  } | null;
  sources: { aws: SourceState; github: SourceState };
  /** ISO 8601 */
  generatedAt: string;
}

/**
 * What Home's Production card shows: a short form of the above. A health that could not be
 * read this time is "unknown", never an older one shown as now.
 */
export interface ProductionSummary {
  services: Pick<ServiceRow, "key" | "name" | "host" | "health" | "state">[];
  /** When the oldest of what is shown was read. ISO 8601. */
  generatedAt: string;
}

// --- Runners --------------------------------------------------------------------------

/**
 * How a run went. "fixed": it failed and a later run of the same workflow on the same branch
 * passed. "needs_input": an agent run stopped to ask. "unknown": an agent run ended without
 * a last word in its log.
 */
export type CiStatus =
  | "queued"
  | "running"
  | "passed"
  | "failed"
  | "fixed"
  | "cancelled"
  | "skipped"
  | "needs_input"
  | "unknown";

/** One row of Runners: a GitHub Actions run or an agent worker. */
export interface RunnerRow {
  /** "gh-web-123456789" for an Actions run, "agent-<task id>" for a worker. */
  id: string;
  kind: "actions" | "agent";
  /**
   * What a person would call the run. An Actions run: its workflow's name, "Test". An agent
   * worker: its ticket, "ENG-616", or what it did, "Planning ENG-616", "Drafting tickets",
   * "Figma test". The page puts the repository and the trigger under it, so neither is here.
   */
  title: string;
  repo: RepoKey | null;
  /** "pull request", "push to main", "manual"; for a worker "Fargate", or "Docker" or "Kubernetes" without AWS. */
  trigger: string;
  branch: string | null;
  status: CiStatus;
  /** Seconds. Null while it runs, and when it is not known. */
  durationSeconds: Maybe<number>;
  /** ISO 8601 */
  startedAt: string;
  url: string | null;
  /** Marked flaky by a person. */
  flaky: boolean;
  /** The ticket an agent worker worked on. */
  ticketKey: string | null;
}

export interface RunJob {
  id: number;
  name: string;
  status: CiStatus;
}

/** GET /api/runners/runs/:id: a failed Actions run, opened. */
export interface FailedRunDetail {
  runnerId: string;
  /** "test.yml · Test" */
  title: string;
  repo: RepoKey;
  branch: string | null;
  /** The jobs of its latest attempt, in order. */
  jobs: RunJob[];
  /** The job whose log is shown: the first that failed, and its failed step. */
  failedJob: { id: number; name: string; step: string | null } | null;
  /**
   * The end of that job's log, with credentials removed. It may hold SGR colour codes and
   * nothing else of the kind (ansi.ts); the page shows them as colour. Null: not read.
   */
  log: string | null;
  /** What Claude found, when an agent's fix loop worked on this failure. */
  diagnosis: string | null;
  /** Fix N of M, as the agent's fix loop counted it. Null when no agent worked on it. */
  attempt: Maybe<{ number: number; of: number }>;
  /** GitHub's own count: how many times the run was run. */
  runAttempt: number;
  flaky: boolean;
  url: string | null;
  /**
   * Whether its failed job may be re-run. GitHub re-runs a job at its run's own commit, so
   * only the newest run of a workflow may be, once it is over: on its branch, or on every
   * branch for a run that may deploy.
   */
  canRerun: boolean;
  /** Why it may not, in words for the screen. Null when it may. */
  rerunNote: string | null;
  /**
   * The commit a re-run may send to production, as 7 hex digits. Any run may, unless it is
   * known not to: a pull request's run whose workflow and jobs do not say they deploy. The
   * screen asks before it re-runs one. Null for those that are known not to.
   */
  deploys: string | null;
  /** ISO 8601 */
  generatedAt: string;
}

/** GET /api/runners */
export interface RunnersData {
  /** Autopilot's worker tasks running now, of how many may run at once. A `total` of null is no limit. */
  agentsActive: Maybe<{ used: number; total: number | null }>;
  /**
   * The three counts from the Actions runs are null unless every repository's runs of the 30
   * days were read: one that could not be read, or that has more runs than were, leaves them out.
   */
  ciRunning: Maybe<number>;
  failed24h: Maybe<number>;
  /** 0 to 100 over 30 days, of the pull request runs that passed or failed. */
  passRate30d: Maybe<number>;
  /** How many pull request runs the rate is of. */
  passRateRuns: number;
  /**
   * The same runs by repository, most failed first: only repositories with any. The page names
   * the repositories behind a low rate, so it reads as a finding and not as a fault of the page.
   */
  passRateRepos: { repo: RepoKey; passed: number; failed: number }[];
  /** Repositories that run no checks on pull requests. */
  withoutChecks: RepoKey[];
  /** The open tickets for adding those checks, made here or with the same title. */
  checkTickets: { repo: RepoKey; key: string; url: string }[];
  /** Newest first. */
  runs: RunnerRow[];
  /** More runs than are listed. */
  more: boolean;
  /** The failed run to open beside the list: the newest one. Null when none is failing. */
  failedId: string | null;
  sources: { actions: SourceState; agents: SourceState };
  /** Each repository's own name, such as api. */
  names: Record<RepoKey, string>;
  /**
   * What runs used in the last 30 days, by company and model (usage-rollup.ts). Null when it
   * could not be read; left out by a server from before it.
   */
  used?: UsageWindow | null;
  /** ISO 8601 */
  generatedAt: string;
  /** Whose tickets it holds (Team, step 2). Left out by a server from before. */
  view?: ViewWord;
}

// --- A run's log ----------------------------------------------------------------------

/**
 * How much of a log one answer carries. The API cuts to these; the page says what was left out
 * and links to the whole log on GitHub.
 */
export const LOG_LIMITS = {
  /** Visible characters of one line; colour codes do not count. A longer line ends in "…". */
  lineChars: 2_000,
  /** Lines of one step: its last ones are kept, and `LogStep.cut` counts those before them. */
  stepLines: 2_000,
  /**
   * Bytes of line text in one answer, all steps of the job together. Past it, steps keep fewer
   * of their last lines, the failed step the most.
   */
  answerBytes: 1_500_000,
  /** Lines of one command's output in an agent worker's log: its last ones. */
  outputLines: 200,
} as const;

/**
 * What a line is, beyond its words. GitHub's log commands: "group" opens a fold whose title is
 * the line's text, "endgroup" closes it (its text is empty and is not shown), "command" is a
 * command the runner ran, and "error", "warning", "notice" and "debug" are annotations. In an
 * agent worker's log, a command Claude Code ran is a "group" whose lines are its output.
 */
export type LogMark = "group" | "endgroup" | "command" | "error" | "warning" | "notice" | "debug";

export interface LogLine {
  /**
   * From 1 within its step, as GitHub numbers them. Lines left out keep their numbers, so a
   * number always names the same line, and a link to it stays good.
   */
  n: number;
  /**
   * The line without its log command ("##[group]" and the like) or its timestamp. It may hold
   * SGR colour codes and no other control character (ansi.ts `keepColour`). Cleaned of
   * credentials (ansi.ts `cleanKeepingColour`), and at most LOG_LIMITS.lineChars characters.
   */
  text: string;
  /** When it was written, ISO 8601. Left out when the log does not say. */
  at?: string;
  mark?: LogMark;
  /** A few words at the line's end: how long an agent's command took, "failed", "+12 −3". */
  meta?: string;
}

/**
 * Whether a job's steps hold their lines, and if not, why not.
 * - "read": they do.
 * - "elsewhere": another job's lines are in this answer. Ask with `?job=<id>`.
 * - "running": GitHub gives a job's log only once the job is over.
 * - "gone": there is none: GitHub keeps logs for a limited time, and a job that never ran has none.
 * - "failed": it could not be read just now. Asking again may work.
 */
export type LogState = "read" | "elsewhere" | "running" | "gone" | "failed";

export interface LogStep {
  /** From 1, in its job. */
  number: number;
  name: string;
  status: CiStatus;
  /** ISO 8601. Null when it has not started, or when that is not known. */
  startedAt: string | null;
  completedAt: string | null;
  /** In order. Empty when it wrote none, or when its job's lines are not here (`LogJob.log`). */
  lines: LogLine[];
  /** How many of its first lines were left out to keep the answer small. 0 when none were. */
  cut: number;
}

export interface LogJob {
  /** GitHub's job id, in decimal. An agent worker has one job, "worker". */
  id: string;
  name: string;
  status: CiStatus;
  startedAt: string | null;
  completedAt: string | null;
  /** The job on GitHub. Null for an agent worker. */
  url: string | null;
  /**
   * In order. An agent worker's steps are the phases it reached (events.ts PHASES, named as
   * the live run page names them), each with the lines of its events; a command Claude Code
   * ran comes with its output once the run is over and its transcript is kept.
   */
  steps: LogStep[];
  log: LogState;
}

/** GET /api/runners/runs/:id/log, or with `?job=<job id>`: any run of Runners, opened as a log. */
export interface RunLog {
  runnerId: string;
  kind: "actions" | "agent";
  /** As its row on Runners names it. */
  title: string;
  repo: RepoKey | null;
  /**
   * The repository's own name, such as app, so a page opened straight from a link
   * names it as Runners does. Null for Autopilot's own tasks. Left out by an older API.
   */
  repoName?: string | null;
  branch: string | null;
  /** The commit it ran, as 7 hex digits. Null when that is not known. */
  commit: string | null;
  /** "pull request", "push to main", "manual"; for a worker "Fargate", or "Docker" or "Kubernetes" without AWS. */
  trigger: string;
  status: CiStatus;
  /** ISO 8601 */
  startedAt: string;
  /** Seconds. Null while it runs (the page counts from `startedAt`), and when it is not known. */
  durationSeconds: Maybe<number>;
  /** GitHub's count of how many times the run ran. Null for an agent worker. */
  runAttempt: number | null;
  /** The run on GitHub. Null for an agent worker. */
  url: string | null;
  /** The ticket an agent worker worked on: the page links its live run. */
  ticketKey: string | null;
  /** The pull request: the one an agent worker opened or added to, or the one an Actions run checked. */
  pr: { number: number; url: string } | null;
  jobs: LogJob[];
  /**
   * The job whose steps hold their lines: the one asked for, else the first that failed, else
   * the first. Null while the run has no jobs.
   */
  job: string | null;
  /** Whether it can still change. While it can, the page asks again every few seconds. */
  live: boolean;
  /** ISO 8601 */
  generatedAt: string;
}

/** POST /api/runners/rerun */
export interface RerunRequest {
  runnerId: string;
  jobId: number;
  /** For a run that may deploy: the commit the person agreed to, as FailedRunDetail says it. */
  deploys?: string;
}

/** POST /api/runners/flaky */
export interface FlakyRequest {
  runnerId: string;
  flaky: boolean;
}

/** POST /api/runners/tickets: one ticket per repository without pull request checks. */
export interface CheckTicketsRequest {
  repos: RepoKey[];
}

export interface CheckTicketsResult {
  created: { repo: RepoKey; key: string; url: string }[];
  /** Repositories that already have such a ticket, open or made by this button before. */
  skipped: { repo: RepoKey; key: string | null }[];
}

// --- Releases -------------------------------------------------------------------------

/** What put a release live. */
export type ReleaseVia = "ecs" | "amplify" | "ota" | "testflight";

export interface ReleasePull {
  number: number;
  title: string;
  url: string;
  /** Who opened it, by GitHub login. */
  author: string | null;
  /** Who merged it. Null when it was not read. */
  mergedBy: string | null;
  /**
   * Autopilot merged it by itself (Settings, Runs' "Merge automatically"), in `mergedBy`'s name.
   * Left out when a person did, and by an older API.
   */
  autoMerged?: true;
  /** ISO 8601 */
  mergedAt: string;
  /** The tickets its title or branch names, such as ENG-611. */
  tickets: string[];
  /** From the pull request's own summary. No model writes it. */
  notes: string | null;
}

/** One production deploy on Releases. */
export interface Release {
  id: string;
  repo: RepoKey;
  via: ReleaseVia;
  /** The commit it put live, as 7 hex digits. Null when it is not known. */
  commit: string | null;
  commitUrl: string | null;
  /** "live": what production runs now. "replaced": a later one took its place. */
  state: "live" | "replaced" | "failed" | "running";
  /** "ECS rollout completed", "Amplify build succeeded", "OTA update published". */
  outcome: string;
  /** More about it: "task definition revision 57". */
  detail: string | null;
  /** When it went out: when its deploy began. ISO 8601 */
  at: string;
  /** The workflow run behind it. */
  url: string | null;
  /** The branch it was made from, when that is not the main branch. */
  branch: string | null;
  /** The pull requests it shipped, newest first. */
  pulls: ReleasePull[];
  /** Pull requests went out with it that are not listed: before the period that was read. */
  pullsMore: boolean;
}

/** How a repository reaches production. */
export interface ShipsBy {
  repo: RepoKey;
  via: ReleaseVia;
  /** "merge": merging ships it. "hand": a person starts it. Null: not seen yet. */
  when: "merge" | "hand" | null;
}

/** A feature that is ready to merge, and so ships on merge. */
export interface ShipsNext {
  ticketKey: string;
  title: string;
  /** Where Review and merge leads. */
  href: string;
  /** Its repositories in the order to merge them. */
  repos: RepoKey[];
}

/** GET /api/releases */
export interface ReleasesData {
  next: ShipsNext[];
  /** Newest first, every repository. */
  releases: Release[];
  ships: ShipsBy[];
  /** How far back the log goes. ISO 8601 */
  since: string;
  sources: Record<RepoKey, SourceState> & { next: SourceState };
  /** Each repository's own name, such as api. */
  names: Record<RepoKey, string>;
  /** ISO 8601 */
  generatedAt: string;
}
