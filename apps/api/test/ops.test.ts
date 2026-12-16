import { describe, expect, it, vi } from "vitest";
import { signSession, withoutCutKey, type RunEvent } from "@autopilot/core";
import type {
  AmplifyJob,
  ApiService,
  CheckerCounts,
  LogLine,
  TargetCounts,
  UptimeRead,
} from "@autopilot/connectors/aws-readonly";
import type { ShippedPull, Workflow, WorkflowJob, WorkflowRun, WorkflowStep } from "@autopilot/connectors/github-actions";
import type { PullState } from "@autopilot/connectors/github";
import { ADVISORIES_TITLE, SCAN_TITLE, scanTitle } from "@autopilot/core/security";
import type { Deps } from "../src/ports";
import { FLAKY_TRIES, readFlakyMarks, savedFlakyMarks } from "../src/web/ops/actions";
import {
  CHECKS_PATTERN,
  EVENT_PATTERN,
  SCAN_BUDGET_MS,
  START_PATTERN,
  fixFor,
  readStartLine,
  spansToSearch,
  startingRowOf,
  withSpan,
  workerTrigger,
  type Span,
} from "../src/web/ops/agents";
import { checkersHealth, targetsHealth, worstOf } from "../src/web/ops/environments";
import { isDeployWorkflow, mayDeploy } from "../src/web/ops/kinds";
import { linearTickets, ticketIdFor } from "../src/web/ops/linear-tickets";
import { LAST_LINES_MS } from "../src/web/ops/agent-log";
import { emptyOpsMemory } from "../src/web/ops/memory";
import { opsPort, type OpsPort, type TaggedObjects } from "../src/web/ops/port";
import { productionSummary } from "../src/web/ops/provide";
import { iosDeliveryOf } from "../src/web/ops/releases";
import { RERUN_LEASE_MS, RERUN_MARGIN_MS, RERUN_WORDS, holdsRerunLease, takeRerunLease } from "../src/web/ops/rerun";
import { ciStatusOf, commitOfTag, logTail, parseRunnerId, repoNames, summaryOf, ticketKeysIn } from "../src/web/ops/words";
import { NOW, RUN_KEY, checkedKey, http, httpEvent, noted, setup, unfaked, type World } from "./world";

/**
 * Runners, Releases and Environments: what each endpoint reads, what it makes of it,
 * and how it stands when a source does not answer. GitHub, AWS and Linear are all fakes.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const session = () => signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600 }, RUN_KEY);

const SHA = { a: "a".repeat(40), b: "b".repeat(40), c: "c".repeat(40), d: "d".repeat(40), e: "e".repeat(40) };

// --- The fake world ---------------------------------------------------------------------

interface OpsWorld {
  /** Each repository's Actions runs, by name. */
  runs: Record<string, WorkflowRun[]>;
  workflows: Record<string, Workflow[]>;
  /** One workflow's runs, by "<name>/<workflow id>". */
  workflowRuns: Record<string, WorkflowRun[]>;
  /** A run attempt's jobs, by "<name>/<run id>/<attempt>". */
  jobs: Record<string, WorkflowJob[]>;
  /** Run attempts with more jobs than a read gives, by "<name>/<run id>/<attempt>". */
  moreJobs: Set<string>;
  /** One workflow's runs come back in the order given, not newest first, by "<name>/<workflow id>". */
  listedAsGiven: Set<string>;
  logs: Record<number, string>;
  timings: Record<number, number>;
  pulls: Record<string, ShippedPull[]>;
  heads: Record<string, string>;
  api: ApiService | null;
  targets: TargetCounts | null;
  checkers: { api?: CheckerCounts; web?: CheckerCounts };
  uptime: { api?: UptimeRead; web?: UptimeRead };
  amplify: AmplifyJob[] | null;
  /** The worker's log group. */
  lines: LogLine[];
  /** The log searches asked for, in order, each with the token it went on from. */
  searched: { pattern: string; since: number; until: number | undefined; token?: string }[];
  /**
   * How far one search reads from where it begins: its span's start, or where the search before
   * it stopped. Null: to its span's end. A time: up to there, where it stops at its limit and
   * gives a token to go on from, as CloudWatch's nextToken. -Infinity: it stops where it began,
   * as CloudWatch's empty pages.
   */
  stopsAt: ((since: number, until: number | undefined, from: number) => number | null) | null;
  /** How long one search takes, by where it begins: the clock moves on by it, when it is faked. */
  costMs: ((from: number) => number) | null;
  /** Repositories with more runs in the 30 days than a read gives. */
  more: Set<string>;
  /** Runs after each call to GitHub's Actions, by what was asked: for what happens in between. */
  afterCall: ((what: string) => void) | null;
  /**
   * What fails: "actions <name>", "workflow runs <name>", "pulls <name>", "production",
   * "api service", "checkers <api|web>", "logs", "rerun", "tickets".
   */
  failing: Set<string>;
  /** The tickets made, as asked. */
  made: { id: string; teamKey: string; title: string; description: string }[];
  /** Tickets that exist, by their own id. */
  tickets: Map<string, { key: string; url: string }>;
}

const blankOps = (): OpsWorld => ({
  runs: {},
  workflows: {},
  workflowRuns: {},
  jobs: {},
  moreJobs: new Set(),
  listedAsGiven: new Set(),
  logs: {},
  timings: {},
  pulls: {},
  heads: {},
  api: null,
  targets: null,
  checkers: {},
  uptime: {},
  amplify: null,
  lines: [],
  searched: [],
  stopsAt: null,
  costMs: null,
  more: new Set(),
  afterCall: null,
  failing: new Set(),
  made: [],
  tickets: new Map(),
});

const jsonOf = (message: string): Record<string, unknown> | null => {
  try {
    return JSON.parse(message) as Record<string, unknown>;
  } catch {
    return null;
  }
};

/** What CloudWatch's filter would let through, for the three patterns the area uses. */
function fits(pattern: string, message: string): boolean {
  if (pattern === START_PATTERN) return message.includes(", branch ") || message.includes(": planning ");
  if (pattern === EVENT_PATTERN) return jsonOf(message)?.kind === "end" || jsonOf(message)?.seq === 1 || jsonOf(message)?.seq === 2;
  if (pattern === CHECKS_PATTERN) return jsonOf(message)?.phase === 4;
  throw new Error(`no such pattern in this test: ${pattern}`);
}

/**
 * The bucket's conditional reads and writes, over the settings the store keeps: a setting's
 * version, its ETag, is its JSON.
 */
function taggedOver(saved: Record<string, unknown>): TaggedObjects {
  const nameOf = (key: string) => /^config\/(\w+)\.json$/.exec(checkedKey(key))?.[1] ?? key;
  const tagOf = (value: unknown) => JSON.stringify(value);
  return {
    getJsonTagged: async (key) => {
      const value = saved[nameOf(key)];
      return value === undefined ? null : { value: structuredClone(value), etag: tagOf(value) };
    },
    putJsonIf: async (key, value, condition) => {
      const there = saved[nameOf(key)];
      const holds = "ifNoneMatch" in condition ? there === undefined : there !== undefined && tagOf(there) === condition.ifMatch;
      // As the store does: a write S3 turns down counts as done when the key holds what was written.
      if (!holds) return there !== undefined && tagOf(there) === tagOf(value) ? tagOf(there) : null;
      saved[nameOf(key)] = structuredClone(value);
      return tagOf(value);
    },
  };
}

function opsFake(
  o: OpsWorld,
  calls: string[],
  options: { production?: boolean; logs?: boolean },
  saved: Record<string, unknown>,
): OpsPort {
  const fail = (what: string) => {
    if (o.failing.has(what)) throw new Error(`${what} is down`);
  };
  const runOf = (name: string, id: number) =>
    [...(o.runs[name] ?? []), ...Object.entries(o.workflowRuns).flatMap(([key, runs]) => (key.startsWith(`${name}/`) ? runs : []))].find(
      (run) => run.id === id,
    ) ?? null;
  return {
    memory: emptyOpsMemory(),
    actions: (token, _owner, name) => ({
      runs: async (since, maxPages) => {
        calls.push(`runs ${name} ${maxPages ?? "all"} with ${token}`);
        fail(`actions ${name}`);
        // Newest first, 100 to a page, five pages unless fewer are asked for.
        const all = (o.runs[name] ?? [])
          .filter((run) => Date.parse(run.createdAt) >= since)
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        const read = all.slice(0, (maxPages ?? 5) * 100);
        return { runs: read, more: o.more.has(name) || all.length > read.length };
      },
      workflows: async () => {
        fail(`actions ${name}`);
        return o.workflows[name] ?? [];
      },
      workflowRuns: async (workflowId, count, branch) => {
        calls.push(`workflow runs ${name} ${workflowId}${branch === undefined ? "" : ` on ${branch}`}`);
        fail(`actions ${name}`);
        fail(`workflow runs ${name}`);
        const known = new Map<number, WorkflowRun>();
        for (const one of [...(o.workflowRuns[`${name}/${workflowId}`] ?? []), ...(o.runs[name] ?? [])]) {
          if (one.workflowId === workflowId && (branch === undefined || one.branch === branch)) known.set(one.id, one);
        }
        const given = o.listedAsGiven.has(`${name}/${workflowId}`);
        const listed = given ? [...known.values()] : [...known.values()].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        const answer = listed.slice(0, count ?? 20);
        o.afterCall?.(`workflow runs ${name} ${workflowId}`);
        return answer;
      },
      unfinishedRuns: async (workflowId) => {
        calls.push(`unfinished runs ${name} ${workflowId}`);
        fail(`actions ${name}`);
        fail(`workflow runs ${name}`);
        const known = new Map<number, WorkflowRun>();
        for (const one of [...(o.workflowRuns[`${name}/${workflowId}`] ?? []), ...(o.runs[name] ?? [])]) {
          if (one.workflowId === workflowId && one.status !== "completed") known.set(one.id, one);
        }
        o.afterCall?.(`unfinished runs ${name} ${workflowId}`);
        return [...known.values()];
      },
      run: async (id) => {
        fail(`actions ${name}`);
        return runOf(name, id);
      },
      jobs: async (runId, attempt) => {
        calls.push(`jobs ${name} ${runId}`);
        fail(`actions ${name}`);
        const key = `${name}/${runId}/${attempt}`;
        return { jobs: o.jobs[key] ?? [], more: o.moreJobs.has(key) };
      },
      durationSeconds: async (runId) => {
        calls.push(`timing ${name} ${runId}`);
        return o.timings[runId] ?? null;
      },
      jobLog: async (jobId) => {
        calls.push(`log ${jobId} with ${token}`);
        return o.logs[jobId] ?? null;
      },
      jobLogPieces: async (jobId) => {
        calls.push(`whole log ${jobId} with ${token}`);
        if (o.failing.has(`log ${jobId}`)) throw new Error(`log ${jobId} is down`);
        const log = o.logs[jobId];
        if (log === undefined) return null;
        // In pieces that fall anywhere, as they come from GitHub's storage: inside a line, inside a character's code.
        return (async function* () {
          for (let at = 0; at < log.length; at += 7) yield log.slice(at, at + 7);
        })();
      },
      rerunJob: async (jobId) => {
        calls.push(`rerun ${name} job ${jobId} with ${token}`);
        fail("rerun");
        // GitHub queues the run again as its next attempt, with the job waiting to run.
        const [key, jobs] = Object.entries(o.jobs).find(
          ([at, list]) => at.startsWith(`${name}/`) && list.some((one) => one.id === jobId),
        ) ?? ["", []];
        const [, runId, attempt] = key.split("/");
        o.jobs[`${name}/${runId}/${Number(attempt) + 1}`] = jobs.map((one) =>
          one.id === jobId ? { ...one, status: "queued", conclusion: null } : one,
        );
        const again = (one: WorkflowRun) =>
          String(one.id) === runId ? { ...one, status: "queued", conclusion: null, runAttempt: one.runAttempt + 1 } : one;
        if (o.runs[name]) o.runs[name] = o.runs[name].map(again);
        for (const key of Object.keys(o.workflowRuns)) {
          if (key.startsWith(`${name}/`)) o.workflowRuns[key] = o.workflowRuns[key]!.map(again);
        }
      },
    }),
    shipped: (token, _owner, name) => ({
      mergedPulls: async (since) => {
        calls.push(`pulls ${name} with ${token}`);
        fail(`pulls ${name}`);
        return { pulls: (o.pulls[name] ?? []).filter((pull) => Date.parse(pull.mergedAt) >= since), more: false };
      },
      headSha: async (branch) => {
        calls.push(`head ${name} ${branch} with ${token}`);
        return o.heads[name] ?? null;
      },
    }),
    production:
      options.production === false
        ? null
        : {
            apiService: async () => (fail("production"), fail("api service"), o.api),
            apiTargets: async () => (fail("production"), o.targets),
            checkersNow: async (which) => (fail("production"), fail(`checkers ${which}`), o.checkers[which] ?? null),
            uptime: async (which) => (fail("production"), o.uptime[which] ?? null),
            amplifyJobs: async () => (fail("production"), o.amplify),
          },
    writes: taggedOver(saved),
    workerLogs:
      options.logs === false
        ? null
        : {
            search: async ({ pattern, since, until, streams, startToken }) => {
              calls.push(`logs ${pattern}${streams ? ` in ${streams.join(",")}` : ""}`);
              o.searched.push({ pattern, since, until, token: startToken });
              fail("logs");
              const from = startToken === undefined ? since : Number(startToken.slice("at ".length));
              if (o.costMs) vi.setSystemTime(Date.now() + o.costMs(from));
              const stop = o.stopsAt?.(since, until, from) ?? null;
              const complete = stop === null || (until !== undefined && stop >= until);
              const to = complete ? (until ?? Infinity) : Math.max(from, stop ?? from);
              const lines = o.lines
                .filter(
                  (line) =>
                    line.at >= from &&
                    (complete ? line.at <= to : line.at < to) &&
                    (!streams || streams.includes(line.stream)) &&
                    fits(pattern, line.message),
                )
                .sort((a, b) => a.at - b.at);
              return complete ? { lines, complete, nextToken: null } : { lines, complete, nextToken: `at ${to}` };
            },
          },
    tickets: {
      create: async (input) => {
        o.made.push(input);
        fail("tickets");
        const there = o.tickets.get(input.id);
        if (there) return { ...there, made: false };
        const key = `ENG-${900 + o.tickets.size}`;
        const ticket = { key, url: `https://linear.app/acme/issue/${key}` };
        o.tickets.set(input.id, ticket);
        return { ...ticket, made: true };
      },
    },
  };
}

/** The repositories' files, for the checks: only the mobile app runs anything on pull requests. */
const FILES: World["files"] = {
  "api": { ".github/workflows/ecs-deployment.yaml": "on:\n  push:\n    branches: [main]\n", "src/app.ts": "" },
  app: { ".github/workflows/test.yml": "on: [push, pull_request]\n", "src/app.test.tsx": "" },
  site: { "src/index.ts": "" },
};

function opsWorld(o: Partial<OpsWorld> = {}, change: Partial<World> = {}, options: { production?: boolean; logs?: boolean } = {}) {
  const t = setup({ web: WEB_ON, person: null, files: FILES, ...change });
  const ops = { ...blankOps(), ...o };
  const calls: string[] = [];
  t.deps.ui.ops = opsFake(ops, calls, options, t.config.saved);
  // Production's addresses, as the install sets them (PROD_API_HOST, PROD_WEB_HOST).
  t.deps.env = { ...t.deps.env, ui: { ...t.deps.env.ui, prodApiHost: "api.example.com", prodWebHost: "example.com" } };
  const call = async (method: "GET" | "POST", path: string, body?: unknown) => {
    const text = body === undefined ? "" : JSON.stringify(body);
    const response = await http(
      httpEvent(method, path, text, {
        origin: ORIGIN,
        authorization: `Bearer ${session()}`,
        ...(text ? { "content-type": "application/json" } : {}),
      }),
      t.deps,
    );
    return { status: response.statusCode, body: JSON.parse(response.body) as Record<string, unknown> & any };
  };
  return {
    ...t,
    ops,
    calls,
    get: (path: string) => call("GET", path),
    post: (path: string, body: unknown) => call("POST", path, body),
    /** Moves the clock on. */
    later: (ms: number) => {
      const at = t.deps.now() + ms;
      t.deps.now = () => at;
    },
  };
}

const run = (change: Partial<WorkflowRun> & { id: number }): WorkflowRun => ({
  workflowId: 7,
  name: "Test",
  path: ".github/workflows/test.yml",
  event: "pull_request",
  branch: "feature",
  sha: SHA.a,
  status: "completed",
  conclusion: "success",
  runNumber: 1,
  runAttempt: 1,
  createdAt: ago(HOUR),
  startedAt: change.createdAt ?? ago(HOUR),
  updatedAt: new Date(Date.parse(change.createdAt ?? ago(HOUR)) + 2 * MINUTE).toISOString(),
  url: `https://github.com/acme/app/actions/runs/${change.id}`,
  title: "A change",
  commitAt: null,
  pulls: [],
  ...change,
});

/** A step as a test gives it: its name, number and conclusion, the rest as GitHub says of a step that ran. */
type StepGiven = Pick<WorkflowStep, "name" | "number" | "conclusion"> & Partial<WorkflowStep>;

const job = (
  id: number,
  name: string,
  conclusion: string | null,
  steps: StepGiven[] = [],
  change: Partial<WorkflowJob> = {},
): WorkflowJob => ({
  id,
  name,
  status: conclusion === null ? "in_progress" : "completed",
  conclusion,
  startedAt: null,
  completedAt: null,
  url: null,
  steps: steps.map((step) => ({
    status: step.conclusion === null ? "in_progress" : "completed",
    startedAt: null,
    completedAt: null,
    ...step,
  })),
  ...change,
});

const TASK = "a1b2c3d4e5f60718293a4b5c6d7e8f90";
const STREAM = `run/worker/${TASK}`;
const RUN_ID = "0123456789ab";

const eventLine = (event: Partial<RunEvent> & Pick<RunEvent, "seq" | "kind" | "title">) =>
  JSON.stringify({ v: 1, ts: ago(HOUR), runId: RUN_ID, phase: 0, doing: "", ...event });

/** The mobile app's runs: a failure fixed by a later run, a failure that stands, one running, one old. */
const MOBILE_RUNS = [
  run({ id: 304, event: "push", branch: "main", status: "in_progress", conclusion: null, createdAt: ago(5 * MINUTE) }),
  run({ id: 303, branch: "ENG-500-rate", conclusion: "failure", createdAt: ago(30 * MINUTE) }),
  run({ id: 302, branch: "autopilot/eng-611-project-hub", conclusion: "success", createdAt: ago(2 * HOUR) }),
  run({ id: 301, branch: "autopilot/eng-611-project-hub", conclusion: "failure", createdAt: ago(3 * HOUR) }),
  // GitHub touched it again much later: its own times do not say how long it took.
  run({ id: 305, conclusion: "success", createdAt: ago(20 * DAY), updatedAt: ago(DAY) }),
];

const BACKEND_RUNS = [
  run({
    id: 201,
    name: "ECS Backend Deployment",
    path: ".github/workflows/ecs-deployment.yaml",
    workflowId: 11,
    event: "push",
    branch: "main",
    createdAt: ago(4 * HOUR),
  }),
];

/** Autopilot's worker for ENG-611: it opened the pull request, then fixed the checks once. */
const AGENT_LINES: LogLine[] = [
  {
    stream: STREAM,
    at: NOW - 4 * HOUR,
    message: `04:00:00 Run ${RUN_ID}: ENG-611 in acme/app, branch autopilot/eng-611-project-hub`,
  },
  {
    stream: STREAM,
    at: NOW - 170 * MINUTE,
    message: eventLine({ seq: 30, phase: 4, kind: "run", title: "CI checks failed", meta: "test" }),
  },
  {
    stream: STREAM,
    at: NOW - 169 * MINUTE,
    message: eventLine({ seq: 31, phase: 4, kind: "run", title: "Claude Code is fixing the failed checks", meta: "fix 1 of 2" }),
  },
  {
    stream: STREAM,
    at: NOW - 168 * MINUTE,
    message: eventLine({ seq: 32, phase: 4, kind: "note", title: "Claude", note: "Looking at the failing test." }),
  },
  {
    stream: STREAM,
    at: NOW - 160 * MINUTE,
    message: eventLine({
      seq: 33,
      phase: 4,
      kind: "note",
      title: "Claude",
      note: "The snapshot still had the old title. I updated the snapshot.",
    }),
  },
  {
    stream: STREAM,
    at: NOW - 150 * MINUTE,
    message: eventLine({ seq: 34, phase: 4, kind: "run", title: "Pushed fix 1 of 2", meta: SHA.b.slice(0, 7) }),
  },
  {
    stream: STREAM,
    at: NOW - 120 * MINUTE,
    message: eventLine({
      seq: 35,
      phase: 6,
      kind: "end",
      title: "Opened a pull request",
      status: "done",
      ts: ago(120 * MINUTE),
      pr: "https://github.com/acme/app/pull/45",
    }),
  },
];

const RUNNING_TASK = "b".repeat(32);
const RUNNING_LINES: LogLine[] = [
  {
    stream: `run/worker/${RUNNING_TASK}`,
    at: NOW - 10 * MINUTE,
    message: `07:50:00 Run ${"f".repeat(12)}: planning ENG-700 over api, site`,
  },
];

function runnersWorld(o: Partial<OpsWorld> = {}, change: Partial<World> = {}, options = {}) {
  return opsWorld(
    {
      runs: { app: MOBILE_RUNS, "api": BACKEND_RUNS },
      timings: { 305: 95 },
      lines: [...AGENT_LINES, ...RUNNING_LINES],
      jobs: {
        "app/301/1": [
          job(9101, "test", "failure", [
            { name: "Install", number: 1, conclusion: "success" },
            { name: "Run tests", number: 2, conclusion: "failure" },
          ]),
          job(9102, "lint", "success"),
        ],
        "app/303/1": [job(9301, "test", "failure"), job(9302, "lint", "success")],
        "app/304/1": [job(9401, "test", null)],
      },
      logs: {
        9101: [
          "2026-12-05T10:00:00.1234567Z ##[group]Run pnpm test",
          "2026-12-05T10:00:01.0000000Z FAIL src/app.test.tsx > shows the title",
          "2026-12-05T10:00:02.0000000Z Authorization: Bearer ghs_abcdefghijklmnopqrstuvwxyz0123456789",
          "2026-12-05T10:00:03.0000000Z ##[error]Process completed with exit code 1.",
          "2026-12-05T10:00:04.0000000Z Post job cleanup.",
        ].join("\n"),
      },
      ...o,
    },
    {
      running: 1,
      recentTasks: [{ taskId: RUNNING_TASK, lastStatus: "RUNNING", createdAt: ago(11 * MINUTE) }],
      ...change,
    },
    options,
  );
}

// --- Runners ----------------------------------------------------------------------------

describe("Runners", () => {
  it("says where a worker ran: Fargate on AWS, else the install's runtime", () => {
    expect(workerTrigger(undefined)).toBe("Fargate");
    expect(workerTrigger("aws")).toBe("Fargate");
    expect(workerTrigger("docker")).toBe("Docker");
    expect(workerTrigger("kubernetes")).toBe("Kubernetes");
    const task = { taskId: "t1", lastStatus: "RUNNING", createdAt: "2026-12-15T08:00:00.000Z", startedBy: "autopilot/eng-611" };
    expect(startingRowOf(task, workerTrigger("kubernetes"))).toMatchObject({ trigger: "Kubernetes", status: "running", ticketKey: "ENG-611" });
    expect(startingRowOf(task)).toMatchObject({ trigger: "Fargate" });
  });

  it("lists Actions runs and Autopilot's workers together, newest first", async () => {
    const t = runnersWorld();
    const { status, body } = await t.get("/api/runners");
    expect(status).toBe(200);
    expect(body.runs.map((row: { id: string }) => row.id)).toEqual([
      "gh-mobile-304",
      `agent-${RUNNING_TASK}`,
      "gh-mobile-303",
      "gh-mobile-302",
      "gh-mobile-301",
      "gh-backend-201",
      `agent-${TASK}`,
      "gh-mobile-305",
    ]);
    const byId = Object.fromEntries(body.runs.map((row: { id: string }) => [row.id, row]));
    expect(byId["gh-mobile-301"]).toEqual({
      id: "gh-mobile-301",
      kind: "actions",
      title: "Test",
      repo: "mobile",
      trigger: "pull request",
      branch: "autopilot/eng-611-project-hub",
      status: "fixed",
      durationSeconds: 120,
      startedAt: ago(3 * HOUR),
      url: "https://github.com/acme/app/actions/runs/301",
      flaky: false,
      ticketKey: "ENG-611",
    });
    expect(byId["gh-mobile-303"].status).toBe("failed");
    expect(byId["gh-mobile-304"]).toMatchObject({ status: "running", durationSeconds: null, trigger: "push to main" });
    expect(byId["gh-mobile-305"].durationSeconds).toBe(95);
    expect(byId["gh-backend-201"]).toMatchObject({ title: "ECS Backend Deployment", status: "passed" });
    expect(byId[`agent-${TASK}`]).toEqual({
      id: `agent-${TASK}`,
      kind: "agent",
      title: "ENG-611",
      repo: "mobile",
      trigger: "Fargate",
      branch: "autopilot/eng-611-project-hub",
      status: "passed",
      durationSeconds: 2 * 3600,
      startedAt: ago(4 * HOUR),
      url: "https://github.com/acme/app/pull/45",
      flaky: false,
      ticketKey: "ENG-611",
    });
    expect(byId[`agent-${RUNNING_TASK}`]).toMatchObject({
      title: "Planning ENG-700",
      status: "running",
      repo: null,
      branch: null,
    });
    // Only the run whose times could not say was timed by GitHub.
    expect(t.calls.filter((one) => one.startsWith("timing"))).toEqual(["timing app 305"]);
  });

  it("gives the agents' total as Settings' runs at once, and null for no limit", async () => {
    const t = runnersWorld();
    delete t.config.saved["runs-at-once"];
    expect((await t.get("/api/runners")).body.agentsActive).toEqual({ used: 1, total: null });
  });

  it("counts what the tiles show and names the repositories without checks on pull requests", async () => {
    const { body } = await runnersWorld().get("/api/runners");
    expect(body).toMatchObject({
      agentsActive: { used: 1, total: 2 },
      ciRunning: 1,
      failed24h: 2,
      passRate30d: 50,
      passRateRuns: 4,
      withoutChecks: ["backend", "web"],
      checkTickets: [],
      more: false,
      failedId: "gh-mobile-303",
    });
    expect(body.sources.actions).toEqual({ at: ago(0), failed: false, off: false });
    expect(body.sources.agents).toEqual({ at: ago(0), failed: false, off: false });
    // The rate's runs by repository add up to the rate's own count, most failed first.
    const repos = body.passRateRepos as { repo: string; passed: number; failed: number }[];
    expect(repos.reduce((sum, one) => sum + one.passed + one.failed, 0)).toBe(4);
    expect(repos.reduce((sum, one) => sum + one.passed, 0)).toBe(2);
    expect([...repos].sort((a, b) => b.failed - a.failed)).toEqual(repos);
    // Only the mobile app runs checks on pull requests: 301 (fixed since) and 303 failed, 302 and 305 passed.
    expect(repos).toEqual([{ repo: "mobile", passed: 2, failed: 2 }]);
  });

  it("reads the newest page only between full reads, and keeps the last answer when GitHub fails", async () => {
    const t = runnersWorld();
    await t.get("/api/runners");
    t.later(MINUTE);
    t.ops.failing.add("actions app");
    const { status, body } = await t.get("/api/runners");
    expect(status).toBe(200);
    expect(body.runs.some((row: { id: string }) => row.id === "gh-mobile-303")).toBe(true);
    expect(body.sources.actions).toEqual({ at: ago(0), failed: true, off: false });
    expect(t.calls.filter((one) => one.startsWith("runs app"))).toEqual([
      "runs app all with token-actions",
      "runs app 1 with token-actions",
    ]);
    expect(noted(t.deps).some((line) => line.includes("app: Actions runs could not be read"))).toBe(true);
  });

  it("searches the worker's log only since the last search", async () => {
    const t = runnersWorld();
    await t.get("/api/runners");
    t.later(MINUTE);
    t.ops.lines.push({
      stream: `run/worker/${"c".repeat(32)}`,
      at: NOW + 30_000,
      message: eventLine({ seq: 9, kind: "end", title: "Could not finish this run", status: "failed", ts: ago(-30_000) }),
    });
    const { body } = await t.get("/api/runners");
    expect(body.runs.find((row: { id: string }) => row.id === `agent-${"c".repeat(32)}`)).toMatchObject({
      status: "failed",
      title: "Agent worker",
    });
    expect(body.runs.filter((row: { kind: string }) => row.kind === "agent")).toHaveLength(3);
  });

  it("names a worker that has no ticket by what it did, and says how long each took", async () => {
    const [DRAFT, REVIEW, FIGMA, MCP, LOST, EXPLAIN] = ["4", "5", "6", "7", "8", "9"].map((digit) => digit.repeat(32)) as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    const line = (task: string, before: number, event: Parameters<typeof eventLine>[0]) => ({
      stream: `run/worker/${task}`,
      at: NOW - before,
      message: eventLine({ ts: ago(before), ...event }),
    });
    const t = runnersWorld(
      {
        lines: [
          ...AGENT_LINES,
          line(DRAFT, 30 * MINUTE, { seq: 1, kind: "run", title: "Drafting the ticket" }),
          line(DRAFT, 28 * MINUTE, { seq: 6, kind: "end", title: "The draft is ready", status: "done", draft: true }),
          line(REVIEW, 20 * MINUTE, { seq: 1, phase: 5, kind: "run", title: "Reading the pull request" }),
          line(REVIEW, 20 * MINUTE - 1_000, {
            seq: 2,
            phase: 5,
            kind: "run",
            title: "Asked Codex to review pull request #12",
            meta: "acme/api",
          }),
          line(REVIEW, 15 * MINUTE, {
            seq: 4,
            phase: 5,
            kind: "end",
            title: "Reviewed pull request #12",
            status: "done",
            pr: "https://github.com/acme/api/pull/12",
          }),
          line(EXPLAIN, 18 * MINUTE, { seq: 1, phase: 5, kind: "run", title: "Explaining the fix" }),
          line(EXPLAIN, 18 * MINUTE - 1_000, {
            seq: 2,
            phase: 5,
            kind: "run",
            title: "Explaining pull request #31",
            meta: "acme/site",
          }),
          line(EXPLAIN, 14 * MINUTE, {
            seq: 5,
            phase: 5,
            kind: "end",
            title: "Explained pull request #31",
            status: "done",
            pr: "https://github.com/acme/site/pull/31",
          }),
          line(FIGMA, 12 * MINUTE, { seq: 1, kind: "run", title: "Started the test" }),
          line(FIGMA, 12 * MINUTE - 2_000, { seq: 2, kind: "run", title: "Connecting to Figma", meta: "api.figma.com" }),
          line(FIGMA, 12 * MINUTE - 5_000, { seq: 3, kind: "end", title: "The server works headless", status: "done" }),
          line(MCP, 9 * MINUTE, { seq: 1, kind: "run", title: "Started the test" }),
          line(MCP, 9 * MINUTE - 1_000, { seq: 2, kind: "end", title: "The test failed", status: "failed", bad: true }),
          // It printed no end, and ECS says it stopped: its time is ECS's.
          line(LOST, 50 * MINUTE, { seq: 1, kind: "run", title: "Drafting the ticket" }),
        ],
      },
      { recentTasks: [{ taskId: LOST, lastStatus: "STOPPED", createdAt: ago(51 * MINUTE), stoppedAt: ago(45 * MINUTE) }] },
    );
    const { body } = await t.get("/api/runners");
    const row = (task: string) => body.runs.find((one: { id: string }) => one.id === `agent-${task}`);
    expect(row(DRAFT)).toMatchObject({ title: "Drafting tickets", repo: null, status: "passed", startedAt: ago(30 * MINUTE), durationSeconds: 120 });
    expect(row(REVIEW)).toMatchObject({
      title: "Reviewing PR #12",
      repo: "backend",
      status: "passed",
      durationSeconds: 300,
      url: "https://github.com/acme/api/pull/12",
    });
    expect(row(EXPLAIN)).toMatchObject({
      title: "Explaining PR #31",
      repo: "web",
      status: "passed",
      durationSeconds: 240,
      url: "https://github.com/acme/site/pull/31",
    });
    expect(row(FIGMA)).toMatchObject({ title: "Figma test", status: "passed", durationSeconds: 5 });
    expect(row(MCP)).toMatchObject({ title: "MCP test", status: "failed", durationSeconds: 1 });
    expect(row(LOST)).toMatchObject({ title: "Drafting tickets", status: "unknown", durationSeconds: 300 });
    expect(row(TASK)).toMatchObject({ title: "ENG-611", durationSeconds: 2 * 3600 });
  });

  it("names Security's two tasks: the repository a scan reads, and the gathering of the data", async () => {
    const [SCAN, STARTING, DATA] = ["a", "b", "d"].map((digit) => digit.repeat(32)) as [string, string, string];
    const line = (task: string, before: number, event: Parameters<typeof eventLine>[0]) => ({
      stream: `run/worker/${task}`,
      at: NOW - before,
      message: eventLine({ ts: ago(before), ...event }),
    });
    const t = runnersWorld({
      lines: [
        ...AGENT_LINES,
        // Any repository the GitHub App sees, not one of Autopilot's own.
        line(SCAN, 20 * MINUTE, { seq: 1, kind: "run", title: SCAN_TITLE }),
        line(SCAN, 20 * MINUTE - 1_000, { seq: 2, kind: "run", title: scanTitle("another-org/any.repo") }),
        line(SCAN, 14 * MINUTE, { seq: 9, kind: "end", title: "Scanned another-org/any.repo", status: "done" }),
        // It has not read its input yet.
        line(STARTING, 2 * MINUTE, { seq: 1, kind: "run", title: SCAN_TITLE }),
        line(DATA, 12 * MINUTE, { seq: 1, kind: "run", title: ADVISORIES_TITLE }),
        line(DATA, 4 * MINUTE, { seq: 7, kind: "end", title: "Gathered the vulnerability data", status: "done" }),
      ],
    });
    const { body } = await t.get("/api/runners");
    const row = (task: string) => body.runs.find((one: { id: string }) => one.id === `agent-${task}`);
    expect(row(SCAN)).toMatchObject({ title: "Scanning another-org/any.repo", repo: null, status: "passed", durationSeconds: 360 });
    expect(row(STARTING)).toMatchObject({ title: "Security scan" });
    expect(row(DATA)).toMatchObject({ title: "Vulnerability data", status: "passed", durationSeconds: 480 });
  });

  it("says the workers are not set up while there is no log group, and still lists the Actions runs", async () => {
    const { body } = await runnersWorld({}, {}, { logs: false }).get("/api/runners");
    expect(body.sources.agents).toEqual({ at: null, failed: false, off: true });
    expect(body.runs.filter((row: { kind: string }) => row.kind === "agent").map((row: { id: string }) => row.id)).toEqual([
      `agent-${RUNNING_TASK}`,
    ]);
    expect(body.runs.some((row: { id: string }) => row.id === "gh-mobile-303")).toBe(true);
  });

  it("gives no count unless every repository's runs were read, and opens the newest failure", async () => {
    // The backend's failure is older than the mobile app's, and the backend comes first.
    const older = run({ id: 202, branch: "fix-x", conclusion: "failure", createdAt: ago(2 * HOUR) });
    const t = runnersWorld({ runs: { app: MOBILE_RUNS, "api": [older, ...BACKEND_RUNS] } });
    expect((await t.get("/api/runners")).body.failedId).toBe("gh-mobile-303");

    const part = runnersWorld({ failing: new Set(["actions api"]) });
    const { body } = await part.get("/api/runners");
    expect(body).toMatchObject({ ciRunning: null, failed24h: null, passRate30d: null, passRateRuns: 0, passRateRepos: [], failedId: "gh-mobile-303" });
    expect(body.runs.some((row: { id: string }) => row.id === "gh-mobile-303")).toBe(true);
    // The repositories that answered say how old the list is; the one that did not makes it failed.
    expect(body.sources.actions).toEqual({ at: ago(0), failed: true, off: false });
  });

  it("keeps each worker's first start line: a line its run prints later cannot rename it", async () => {
    const copy = (at: number) => ({
      stream: STREAM,
      at,
      message: `05:00:00 Run ${"e".repeat(12)}: ENG-999 in acme/api, branch main`,
    });
    const same = await runnersWorld({ lines: [...AGENT_LINES, copy(NOW - 3 * HOUR)] }).get("/api/runners");
    const worker = (body: { runs: { id: string }[] }) => body.runs.find((row) => row.id === `agent-${TASK}`);
    expect(worker(same.body)).toMatchObject({ title: "ENG-611", repo: "mobile", branch: "autopilot/eng-611-project-hub" });

    // A day apart, and read after its own line: the newest day's first search stops before the
    // copy, the day before finds the worker's own line, and the next read goes on and finds the copy.
    const lines = [{ ...AGENT_LINES[0]!, at: NOW - 25 * HOUR }, copy(NOW - 3 * HOUR), ...AGENT_LINES.slice(1)];
    const t = runnersWorld({ lines, stopsAt: (since, _until, from) => (since === NOW - DAY && from === since ? NOW - 5 * HOUR : null) });
    await t.get("/api/runners");
    t.later(MINUTE);
    const apart = await t.get("/api/runners");
    expect(t.ops.searched).toContainEqual({ pattern: START_PATTERN, since: NOW - DAY, until: NOW, token: `at ${NOW - 5 * HOUR}` });
    expect(worker(apart.body)).toMatchObject({
      title: "ENG-611",
      repo: "mobile",
      branch: "autopilot/eng-611-project-hub",
      startedAt: ago(25 * HOUR),
    });
  });

  it("reads what a worker works on from its first event and its end, and an older one's from its start line", async () => {
    const CODING = "1".repeat(32);
    const PLANNING = "2".repeat(32);
    const ENDED = "3".repeat(32);
    const names = { ticket: "ENG-712", repo: "acme/site", branch: "autopilot/eng-712-invite-form" };
    const at = (stream: string, before: number, event: Parameters<typeof eventLine>[0]) => ({
      stream: `run/worker/${stream}`,
      at: NOW - before,
      message: eventLine({ ts: ago(before), ...event }),
    });
    const lines: LogLine[] = [
      ...AGENT_LINES,
      ...RUNNING_LINES,
      // An older worker's first event names nothing: its start line still says what it was.
      { ...at(TASK, 4 * HOUR + 1_000, { seq: 1, kind: "run", title: "Reading the ticket" }), stream: STREAM },
      // No start line: the first event names the run, and the end names it again.
      at(CODING, 90 * MINUTE, { seq: 1, kind: "run", title: "Reading the ticket", ...names }),
      at(CODING, 30 * MINUTE, {
        seq: 20,
        phase: 5,
        kind: "end",
        title: "Opened a pull request",
        status: "done",
        pr: "https://github.com/acme/site/pull/9",
        ...names,
      }),
      // A planning run names its ticket only.
      at(PLANNING, 5 * MINUTE, { seq: 1, kind: "run", title: "Reading the ticket", ticket: "ENG-713" }),
      // Only its end is found, and it still says what it was.
      at(ENDED, 50 * MINUTE, { seq: 9, kind: "end", title: "Could not finish this run", status: "failed", ...names, ticket: "ENG-714" }),
    ];
    const { body } = await runnersWorld({ lines }).get("/api/runners");
    const row = (task: string) => body.runs.find((one: { id: string }) => one.id === `agent-${task}`);
    expect(row(CODING)).toMatchObject({
      title: "ENG-712",
      ticketKey: "ENG-712",
      repo: "web",
      branch: "autopilot/eng-712-invite-form",
      status: "passed",
      startedAt: ago(90 * MINUTE),
      durationSeconds: 3600,
    });
    expect(row(PLANNING)).toMatchObject({ title: "Planning ENG-713", ticketKey: "ENG-713", repo: null, branch: null });
    expect(row(ENDED)).toMatchObject({ title: "ENG-714", repo: "web", branch: names.branch, status: "failed" });
    // It began with its first event, a second before its start line named it.
    expect(row(TASK)).toMatchObject({
      title: "ENG-611",
      repo: "mobile",
      branch: "autopilot/eng-611-project-hub",
      startedAt: ago(4 * HOUR + 1_000),
    });
  });

  it("searches the newest day first, and says the list is partial until every day is searched", async () => {
    const OLD = "d".repeat(32);
    const old: LogLine = {
      stream: `run/worker/${OLD}`,
      at: NOW - 10 * DAY,
      message: eventLine({ seq: 5, kind: "end", title: "Opened a pull request", status: "done", ts: ago(10 * DAY) }),
    };
    // Past the newest two days, CloudWatch gives only empty pages, up to the page limit.
    const t = runnersWorld({ lines: [...AGENT_LINES, ...RUNNING_LINES, old], stopsAt: (since) => (since < NOW - 2 * DAY ? -Infinity : null) });
    const first = await t.get("/api/runners");
    const spans = t.ops.searched.filter((one) => one.pattern === START_PATTERN);
    expect(spans.slice(0, 2)).toEqual([
      { pattern: START_PATTERN, since: NOW - DAY, until: NOW },
      { pattern: START_PATTERN, since: NOW - 2 * DAY, until: NOW - DAY },
    ]);
    expect(spans.every((one, i) => i === 0 || one.until! <= spans[i - 1]!.since)).toBe(true);
    expect(first.body.sources.agents).toEqual({ at: ago(0), failed: false, off: false, partial: true });
    expect(first.body.runs.some((row: { id: string }) => row.id === `agent-${OLD}`)).toBe(false);
    expect(first.body.runs.some((row: { id: string }) => row.id === `agent-${TASK}`)).toBe(true);

    // The pages give out no more. The next read searches what is left, the days it searched
    // all through only for their last few minutes, and the list is whole.
    t.ops.stopsAt = null;
    t.ops.searched.length = 0;
    t.later(MINUTE);
    const second = await t.get("/api/runners");
    const again = t.ops.searched.filter((one) => one.pattern === START_PATTERN);
    expect(again[0]).toEqual({ pattern: START_PATTERN, since: NOW - 5 * MINUTE, until: NOW + MINUTE });
    expect(again.slice(1).every((one) => one.until! <= NOW - 2 * DAY)).toBe(true);
    // Each goes on with its search from where the last read stopped it.
    expect(again.slice(1).every((one) => one.token === `at ${one.since}`)).toBe(true);
    expect(second.body.sources.agents).toEqual({ at: ago(-MINUTE), failed: false, off: false });
    expect(second.body.runs.some((row: { id: string }) => row.id === `agent-${OLD}`)).toBe(true);
  });

  it("goes on from where a search stopped, and says how old the list is when a read cannot reach now", async () => {
    // The newest day's searches stop two hours back, at their page limit.
    const t = runnersWorld({ stopsAt: (since, _until, from) => (since === NOW - DAY && from === since ? NOW - 2 * HOUR : null) });
    const first = await t.get("/api/runners");
    expect(first.body.sources.agents).toMatchObject({ at: null, failed: true, partial: true });
    t.ops.searched.length = 0;
    t.later(MINUTE);
    const second = await t.get("/api/runners");
    // The next read searches the new minutes first, then goes on with the day where it stopped.
    expect(t.ops.searched.filter((one) => one.pattern === START_PATTERN)).toEqual([
      { pattern: START_PATTERN, since: NOW - 5 * MINUTE, until: NOW + MINUTE },
      { pattern: START_PATTERN, since: NOW - DAY, until: NOW, token: `at ${NOW - 2 * HOUR}` },
    ]);
    expect(t.ops.searched.filter((one) => one.pattern === EVENT_PATTERN)[1]).toEqual({
      pattern: EVENT_PATTERN,
      since: NOW - DAY,
      until: NOW,
      token: `at ${NOW - 2 * HOUR}`,
    });
    expect(second.body.sources.agents).toEqual({ at: ago(-MINUTE), failed: false, off: false });

    // Now the newest span gives only empty pages: what is listed is from the last read that reached now.
    t.ops.stopsAt = (_since, until) => (until! > NOW + MINUTE ? -Infinity : null);
    t.later(MINUTE);
    const third = await t.get("/api/runners");
    expect(third.body.sources.agents).toEqual({ at: ago(-MINUTE), failed: true, off: false });
  });

  it("goes on through log too heavy to search in one read, though no line says how far it got", async () => {
    // Three days back, 22 hours of a long task's output. A search gets two hours further into it
    // in a read's whole time, and finds no line there: the only start line comes after it.
    const LONG = "7".repeat(32);
    const heavy: Span = [NOW - 3 * DAY, NOW - 2 * DAY - 2 * HOUR];
    const inHeavy = (at: number) => at >= heavy[0] && at < heavy[1];
    const start: LogLine = {
      stream: `run/worker/${LONG}`,
      at: NOW - 2 * DAY - HOUR,
      message: `03:00:00 Run ${"7".repeat(12)}: ENG-777 in acme/site, branch autopilot/eng-777-export`,
    };
    const t = runnersWorld({
      lines: [...AGENT_LINES, start],
      stopsAt: (_since, _until, from) => (inHeavy(from) ? Math.min(from + 2 * HOUR, heavy[1]) : null),
      costMs: (from) => (inHeavy(from) ? SCAN_BUDGET_MS + 1 : 0),
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    try {
      const read = async () => {
        const { body } = await t.get("/api/runners");
        t.later(MINUTE);
        return body;
      };
      const listed = (body: { runs: { id: string }[] }) => body.runs.find((row) => row.id === `agent-${LONG}`);
      for (let i = 0; i < 11; i++) {
        const body = await read();
        expect(listed(body)).toBeUndefined();
        expect(body.sources.agents.partial).toBe(true);
      }
      // Each read went on two hours past where the one before stopped.
      const from = t.ops.searched
        .filter((one) => one.pattern === START_PATTERN && one.since === heavy[0])
        .map((one) => one.token ?? "its start");
      expect(from).toEqual(["its start", ...Array.from({ length: 10 }, (_, i) => `at ${heavy[0] + (i + 1) * 2 * HOUR}`)]);

      // The twelfth read gets through it and finds the start line; the reads after it search the
      // older days it held up, and the list is whole.
      const twelfth = await read();
      expect(listed(twelfth)).toMatchObject({ title: "ENG-777", repo: "web", branch: "autopilot/eng-777-export" });
      let body = twelfth;
      for (let i = 0; i < 5 && body.sources.agents.partial; i++) body = await read();
      expect(body.sources.agents).toEqual({ at: expect.any(String), failed: false, off: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a worker's newest end, though the newest day is searched first", async () => {
    const ENDED = "9".repeat(32);
    const end = (at: number, status: "done" | "failed", title: string): LogLine => ({
      stream: `run/worker/${ENDED}`,
      at,
      message: eventLine({ seq: Math.round((NOW - at) / HOUR), kind: "end", title, status, ts: new Date(at).toISOString() }),
    });
    const lines = [...AGENT_LINES, end(NOW - 26 * HOUR, "failed", "Could not finish this run"), end(NOW - 2 * HOUR, "done", "Opened a pull request")];
    const { body } = await runnersWorld({ lines }).get("/api/runners");
    expect(body.runs.find((row: { id: string }) => row.id === `agent-${ENDED}`)).toMatchObject({ status: "passed", startedAt: ago(2 * HOUR) });
  });

  it("counts nothing when GitHub has more runs than were read, and says what is listed is part of them", async () => {
    const { body } = await runnersWorld({ more: new Set(["api"]) }).get("/api/runners");
    expect(body).toMatchObject({ ciRunning: null, failed24h: null, passRate30d: null, passRateRuns: 0, more: true, failedId: "gh-mobile-303" });
    expect(body.sources.actions).toEqual({ at: ago(0), failed: false, off: false, partial: true });
  });

  it("reads all runs again when more began since the last read than one page holds", async () => {
    const t = runnersWorld();
    const before = (await t.get("/api/runners")).body.passRateRuns as number;
    // 120 pull requests' runs pass within seconds: the newest page holds only 100 of them.
    t.ops.runs.app = [
      ...Array.from({ length: 120 }, (_, i) => run({ id: 7000 + i, createdAt: new Date(NOW + 1_000 + i * 100).toISOString() })),
      ...t.ops.runs.app!,
    ];
    t.later(30_000);
    t.calls.length = 0;
    const { body } = await t.get("/api/runners");
    expect(t.calls.filter((one) => one.startsWith("runs app")).map((one) => one.split(" with ")[0])).toEqual([
      "runs app 1",
      "runs app all",
    ]);
    expect(body.passRateRuns).toBe(before + 120);
    expect(body.sources.actions.partial).toBeUndefined();
  });

  it("says a count is not known when nothing could be read, rather than zero", async () => {
    const t = runnersWorld({ failing: new Set(["actions app", "actions api", "actions site", "logs"]) }, { ecsError: new Error("ECS is down"), recentTasks: [] });
    const { status, body } = await t.get("/api/runners");
    expect(status).toBe(200);
    expect(body).toMatchObject({ agentsActive: null, ciRunning: null, failed24h: null, passRate30d: null, runs: [] });
    expect(body.sources.actions).toEqual({ at: null, failed: true, off: false });
    expect(body.sources.agents).toEqual({ at: null, failed: true, off: false });
  });
});

describe("a failed run, opened", () => {
  it("shows its jobs, the end of the failed job's log without credentials, and what the fix loop found", async () => {
    const t = runnersWorld();
    const { status, body } = await t.get("/api/runners/runs/gh-mobile-301");
    expect(status).toBe(200);
    expect(body).toEqual({
      runnerId: "gh-mobile-301",
      title: "test.yml · Test",
      repo: "mobile",
      branch: "autopilot/eng-611-project-hub",
      jobs: [
        { id: 9101, name: "test", status: "failed" },
        { id: 9102, name: "lint", status: "passed" },
      ],
      failedJob: { id: 9101, name: "test", step: "Run tests" },
      log: expect.any(String),
      diagnosis: "The snapshot still had the old title. I updated the snapshot.",
      attempt: { number: 1, of: 2 },
      runAttempt: 1,
      flaky: false,
      url: "https://github.com/acme/app/actions/runs/301/job/9101",
      // Run 302 passed on the same branch since: re-running 301 would run older code again.
      canRerun: false,
      rerunNote:
        "A newer run of this workflow has run on this branch since. Only the newest run can be re-run: an older one would run old code again.",
      deploys: null,
      generatedAt: ago(0),
    });
    expect(body.log).toContain("FAIL src/app.test.tsx > shows the title");
    expect(body.log).toContain("Error: Process completed with exit code 1.");
    expect(body.log).not.toContain("ghs_");
    expect(body.log).not.toContain("2026-12-05T");
    expect(body.log).not.toContain("Post job cleanup");
    expect(t.calls).toContain("log 9101 with token-actions");
  });

  it("keeps the log's colour codes and no other control sequence, and loses the colour of a line a credential was split in", async () => {
    const esc = "\u001b";
    const t = runnersWorld({
      logs: {
        9101: [
          `2026-12-05T10:00:01.0000000Z ${esc}[31mFAIL${esc}[39m src/app.test.tsx ${esc}[90m(12 ms)${esc}[39m`,
          `2026-12-05T10:00:02.0000000Z key lin_api_${esc}[1mabcdefghijklmnopqrstuvwxyz${esc}[22m`,
          `2026-12-05T10:00:03.0000000Z ${esc}[2K${esc}[1Gdone`,
          "2026-12-05T10:00:04.0000000Z ##[error]Process completed with exit code 1.",
        ].join("\r\n"),
      },
    });
    const { body } = await t.get("/api/runners/runs/gh-mobile-301");
    expect(body.log).toBe(
      [`${esc}[31mFAIL${esc}[39m src/app.test.tsx ${esc}[90m(12 ms)${esc}[39m`, "key [redacted]", "done", "Error: Process completed with exit code 1."].join("\n"),
    );
  });

  it("keeps a finished attempt's jobs and log, and asks GitHub only once", async () => {
    const t = runnersWorld();
    await t.get("/api/runners/runs/gh-mobile-301");
    await t.get("/api/runners/runs/gh-mobile-301");
    expect(t.calls.filter((one) => one === "jobs app 301")).toHaveLength(1);
    expect(t.calls.filter((one) => one.startsWith("log 9101"))).toHaveLength(1);
  });

  it("has no fix loop for a branch no worker pushed, and no re-run for a run that has not ended", async () => {
    const t = runnersWorld();
    const plain = await t.get("/api/runners/runs/gh-mobile-303");
    expect(plain.body).toMatchObject({
      attempt: null,
      diagnosis: null,
      canRerun: true,
      rerunNote: null,
      deploys: null,
      failedJob: { id: 9301 },
    });
    const running = await t.get("/api/runners/runs/gh-mobile-304");
    expect(running.body).toMatchObject({ canRerun: false, rerunNote: "The run has not finished yet.", failedJob: null, log: null });
  });

  it("answers 404 for an id that is not a run of Autopilot's repositories", async () => {
    const t = runnersWorld();
    expect((await t.get("/api/runners/runs/gh-mobile-999")).status).toBe(404);
    expect((await t.get("/api/runners/runs/gh-other-1")).status).toBe(404);
    expect((await t.get("/api/runners/runs/agent-1")).status).toBe(404);
  });

  it("names GitHub when it cannot be asked", async () => {
    const t = runnersWorld({ failing: new Set(["actions app"]) });
    const { status, body } = await t.get("/api/runners/runs/gh-mobile-301");
    expect(status).toBe(502);
    expect(body).toEqual({ error: "upstream", connector: "GitHub" });
  });
});

// --- A run's log ------------------------------------------------------------------------

/** GitHub's time for a moment of the test job, to the second as its jobs API gives it. */
const second = (s: number) => `2026-12-05T10:00:0${s}Z`;

/** A failed job's steps: one skipped, and step numbers that skip, as GitHub's post steps make them. */
const TEST_STEPS: StepGiven[] = [
  { name: "Set up job", number: 1, conclusion: "success", startedAt: second(0), completedAt: second(1) },
  { name: "Install", number: 2, conclusion: "success", startedAt: second(1), completedAt: second(3) },
  { name: "Run tests", number: 3, conclusion: "failure", startedAt: second(3), completedAt: second(5) },
  { name: "Upload coverage", number: 4, conclusion: "skipped" },
  { name: "Complete job", number: 8, conclusion: "success", startedAt: second(5), completedAt: second(5) },
];

/** Its log as GitHub writes it: a byte-order mark, CR LF, times to the tenth of a microsecond, groups and colour. */
const TEST_LOG =
  "\uFEFF" +
  [
    "2026-12-05T10:00:00.1000000Z Current runner version: '2.338.2'",
    "2026-12-05T10:00:01.2000000Z ##[group]Run npm ci",
    "2026-12-05T10:00:01.3000000Z \u001b[36;1mnpm ci\u001b[0m",
    "2026-12-05T10:00:01.4000000Z ##[endgroup]",
    "2026-12-05T10:00:02.0000000Z added 1339 packages",
    "2026-12-05T10:00:03.1000000Z ##[group]Run npm test",
    "2026-12-05T10:00:03.2000000Z ##[endgroup]",
    "2026-12-05T10:00:04.0000000Z \u001b[31mFAIL\u001b[39m src/app.test.tsx",
    "2026-12-05T10:00:04.1000000Z Authorization: Bearer ghs_abcdefghijklmnopqrstuvwxyz0123456789",
    "2026-12-05T10:00:04.9000000Z ##[error]Process completed with exit code 1.",
    "2026-12-05T10:00:05.1000000Z Cleaning up orphan processes",
  ].join("\r\n") +
  "\r\n";

/** Runners' world, with run 301's jobs as GitHub gives them for its log, and the pull request it checked. */
function logWorld(o: Partial<OpsWorld> = {}) {
  return runnersWorld({
    runs: { app: MOBILE_RUNS.map((one) => (one.id === 301 ? { ...one, pulls: [45] } : one)), "api": BACKEND_RUNS },
    jobs: {
      "app/301/1": [
        job(9101, "test", "failure", TEST_STEPS, { startedAt: second(0), completedAt: second(5) }),
        job(9102, "lint", "success", [{ name: "Lint", number: 1, conclusion: "success", startedAt: second(0), completedAt: second(2) }]),
        job(9103, "deploy", "skipped"),
      ],
      "app/304/1": [job(9401, "test", null, [{ name: "Set up job", number: 1, conclusion: null, startedAt: second(0) }])],
    },
    logs: { 9101: TEST_LOG },
    ...o,
  });
}

const WORKER = "d".repeat(32);
const NAMES = { ticket: "ENG-611", repo: "acme/app", branch: "autopilot/eng-611-project-hub" };
/** When the worker's event `minute` was written: the run began an hour ago. */
const atMinute = (minute: number) => ago(HOUR - minute * MINUTE);
const workerEvent = (seq: number, phase: number, minute: number, event: Partial<RunEvent> & Pick<RunEvent, "kind" | "title">) => ({
  at: NOW - HOUR + minute * MINUTE,
  message: JSON.stringify({ v: 1, seq, ts: atMinute(minute), runId: RUN_ID, phase, doing: "", ...event }),
});

/** A coding run's stream, whole: its start line, its events, and the worker's own lines between them. */
const WORKER_LINES = [
  workerEvent(1, 0, 0, { kind: "run", title: "Reading the ticket", ...NAMES }),
  { at: NOW - HOUR, message: `07:00:00 Run ${RUN_ID}: ENG-611 in acme/app, branch autopilot/eng-611-project-hub` },
  workerEvent(2, 0, 1, { kind: "run", title: "Cloned app", meta: "main at dac8655" }),
  { at: NOW - HOUR + MINUTE, message: "07:01:00 Cloned main at dac8655659cc" },
  workerEvent(3, 3, 2, { kind: "run", title: "Started Claude Code", meta: "38 min" }),
  workerEvent(4, 3, 3, { kind: "note", title: "Claude", note: "I will add the test first.\nThen run it." }),
  workerEvent(5, 3, 4, { kind: "read", title: "Looked at cat README.md", meta: "0.1 s" }),
  workerEvent(6, 3, 5, { kind: "run", title: "Ran npm test", meta: "running", code: "$ npm test", call: "c1" }),
  workerEvent(7, 3, 6, { kind: "edit", title: "Edited src/app.tsx", file: "src/app.tsx", add: 12, del: 3, meta: "+12 −3" }),
  workerEvent(8, 3, 7, {
    kind: "run",
    title: "Ran npm test",
    meta: "failed after 2 min",
    bad: true,
    code: "$ npm test\nFAIL src/app.test.tsx\n  Expected 1",
    call: "c1",
  }),
  workerEvent(9, 3, 8, { kind: "run", title: "Ran npm run lint", meta: "3.2 s", code: "$ npm run lint" }),
  workerEvent(10, 3, 9, { kind: "run", title: "Pushed autopilot/eng-611-project-hub", meta: "b85fa62" }),
  workerEvent(11, 3, 10, { kind: "run", title: "Opened pull request #45" }),
  workerEvent(12, 4, 11, { kind: "run", title: "Waiting for the checks on the pull request", meta: "test.yml" }),
  workerEvent(13, 4, 12, { kind: "run", title: "Saved the transcript", meta: "94 KB" }),
  workerEvent(14, 4, 13, {
    kind: "end",
    title: "Opened a pull request",
    status: "done",
    pr: "https://github.com/acme/app/pull/45",
    ...NAMES,
  }),
];

/** What Claude Code printed of the run: a read, the failed test, and a lint longer than a log keeps of a command. */
const TRANSCRIPT = `${[
  { type: "system", subtype: "init" },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "t0", name: "Bash", input: { command: "cat README.md" } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t0", content: "# What a read brought back is not shown" }] } },
  { type: "assistant", message: { content: [{ type: "text", text: "Running the tests." }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] } },
  {
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "t1",
          is_error: true,
          content: "FAIL src/app.test.tsx\r\n  Expected 1\r\n  token lin_api_abcdefghijklmnopqrstuvwxyz\r\n\u001b[31m1 failed\u001b[39m",
        },
      ],
    },
  },
  { type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "npm run lint" } }] } },
  {
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: Array.from({ length: 250 }, (_, i) => `line ${i + 1}`).join("\n") }] }] },
  },
]
  .map((line) => JSON.stringify(line))
  .join("\n")}\n`;

/** Runners' world, with workers' streams to read whole and their transcripts in the bucket. */
function workerWorld(
  streams: Record<string, { message: string; at: number }[]>,
  transcripts: Record<string, string | Error> = {},
  change: Partial<World> = {},
) {
  const t = runnersWorld({}, change);
  const reads: string[] = [];
  const transcriptReads: string[] = [];
  t.deps.ui.runs = {
    logs: {
      read: async (taskId, after) => {
        reads.push(taskId);
        const lines = streams[taskId];
        if (!lines) return null;
        // One page, then CloudWatch's own token back: the end of the stream.
        return after === "end" ? { lines: [], next: "end" } : { lines, next: "end" };
      },
      findTask: async () => null,
    },
    tasks: unfaked("tasks"),
  };
  t.deps.ui.ops.transcripts = {
    read: async (runId) => {
      transcriptReads.push(runId);
      const saved = transcripts[runId];
      if (saved instanceof Error) throw saved;
      return saved ?? null;
    },
  };
  return { ...t, reads, transcriptReads };
}

const lineTexts = (lines: { text: string; mark?: string; meta?: string }[]) =>
  lines.map((line) => `${line.mark ? `${line.mark}:` : ""}${line.text}${line.meta ? ` | ${line.meta}` : ""}`);

describe("a run's log", () => {
  it("opens an Actions run with every job, and the failed job's lines in its steps", async () => {
    const t = logWorld();
    const { status, body } = await t.get("/api/runners/runs/gh-mobile-301/log");
    expect(status).toBe(200);
    expect(body).toMatchObject({
      runnerId: "gh-mobile-301",
      kind: "actions",
      title: "Test",
      repo: "mobile",
      // The repository's own name, so a page opened from a link names it as Runners does.
      repoName: repoNames().mobile,
      branch: "autopilot/eng-611-project-hub",
      commit: "aaaaaaa",
      trigger: "pull request",
      // As its row says: run 302 passed on the same branch since.
      status: "fixed",
      startedAt: ago(3 * HOUR),
      durationSeconds: 120,
      runAttempt: 1,
      url: "https://github.com/acme/app/actions/runs/301",
      ticketKey: "ENG-611",
      pr: { number: 45, url: "https://github.com/acme/app/pull/45" },
      job: "9101",
      live: false,
      generatedAt: ago(0),
    });
    expect(body.jobs.map((one: { id: string; status: string; log: string }) => [one.id, one.status, one.log])).toEqual([
      ["9101", "failed", "read"],
      ["9102", "passed", "elsewhere"],
      ["9103", "skipped", "gone"],
    ]);
    expect(body.jobs[0]).toMatchObject({
      name: "test",
      startedAt: second(0),
      completedAt: second(5),
      url: "https://github.com/acme/app/actions/runs/301/job/9101",
    });
    const steps = body.jobs[0].steps;
    expect(steps.map((one: { number: number; name: string; status: string; cut: number }) => [one.number, one.name, one.status, one.cut])).toEqual([
      [1, "Set up job", "passed", 0],
      [2, "Install", "passed", 0],
      [3, "Run tests", "failed", 0],
      [4, "Upload coverage", "skipped", 0],
      [8, "Complete job", "passed", 0],
    ]);
    expect(steps[1]).toMatchObject({ startedAt: second(1), completedAt: second(3) });
    expect(lineTexts(steps[0].lines)).toEqual(["Current runner version: '2.338.2'"]);
    expect(lineTexts(steps[1].lines)).toEqual(["group:Run npm ci", "\u001b[36;1mnpm ci\u001b[0m", "endgroup:", "added 1339 packages"]);
    expect(steps[2].lines).toEqual([
      { n: 1, text: "Run npm test", at: "2026-12-05T10:00:03.100Z", mark: "group" },
      { n: 2, text: "", at: "2026-12-05T10:00:03.200Z", mark: "endgroup" },
      { n: 3, text: "\u001b[31mFAIL\u001b[39m src/app.test.tsx", at: "2026-12-05T10:00:04.000Z" },
      { n: 4, text: "Authorization: Bearer [redacted]", at: "2026-12-05T10:00:04.100Z" },
      { n: 5, text: "Process completed with exit code 1.", at: "2026-12-05T10:00:04.900Z", mark: "error" },
    ]);
    expect(steps[3].lines).toEqual([]);
    expect(lineTexts(steps[4].lines)).toEqual(["Cleaning up orphan processes"]);
    expect(body.jobs[1].steps).toEqual([
      { number: 1, name: "Lint", status: "passed", startedAt: second(0), completedAt: second(2), lines: [], cut: 0 },
    ]);
    // A finished job's log is read once.
    await t.get("/api/runners/runs/gh-mobile-301/log");
    expect(t.calls.filter((one) => one.startsWith("whole log"))).toEqual(["whole log 9101 with token-actions"]);
  });

  it("gives the job asked for, says a log GitHub no longer keeps is gone, and refuses a job that is not one", async () => {
    const t = logWorld();
    const lint = await t.get("/api/runners/runs/gh-mobile-301/log?job=9102");
    expect(lint.status).toBe(200);
    expect(lint.body.job).toBe("9102");
    expect(lint.body.jobs.map((one: { log: string }) => one.log)).toEqual(["elsewhere", "gone", "gone"]);
    expect(lint.body.jobs[1].steps[0].lines).toEqual([]);
    for (const job of ["abc", "0", "1e3", "-1"]) {
      expect(await t.get(`/api/runners/runs/gh-mobile-301/log?job=${job}`)).toEqual({ status: 400, body: { error: "not the id of a job" } });
    }
    expect(await t.get("/api/runners/runs/gh-mobile-301/log?job=9999")).toEqual({ status: 404, body: { error: "no such job in this run" } });
  });

  it("says a job still running has no log yet, and that the run is live", async () => {
    const t = logWorld();
    const { body } = await t.get("/api/runners/runs/gh-mobile-304/log");
    expect(body).toMatchObject({ status: "running", durationSeconds: null, live: true, job: "9401", trigger: "push to main", pr: null });
    expect(body.jobs).toEqual([
      {
        id: "9401",
        name: "test",
        status: "running",
        startedAt: null,
        completedAt: null,
        url: "https://github.com/acme/app/actions/runs/304/job/9401",
        steps: [{ number: 1, name: "Set up job", status: "running", startedAt: second(0), completedAt: null, lines: [], cut: 0 }],
        log: "running",
      },
    ]);
    expect(t.calls.some((one) => one.startsWith("whole log"))).toBe(false);
  });

  it("answers when a job's log cannot be read, says so, and reads it next time", async () => {
    const t = logWorld({ failing: new Set(["log 9101"]) });
    const first = await t.get("/api/runners/runs/gh-mobile-301/log");
    expect(first.status).toBe(200);
    expect(first.body.jobs[0].log).toBe("failed");
    expect(first.body.jobs[0].steps.every((one: { lines: unknown[] }) => one.lines.length === 0)).toBe(true);
    expect(noted(t.deps).some((line) => line.includes("app: the log of job 9101 could not be read"))).toBe(true);
    t.ops.failing.delete("log 9101");
    expect((await t.get("/api/runners/runs/gh-mobile-301/log")).body.jobs[0].log).toBe("read");
  });

  it("refuses an id that is not a run's, finds none it does not know or older than the 30 days, and names GitHub when it is down", async () => {
    const t = logWorld({ runs: { app: [...MOBILE_RUNS, run({ id: 306, createdAt: ago(31 * DAY) })] } });
    for (const id of ["nope", "gh-mobile-12x", "gh-other-1", "agent-xyz", `agent-${"D".repeat(32)}`]) {
      expect(await t.get(`/api/runners/runs/${id}/log`)).toEqual({ status: 400, body: { error: "not the id of a run" } });
    }
    expect(await t.get("/api/runners/runs/gh-mobile-999/log")).toEqual({ status: 404, body: { error: "no such run" } });
    expect((await t.get("/api/runners/runs/gh-mobile-306/log")).status).toBe(404);
    const down = logWorld({ failing: new Set(["actions app"]) });
    expect(await down.get("/api/runners/runs/gh-mobile-301/log")).toEqual({ status: 502, body: { error: "upstream", connector: "GitHub" } });
  });

  it("opens an agent worker's run: its phases as steps, each command with its output from the transcript", async () => {
    const t = workerWorld({ [WORKER]: WORKER_LINES }, { [RUN_ID]: TRANSCRIPT });
    const { status, body } = await t.get(`/api/runners/runs/agent-${WORKER}/log`);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      runnerId: `agent-${WORKER}`,
      kind: "agent",
      title: "ENG-611",
      repo: "mobile",
      repoName: repoNames().mobile,
      branch: "autopilot/eng-611-project-hub",
      commit: "b85fa62",
      trigger: "Fargate",
      status: "passed",
      startedAt: ago(HOUR),
      durationSeconds: 13 * 60,
      runAttempt: null,
      url: null,
      ticketKey: "ENG-611",
      pr: { number: 45, url: "https://github.com/acme/app/pull/45" },
      job: "worker",
      live: false,
    });
    expect(body.jobs).toHaveLength(1);
    expect(body.jobs[0]).toMatchObject({
      id: "worker",
      name: "Agent worker",
      status: "passed",
      startedAt: ago(HOUR),
      completedAt: atMinute(13),
      url: null,
      log: "read",
    });
    const steps = body.jobs[0].steps;
    expect(
      steps.map((one: { number: number; name: string; status: string; startedAt: string; completedAt: string; cut: number }) => [
        one.number,
        one.name,
        one.status,
        one.startedAt,
        one.completedAt,
        one.cut,
      ]),
    ).toEqual([
      [1, "Intake", "passed", atMinute(0), atMinute(2), 0],
      [4, "Implement", "passed", atMinute(2), atMinute(11), 0],
      [5, "CI checks", "passed", atMinute(11), atMinute(13), 0],
    ]);
    expect(steps[0].lines).toEqual([
      { n: 1, text: "Reading the ticket", at: atMinute(0) },
      { n: 2, text: "Cloned app", at: atMinute(1), meta: "main at dac8655" },
    ]);
    const implement = lineTexts(steps[1].lines);
    expect(implement.slice(0, 16)).toEqual([
      "Started Claude Code | 38 min",
      "Claude: I will add the test first.",
      "Then run it.",
      // What a read brought back is not shown.
      "Looked at cat README.md | 0.1 s",
      // The slow command where it started, saying how it ended, with its output from the transcript.
      "group:Ran npm test | failed after 2 min",
      "command:$ npm test",
      "FAIL src/app.test.tsx",
      "  Expected 1",
      "  token [redacted]",
      "\u001b[31m1 failed\u001b[39m",
      "endgroup:",
      "Edited src/app.tsx | +12 −3",
      "group:Ran npm run lint | 3.2 s",
      "command:$ npm run lint",
      // Its last 200 lines.
      "line 51",
      "line 52",
    ]);
    expect(implement.slice(-5)).toEqual(["line 249", "line 250", "endgroup:", "Pushed autopilot/eng-611-project-hub | b85fa62", "Opened pull request #45"]);
    expect(implement).toHaveLength(14 + 200 + 3);
    expect(steps[1].lines.map((line: { n: number }) => line.n)).toEqual(Array.from({ length: 217 }, (_, i) => i + 1));
    expect(lineTexts(steps[2].lines)).toEqual([
      "Waiting for the checks on the pull request | test.yml",
      "Saved the transcript | 94 KB",
      "Opened a pull request | Done",
    ]);
    expect(t.transcriptReads).toEqual([RUN_ID]);
    // A finished worker's log is kept.
    await t.get(`/api/runners/runs/agent-${WORKER}/log?job=worker`);
    expect(t.reads.filter((one) => one === WORKER)).toHaveLength(2);
    expect(t.transcriptReads).toEqual([RUN_ID]);
  });

  it("shows a worker's commands as its events kept them when there is no transcript, and asks again for one that could not be read", async () => {
    const plain = workerWorld({ [WORKER]: WORKER_LINES });
    const { body } = await plain.get(`/api/runners/runs/agent-${WORKER}/log`);
    expect(lineTexts(body.jobs[0].steps[1].lines)).toEqual([
      "Started Claude Code | 38 min",
      "Claude: I will add the test first.",
      "Then run it.",
      "Looked at cat README.md | 0.1 s",
      "group:Ran npm test | failed after 2 min",
      "command:$ npm test",
      "FAIL src/app.test.tsx",
      "  Expected 1",
      "endgroup:",
      "Edited src/app.tsx | +12 −3",
      "group:Ran npm run lint | 3.2 s",
      "command:$ npm run lint",
      "endgroup:",
      "Pushed autopilot/eng-611-project-hub | b85fa62",
      "Opened pull request #45",
    ]);
    // No transcript was saved: none is asked for.
    const unsaved = workerWorld({ [WORKER]: WORKER_LINES.filter((line) => !line.message.includes("Saved the transcript")) }, { [RUN_ID]: TRANSCRIPT });
    await unsaved.get(`/api/runners/runs/agent-${WORKER}/log`);
    expect(unsaved.transcriptReads).toEqual([]);

    const broken = workerWorld({ [WORKER]: WORKER_LINES }, { [RUN_ID]: new Error("S3 answered 500") });
    const first = await broken.get(`/api/runners/runs/agent-${WORKER}/log`);
    expect(first.status).toBe(200);
    expect(lineTexts(first.body.jobs[0].steps[1].lines)).toContain("  Expected 1");
    expect(noted(broken.deps).some((line) => line.includes(`The transcript of run ${RUN_ID} could not be read`))).toBe(true);
    await broken.get(`/api/runners/runs/agent-${WORKER}/log`);
    expect(broken.transcriptReads).toEqual([RUN_ID, RUN_ID]);
  });

  it("follows a worker that is still running, and one ECS has just started", async () => {
    const running = WORKER_LINES.slice(0, 8);
    const t = workerWorld({ [WORKER]: running }, { [RUN_ID]: TRANSCRIPT }, {
      recentTasks: [{ taskId: WORKER, lastStatus: "RUNNING", createdAt: ago(HOUR + MINUTE), startedBy: "autopilot/eng-611" }],
    });
    const { body } = await t.get(`/api/runners/runs/agent-${WORKER}/log`);
    expect(body).toMatchObject({ status: "running", durationSeconds: null, live: true, commit: null, pr: null });
    expect(body.jobs[0]).toMatchObject({ status: "running", completedAt: null });
    expect(body.jobs[0].steps.map((one: { name: string; status: string; completedAt: string | null }) => [one.name, one.status, one.completedAt])).toEqual([
      ["Intake", "passed", atMinute(2)],
      ["Implement", "running", null],
    ]);
    // The command still runs: shown as running, its fold closed.
    expect(lineTexts(body.jobs[0].steps[1].lines).slice(-3)).toEqual(["group:Ran npm test | running", "command:$ npm test", "endgroup:"]);
    expect(t.transcriptReads).toEqual([]);

    const fresh = "e".repeat(32);
    const starting = workerWorld({}, {}, { recentTasks: [{ taskId: fresh, lastStatus: "PROVISIONING", createdAt: ago(MINUTE), startedBy: "autopilot/eng-612" }] });
    const just = await starting.get(`/api/runners/runs/agent-${fresh}/log`);
    expect(just.status).toBe(200);
    expect(just.body).toMatchObject({ title: "ENG-612", status: "queued", startedAt: ago(MINUTE), live: true, job: "worker" });
    expect(just.body.jobs[0]).toMatchObject({ steps: [], log: "read" });
  });

  it("keeps asking for a worker ECS says has stopped until its end line is there, or a while has passed", async () => {
    // ECS says it stopped 30 seconds ago; CloudWatch has not had its last lines yet.
    const streams = { [WORKER]: WORKER_LINES.slice(0, -2) };
    const stopped = (secondsAgo: number) => ({
      recentTasks: [
        { taskId: WORKER, runId: RUN_ID, lastStatus: "STOPPED", createdAt: ago(HOUR), stoppedAt: ago(secondsAgo * 1000), startedBy: "autopilot/eng-611" },
      ],
    });
    const t = workerWorld(streams, { [RUN_ID]: TRANSCRIPT }, stopped(30));
    const early = await t.get(`/api/runners/runs/agent-${WORKER}/log`);
    expect(early.body).toMatchObject({ live: true });
    expect(early.body.jobs[0]).toMatchObject({ completedAt: null });
    // Its last lines come: the log is over, and kept as it is.
    streams[WORKER] = WORKER_LINES;
    const late = await t.get(`/api/runners/runs/agent-${WORKER}/log`);
    expect(late.body).toMatchObject({ status: "passed", live: false, pr: { number: 45 } });
    const read = t.reads.length;
    await t.get(`/api/runners/runs/agent-${WORKER}/log`);
    expect(t.reads).toHaveLength(read);
    // One that died without its end line is over once the while has passed.
    const died = workerWorld({ [WORKER]: WORKER_LINES.slice(0, -2) }, {}, stopped(LAST_LINES_MS / 1000));
    expect((await died.get(`/api/runners/runs/agent-${WORKER}/log`)).body).toMatchObject({ live: false });
  });

  it("finds no worker it has no record of, and refuses a job a worker does not have", async () => {
    const t = workerWorld({ [WORKER]: WORKER_LINES });
    expect(await t.get(`/api/runners/runs/agent-${"f".repeat(32)}/log`)).toEqual({ status: 404, body: { error: "no such run" } });
    expect(await t.get(`/api/runners/runs/agent-${WORKER}/log?job=9101`)).toEqual({ status: 400, body: { error: "not the id of a job" } });
    // Older than the 30 days Runners lists.
    const old = WORKER_LINES.map((line) => ({ ...line, at: line.at - 31 * DAY }));
    expect((await workerWorld({ [WORKER]: old }).get(`/api/runners/runs/agent-${WORKER}/log`)).status).toBe(404);
  });
});

describe("re-running a job", () => {
  it("re-runs the job with a token made for that one call, and no second time while it runs again", async () => {
    const t = runnersWorld();
    const first = await t.post("/api/runners/rerun", { runnerId: "gh-mobile-303", jobId: 9301 });
    expect(first).toEqual({ status: 200, body: { runnerId: "gh-mobile-303", jobId: 9301, status: "queued" } });
    expect(t.calls.filter((one) => one.startsWith("rerun"))).toEqual(["rerun app job 9301 with token-rerun"]);
    expect(t.tokens.filter((token) => token.access === "rerun")).toEqual([{ repo: "app", access: "rerun" }]);
    expect(noted(t.deps)).toContain("POST /api/runners/rerun | octo-cat re-ran job 9301 of run 303 in app");

    // Its lease runs out on its own, so no second re-run goes out before GitHub shows the first.
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-mobile-303", jobId: 9301 })).toEqual({
      status: 409,
      body: { error: "another re-run of this workflow is under way" },
    });
    // Once it has, GitHub has the run going again.
    t.later(RERUN_LEASE_MS);
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-mobile-303", jobId: 9301 })).toEqual({
      status: 409,
      body: { error: "the run has not finished" },
    });
    expect(t.calls.filter((one) => one.startsWith("rerun"))).toHaveLength(1);
    expect(t.tokens.filter((token) => token.access === "rerun")).toHaveLength(1);
  });

  it("lets only one of two re-runs asked for at once go out", async () => {
    const t = runnersWorld();
    const answers = await Promise.all([
      t.post("/api/runners/rerun", { runnerId: "gh-mobile-303", jobId: 9301 }),
      t.post("/api/runners/rerun", { runnerId: "gh-mobile-303", jobId: 9301 }),
    ]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect(t.calls.filter((one) => one.startsWith("rerun"))).toHaveLength(1);
  });

  it("checks again just before the re-run, and sends none when a newer run began in between", async () => {
    const failed = deploy(204, SHA.d, 30 * MINUTE, "failure");
    const t = releasesWorld({
      workflowRuns: { "api/11": [failed, deploy(203, SHA.c, HOUR)] },
      jobs: { "api/204/1": [job(8402, "deploy", "failure")] },
    });
    // A newer deploy starts just after the first check: after its last read, of the unfinished runs.
    let checks = 0;
    t.ops.afterCall = (what) => {
      if (what === "workflow runs api 11") checks++;
      if (what !== "unfinished runs api 11" || checks !== 1) return;
      t.ops.workflowRuns["api/11"] = [deploy(205, SHA.e, 0, null), failed, deploy(203, SHA.c, HOUR)];
    };
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-backend-204", jobId: 8402, deploys: "ddddddd" })).toEqual({
      status: 409,
      body: { error: "a newer run has run since" },
    });
    expect(checks).toBe(2);
    expect(t.calls.some((one) => one.startsWith("rerun"))).toBe(false);
    // Nothing went out, so its lease was let go at once.
    expect(t.config.saved["config/rerun-backend-11-every-branch.lock"]).toMatchObject({ until: null });
  });

  it("sends no re-run once too little of its lease is left", async () => {
    const t = releasesWorld({
      workflowRuns: { "api/11": [deploy(204, SHA.d, 30 * MINUTE, "failure"), deploy(203, SHA.c, HOUR)] },
      jobs: { "api/204/1": [job(8402, "deploy", "failure")] },
    });
    // GitHub is slow to answer the first check.
    let checks = 0;
    t.ops.afterCall = (what) => {
      if (what === "workflow runs api 11" && ++checks === 1) t.later(RERUN_LEASE_MS - RERUN_MARGIN_MS + 1);
    };
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-backend-204", jobId: 8402, deploys: "ddddddd" })).toEqual({
      status: 409,
      body: { error: "the checks took too long" },
    });
    expect(t.calls.some((one) => one.startsWith("rerun"))).toBe(false);
    expect(t.config.saved["config/rerun-backend-11-every-branch.lock"]).toMatchObject({ until: null });
    // The next try has a lease of its own.
    t.ops.afterCall = null;
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-backend-204", jobId: 8402, deploys: "ddddddd" })).toMatchObject({
      status: 200,
    });
  });

  it("names each lease's holder, so two taken in the same millisecond cannot both hold it", async () => {
    const saved: Record<string, unknown> = {};
    const objects = taggedOver(saved);
    const key = "config/rerun-backend-11-every-branch.lock";
    const taken = await Promise.all([takeRerunLease(objects, key, NOW), takeRerunLease(objects, key, NOW)]);
    const held = taken.filter((lease) => lease !== null);
    expect(held).toHaveLength(1);
    expect(saved[key]).toMatchObject({ owner: held[0]!.owner });
    expect(await holdsRerunLease(objects, held[0]!)).toBe(true);
  });

  it("sends no re-run when another copy took the lease over meanwhile", async () => {
    const t = releasesWorld({
      workflowRuns: { "api/11": [deploy(204, SHA.d, 30 * MINUTE, "failure"), deploy(203, SHA.c, HOUR)] },
      jobs: { "api/204/1": [job(8402, "deploy", "failure")] },
    });
    const key = "config/rerun-backend-11-every-branch.lock";
    // After the second check, another copy holds the lease, as it may once this one's ran out.
    let checks = 0;
    t.ops.afterCall = (what) => {
      if (what === "unfinished runs api 11" && ++checks === 2) {
        t.config.saved[key] = { v: 1, owner: "another copy", until: new Date(NOW + HOUR).toISOString() };
      }
    };
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-backend-204", jobId: 8402, deploys: "ddddddd" })).toEqual({
      status: 409,
      body: { error: "another re-run of this workflow is under way" },
    });
    expect(checks).toBe(2);
    expect(t.calls.some((one) => one.startsWith("rerun"))).toBe(false);
    // Its lease is left as the other copy wrote it.
    expect(t.config.saved[key]).toMatchObject({ owner: "another copy" });
  });

  it("asks before re-running a pull request's run that has more jobs than were read", async () => {
    // A big matrix: a job past those read may deploy.
    const checks = run({ id: 412, workflowId: 25, name: "Checks", path: ".github/workflows/checks.yml", sha: SHA.d, conclusion: "failure", createdAt: ago(10 * MINUTE) });
    const world = (more: boolean) =>
      releasesWorld({
        workflowRuns: { "app/25": [checks] },
        jobs: { "app/412/1": [job(4121, "test (1)", "failure"), job(4122, "test (2)", "success")] },
        moreJobs: new Set(more ? ["app/412/1"] : []),
      });
    const cut = world(true);
    expect((await cut.get("/api/runners/runs/gh-mobile-412")).body).toMatchObject({ canRerun: true, deploys: "ddddddd" });
    expect(await cut.post("/api/runners/rerun", { runnerId: "gh-mobile-412", jobId: 4121 })).toEqual({
      status: 409,
      body: { error: "the deploy is not confirmed", commit: "ddddddd" },
    });
    // With all of them read, and none that deploys, it asks nothing.
    const whole = world(false);
    expect((await whole.get("/api/runners/runs/gh-mobile-412")).body).toMatchObject({ canRerun: true, deploys: null });
    expect(await whole.post("/api/runners/rerun", { runnerId: "gh-mobile-412", jobId: 4121 })).toMatchObject({ status: 200 });
  });

  it("re-runs no deploy while another run of its workflow is queued or running, however old", async () => {
    const failed = deploy(204, SHA.d, 30 * MINUTE, "failure");
    // Thirty older deploys fill the newest runs read; one older still was started again and runs now.
    const older = Array.from({ length: 30 }, (_, i) => deploy(100 + i, SHA.c, HOUR + i * MINUTE));
    const again = { ...deploy(50, SHA.a, 2 * DAY), status: "in_progress", conclusion: null, runAttempt: 2, startedAt: ago(MINUTE) };
    const t = releasesWorld({
      workflowRuns: { "api/11": [failed, ...older, again] },
      jobs: { "api/204/1": [job(8402, "deploy", "failure")] },
    });
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-backend-204", jobId: 8402, deploys: "ddddddd" })).toEqual({
      status: 409,
      body: { error: "another run has not finished" },
    });
    expect((await t.get("/api/runners/runs/gh-backend-204")).body).toMatchObject({
      canRerun: false,
      rerunNote: RERUN_WORDS["another run has not finished"],
    });
    expect(t.calls.some((one) => one.startsWith("rerun"))).toBe(false);
  });

  it("judges which run is newest by when each was made, whatever order GitHub lists them in", async () => {
    const failed = deploy(204, SHA.d, 30 * MINUTE, "failure");
    // Made after it, cancelled, and listed after it.
    const later = deploy(206, SHA.e, 10 * MINUTE, "cancelled");
    const t = releasesWorld({
      workflowRuns: { "api/11": [failed, later] },
      jobs: { "api/204/1": [job(8402, "deploy", "failure")] },
      listedAsGiven: new Set(["api/11"]),
    });
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-backend-204", jobId: 8402, deploys: "ddddddd" })).toEqual({
      status: 409,
      body: { error: "a newer run has run since" },
    });
    expect(t.calls.some((one) => one.startsWith("rerun"))).toBe(false);
  });

  it("refuses a run that has not finished, a job of another run, and a body without both", async () => {
    const t = runnersWorld();
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-mobile-304", jobId: 9401 })).toEqual({
      status: 409,
      body: { error: "the run has not finished" },
    });
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-mobile-303", jobId: 9101 })).toEqual({
      status: 404,
      body: { error: "no such job in this run" },
    });
    expect((await t.post("/api/runners/rerun", { runnerId: "gh-mobile-303" })).status).toBe(400);
    expect((await t.post("/api/runners/rerun", { runnerId: "ENG-1", jobId: 1 })).status).toBe(400);
    expect(t.tokens.some((token) => token.access === "rerun")).toBe(false);
  });

  it("refuses a passing job and a run that a newer run of its workflow on its branch followed", async () => {
    const t = runnersWorld();
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-mobile-303", jobId: 9302 })).toEqual({
      status: 409,
      body: { error: "only a failed job can be re-run" },
    });
    // 301 failed, and 302 passed on the same branch since: it was fixed.
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-mobile-301", jobId: 9101 })).toEqual({
      status: 409,
      body: { error: "a newer run has run since" },
    });
    expect(t.calls).toContain("workflow runs app 7 on autopilot/eng-611-project-hub");
    expect(t.tokens.some((token) => token.access === "rerun")).toBe(false);
    expect(t.calls.some((one) => one.startsWith("rerun"))).toBe(false);
  });

  it("never re-runs an old deploy: it would put its older commit back in production", async () => {
    // 202 failed a day ago; 203 deployed a newer commit an hour ago.
    const t = releasesWorld({ jobs: { "api/202/1": [job(8201, "deploy", "failure")] } });
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-backend-202", jobId: 8201, deploys: SHA.b.slice(0, 7) })).toEqual({
      status: 409,
      body: { error: "a newer run has run since" },
    });
    const opened = await t.get("/api/runners/runs/gh-backend-202");
    expect(opened.body).toMatchObject({ canRerun: false, deploys: SHA.b.slice(0, 7) });
    expect(opened.body.rerunNote).toContain("Only the newest run can be re-run");
    expect(t.calls.some((one) => one.startsWith("rerun"))).toBe(false);
  });

  it("never re-runs a deploy that a newer run followed from another branch or tag", async () => {
    // iOS Deploy ran from a release branch and could not publish; later it ran from main and published.
    const ios = (id: number, branch: string, sha: string, createdAgo: number, conclusion: string) =>
      run({ id, workflowId: 21, name: "iOS Deploy", path: ".github/workflows/ios-build.yml", event: "workflow_dispatch", branch, sha, conclusion, createdAt: ago(createdAgo) });
    const t = releasesWorld({
      workflowRuns: { "app/21": [ios(403, "main", SHA.c, HOUR, "success"), ios(402, "release/x", SHA.b, 3 * HOUR, "failure")] },
      jobs: {
        "app/402/1": [job(4021, "Detect JS vs native changes", "success"), job(4022, "Publish JS bundle via Stallion OTA", "failure")],
      },
    });
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-mobile-402", jobId: 4022, deploys: "bbbbbbb" })).toEqual({
      status: 409,
      body: { error: "a newer run has run on another branch since" },
    });
    // It asked for the workflow's newest runs on every branch, not on the release branch alone.
    expect(t.calls).toContain("workflow runs app 21");
    expect(t.calls).not.toContain("workflow runs app 21 on release/x");
    const opened = await t.get("/api/runners/runs/gh-mobile-402");
    expect(opened.body).toMatchObject({
      canRerun: false,
      deploys: "bbbbbbb",
      rerunNote: RERUN_WORDS["a newer run has run on another branch since"],
    });

    // Each tag is a branch of its own to GitHub: v1.1.0's release ran after v1.0.0's.
    const release = (id: number, tag: string, sha: string, createdAgo: number, conclusion: string) =>
      run({ id, workflowId: 31, name: "Release", path: ".github/workflows/release.yml", event: "push", branch: tag, sha, conclusion, createdAt: ago(createdAgo) });
    const tags = opsWorld({
      workflowRuns: { "site/31": [release(602, "v1.1.0", SHA.d, HOUR, "success"), release(601, "v1.0.0", SHA.c, 2 * HOUR, "failure")] },
      jobs: { "site/601/1": [job(6011, "build", "failure")] },
    });
    expect(await tags.post("/api/runners/rerun", { runnerId: "gh-web-601", jobId: 6011, deploys: "ccccccc" })).toEqual({
      status: 409,
      body: { error: "a newer run has run on another branch since" },
    });
    expect([...t.calls, ...tags.calls].some((one) => one.startsWith("rerun"))).toBe(false);
  });

  it("never re-runs a deploy once another run of it succeeded after it began", async () => {
    // 204 failed half an hour ago. Then someone re-ran 203, an hour old, and it deployed.
    const failed = deploy(204, SHA.d, 30 * MINUTE, "failure");
    const again = { ...deploy(203, SHA.c, HOUR), runAttempt: 2, startedAt: ago(10 * MINUTE), updatedAt: ago(5 * MINUTE) };
    const t = releasesWorld({
      workflowRuns: { "api/11": [failed, again] },
      jobs: { "api/204/1": [job(8401, "build", "success"), job(8402, "deploy", "failure")] },
    });
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-backend-204", jobId: 8402, deploys: "ddddddd" })).toEqual({
      status: 409,
      body: { error: "another run has succeeded since" },
    });
    const opened = await t.get("/api/runners/runs/gh-backend-204");
    expect(opened.body).toMatchObject({
      canRerun: false,
      rerunNote:
        "Another run of this workflow succeeded after this one began. Re-running this one could put its commit back in production over that one's.",
    });
    expect(t.calls.some((one) => one.startsWith("rerun"))).toBe(false);
  });

  it("asks before re-running any run not known to ship nothing, whatever its workflow is called", async () => {
    // No word in "iOS Build" says it deploys, and it may publish all the same.
    const build = run({ id: 410, workflowId: 24, name: "iOS Build", path: ".github/workflows/build.yml", event: "workflow_dispatch", branch: "main", sha: SHA.e, conclusion: "failure", createdAt: ago(20 * MINUTE) });
    // A pull request's run whose deploy job waits on the failed tests.
    const preview = run({ id: 411, workflowId: 25, name: "Checks", path: ".github/workflows/checks.yml", branch: "feature", sha: SHA.d, conclusion: "failure", createdAt: ago(10 * MINUTE) });
    const t = releasesWorld({
      workflowRuns: { "app/24": [build], "app/25": [preview] },
      jobs: {
        "app/410/1": [job(4101, "Build the app", "failure")],
        "app/411/1": [job(4111, "test", "failure"), job(4112, "Deploy to production", "skipped")],
      },
    });
    for (const [id, jobId, commit] of [[410, 4101, "eeeeeee"], [411, 4111, "ddddddd"]] as const) {
      const opened = await t.get(`/api/runners/runs/gh-mobile-${id}`);
      expect(opened.body).toMatchObject({ canRerun: true, deploys: commit });
      expect(await t.post("/api/runners/rerun", { runnerId: `gh-mobile-${id}`, jobId })).toEqual({
        status: 409,
        body: { error: "the deploy is not confirmed", commit },
      });
    }
    expect(t.calls.some((one) => one.startsWith("rerun"))).toBe(false);
  });

  it("re-runs nothing when it cannot check that the run is still the newest", async () => {
    const t = runnersWorld({ failing: new Set(["workflow runs app"]) });
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-mobile-303", jobId: 9301 })).toEqual({
      status: 409,
      body: { error: "the newest run could not be checked" },
    });
    const opened = await t.get("/api/runners/runs/gh-mobile-303");
    expect(opened.body).toMatchObject({
      canRerun: false,
      rerunNote: "Autopilot could not check that this is the newest run of its workflow.",
    });
    expect(t.tokens.some((token) => token.access === "rerun")).toBe(false);
    expect(t.calls.some((one) => one.startsWith("rerun"))).toBe(false);
  });

  it("re-runs the newest deploy only once the person agreed to the commit it deploys", async () => {
    const failed = deploy(204, SHA.d, 30 * MINUTE, "failure");
    const t = releasesWorld({
      workflowRuns: { "api/11": [failed, deploy(203, SHA.c, HOUR)] },
      jobs: { "api/204/1": [job(8401, "build", "success"), job(8402, "deploy", "failure")] },
    });
    const opened = await t.get("/api/runners/runs/gh-backend-204");
    expect(opened.body).toMatchObject({ canRerun: true, rerunNote: null, deploys: "ddddddd", failedJob: { id: 8402 } });

    expect(await t.post("/api/runners/rerun", { runnerId: "gh-backend-204", jobId: 8402 })).toEqual({
      status: 409,
      body: { error: "the deploy is not confirmed", commit: "ddddddd" },
    });
    expect((await t.post("/api/runners/rerun", { runnerId: "gh-backend-204", jobId: 8402, deploys: "ccccccc" })).status).toBe(409);
    expect(t.calls.some((one) => one.startsWith("rerun"))).toBe(false);

    const done = await t.post("/api/runners/rerun", { runnerId: "gh-backend-204", jobId: 8402, deploys: "ddddddd" });
    expect(done).toEqual({ status: 200, body: { runnerId: "gh-backend-204", jobId: 8402, status: "queued" } });
    expect(t.calls).toContain("rerun api job 8402 with token-rerun");
    expect(noted(t.deps)).toContain(
      "POST /api/runners/rerun | octo-cat re-ran job 8402 of run 204 in api, which may deploy ddddddd",
    );
  });

  it("names GitHub when the re-run is refused", async () => {
    const t = runnersWorld({ failing: new Set(["rerun"]) });
    expect(await t.post("/api/runners/rerun", { runnerId: "gh-mobile-303", jobId: 9301 })).toEqual({
      status: 502,
      body: { error: "upstream", connector: "GitHub" },
    });
  });
});

describe("marking a run as flaky", () => {
  it("keeps the mark in the bucket's settings, shows it on the run, and takes it off again", async () => {
    const t = runnersWorld();
    expect(await t.post("/api/runners/flaky", { runnerId: "gh-mobile-303", flaky: true })).toEqual({
      status: 200,
      body: { runnerId: "gh-mobile-303", flaky: true },
    });
    expect(t.config.saved.flaky).toEqual({ v: 1, runs: [{ id: "gh-mobile-303", by: "octo-cat", at: ago(0) }] });
    const list = await t.get("/api/runners");
    expect(list.body.runs.find((row: { id: string }) => row.id === "gh-mobile-303").flaky).toBe(true);
    expect((await t.get("/api/runners/runs/gh-mobile-303")).body.flaky).toBe(true);
    await t.post("/api/runners/flaky", { runnerId: "gh-mobile-303", flaky: false });
    expect(t.config.saved.flaky).toEqual({ v: 1, runs: [] });
  });

  it("refuses while there is no bucket to keep it in, and a body that is not a run", async () => {
    const t = runnersWorld();
    t.deps.ui.store = null;
    expect(await t.post("/api/runners/flaky", { runnerId: "gh-mobile-303", flaky: true })).toEqual({
      status: 409,
      body: { error: "Autopilot has no bucket to keep the setting in yet" },
    });
    expect((await t.post("/api/runners/flaky", { runnerId: "agent-x", flaky: true })).status).toBe(400);
  });

  it("marks only a run GitHub has, and names GitHub when it cannot be asked", async () => {
    const t = runnersWorld();
    expect(await t.post("/api/runners/flaky", { runnerId: "gh-mobile-999", flaky: true })).toEqual({
      status: 404,
      body: { error: "no such run" },
    });
    expect(t.config.saved.flaky).toBeUndefined();
    t.ops.failing.add("actions app");
    expect(await t.post("/api/runners/flaky", { runnerId: "gh-mobile-303", flaky: true })).toEqual({
      status: 502,
      body: { error: "upstream", connector: "GitHub" },
    });
    expect(t.config.saved.flaky).toBeUndefined();
  });

  it("never writes over saved marks it cannot read", async () => {
    const odd = { v: 1, runs: [{ id: "gh-web-1", by: "a", at: "t" }, { id: 4 }] };
    const t = runnersWorld();
    t.config.saved.flaky = structuredClone(odd);
    expect(await t.post("/api/runners/flaky", { runnerId: "gh-mobile-303", flaky: true })).toEqual({
      status: 409,
      body: { error: "the saved flaky marks cannot be read" },
    });
    expect(t.config.saved.flaky).toEqual(odd);

    // A file that is not JSON at all: the bucket's read fails with a SyntaxError.
    const writes = t.deps.ui.ops.writes!;
    let wrote = false;
    t.deps.ui.ops.writes = {
      getJsonTagged: async () => {
        throw new SyntaxError("Unexpected token");
      },
      putJsonIf: async (key) => {
        checkedKey(key);
        wrote = true;
        return "written";
      },
    };
    expect((await t.post("/api/runners/flaky", { runnerId: "gh-mobile-303", flaky: false })).body).toEqual({
      error: "the saved flaky marks cannot be read",
    });
    expect(wrote).toBe(false);
    t.deps.ui.ops.writes = writes;
    expect(noted(t.deps).some((line) => line.includes("The saved flaky marks were left as they are"))).toBe(true);
  });

  it("keeps both of two marks made at once: the one that writes second reads the first and adds to it", async () => {
    const t = runnersWorld();
    const writes = t.deps.ui.ops.writes!;
    // Both read the marks before either writes them.
    let reads = 0;
    let bothRead = () => {};
    const met = new Promise<void>((resolve) => (bothRead = resolve));
    t.deps.ui.ops.writes = {
      getJsonTagged: async (key) => {
        const read = await writes.getJsonTagged(key);
        reads += 1;
        if (reads === 2) bothRead();
        if (reads <= 2) await met;
        return read;
      },
      putJsonIf: (key, value, condition) => writes.putJsonIf(key, value, condition),
    };
    const answers = await Promise.all([
      t.post("/api/runners/flaky", { runnerId: "gh-mobile-303", flaky: true }),
      t.post("/api/runners/flaky", { runnerId: "gh-mobile-301", flaky: true }),
    ]);
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    // One write lost to the other, read the marks again, and laid its mark over them.
    expect(reads).toBe(3);
    const ids = (t.config.saved.flaky as { runs: { id: string }[] }).runs.map((mark) => mark.id);
    expect(ids.sort()).toEqual(["gh-mobile-301", "gh-mobile-303"]);
    const list = await t.get("/api/runners");
    const marked = list.body.runs.filter((row: { flaky: boolean }) => row.flaky).map((row: { id: string }) => row.id);
    expect(marked.sort()).toEqual(["gh-mobile-301", "gh-mobile-303"]);
  });

  it("says so when other marks keep landing first, rather than write over them", async () => {
    const t = runnersWorld();
    const writes = t.deps.ui.ops.writes!;
    let tries = 0;
    t.deps.ui.ops.writes = {
      getJsonTagged: (key) => writes.getJsonTagged(key),
      putJsonIf: async (key) => {
        checkedKey(key);
        tries += 1;
        return null;
      },
    };
    expect(await t.post("/api/runners/flaky", { runnerId: "gh-mobile-303", flaky: true })).toEqual({
      status: 409,
      body: { error: "the flaky marks kept changing" },
    });
    expect(tries).toBe(FLAKY_TRIES);
  });

  it("reads well-formed marks from the setting, and writes only over a setting it can read whole", () => {
    expect(readFlakyMarks({ runs: [{ id: "gh-web-1", by: "a", at: "t" }, { id: 4 }, "x"] })).toEqual([
      { id: "gh-web-1", by: "a", at: "t" },
    ]);
    expect(readFlakyMarks(null)).toEqual([]);
    expect(savedFlakyMarks(null)).toEqual([]);
    expect(savedFlakyMarks({ v: 1, runs: [{ id: "gh-web-1", by: "a", at: "t" }] })).toEqual([{ id: "gh-web-1", by: "a", at: "t" }]);
    expect(savedFlakyMarks({ v: 1, runs: [{ id: "gh-web-1", by: "a", at: "t" }, "x"] })).toBeNull();
    expect(savedFlakyMarks({ v: 2, runs: [] })).toBeNull();
    expect(savedFlakyMarks({ runs: [] })).toBeNull();
    expect(savedFlakyMarks([])).toBeNull();
  });
});

describe("tickets for checks on pull requests", () => {
  it("asks for one ticket per repository, each with the id made from what it is for, and no label", async () => {
    const t = runnersWorld();
    const first = await t.post("/api/runners/tickets", { repos: ["backend", "web"] });
    expect(first).toEqual({
      status: 200,
      body: {
        created: [
          { repo: "backend", key: "ENG-900", url: "https://linear.app/acme/issue/ENG-900" },
          { repo: "web", key: "ENG-901", url: "https://linear.app/acme/issue/ENG-901" },
        ],
        skipped: [],
      },
    });
    expect(t.ops.made.map(({ id, teamKey, title }) => ({ id, teamKey, title }))).toEqual([
      { id: ticketIdFor("pr-checks/backend"), teamKey: "ENG", title: "[BE] Run checks on pull requests" },
      { id: ticketIdFor("pr-checks/web"), teamKey: "ENG", title: "[FE-web] Run checks on pull requests" },
    ]);
    expect(t.ops.made[0]!.description).toContain("acme/api has no GitHub Actions workflow");
    expect(t.asked.some((line) => line.startsWith("linear label"))).toBe(false);

    // A second press asks again with the same ids, so Linear names the tickets it made: see
    // "the ticket Runners makes" below for how the maker holds to that against Linear itself.
    const again = await t.post("/api/runners/tickets", { repos: ["backend", "web"] });
    expect(again.body).toEqual({ created: [], skipped: [{ repo: "backend", key: "ENG-900" }, { repo: "web", key: "ENG-901" }] });
    expect(t.ops.made.slice(2).map(({ id }) => id)).toEqual([ticketIdFor("pr-checks/backend"), ticketIdFor("pr-checks/web")]);
    const list = await t.get("/api/runners");
    expect(list.body.checkTickets).toEqual([
      { repo: "backend", key: "ENG-900", url: "https://linear.app/acme/issue/ENG-900" },
      { repo: "web", key: "ENG-901", url: "https://linear.app/acme/issue/ENG-901" },
    ]);
  });

  it("skips a repository that already has an open ticket with that title", async () => {
    const open = {
      id: "issue-7",
      identifier: "ENG-77",
      title: "[BE] Run checks on pull requests",
      description: "",
      url: "https://linear.app/acme/issue/ENG-77",
      updatedAt: ago(DAY),
      priority: 0,
      stateName: "Todo",
      stateType: "unstarted",
      labels: [],
      children: 0,
    };
    const t = runnersWorld({}, { open: [open] });
    const { body } = await t.post("/api/runners/tickets", { repos: ["backend"] });
    expect(body).toEqual({ created: [], skipped: [{ repo: "backend", key: "ENG-77" }] });
    expect(t.ops.made).toEqual([]);
  });

  it("refuses a repository that runs checks already, and a list that names none", async () => {
    const t = runnersWorld();
    expect(await t.post("/api/runners/tickets", { repos: ["mobile"] })).toEqual({
      status: 409,
      body: { error: "that repository runs checks already" },
    });
    expect((await t.post("/api/runners/tickets", { repos: [] })).status).toBe(400);
    expect((await t.post("/api/runners/tickets", { repos: ["web", "web"] })).status).toBe(400);
    expect((await t.post("/api/runners/tickets", { repos: ["ios"] })).status).toBe(400);
  });

  it("says so when the checks could not be read, rather than that the repository runs them", async () => {
    const t = runnersWorld({}, { treeError: new Error("GitHub is down") });
    expect(await t.post("/api/runners/tickets", { repos: ["web"] })).toEqual({
      status: 503,
      body: { error: "the checks could not be read" },
    });
    expect(t.ops.made).toEqual([]);
  });

  it("names Linear when it cannot make them", async () => {
    const t = runnersWorld({ failing: new Set(["tickets"]) });
    expect(await t.post("/api/runners/tickets", { repos: ["web"] })).toEqual({
      status: 502,
      body: { error: "upstream", connector: "Linear" },
    });
  });

  it("makes each ticket's id from what it is for, as a version 4 UUID", () => {
    const id = ticketIdFor("pr-checks/web");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(ticketIdFor("pr-checks/web")).toBe(id);
    expect(ticketIdFor("pr-checks/backend")).not.toBe(id);
  });
});

/**
 * Linear's GraphQL endpoint, faked at fetch, answering what linear-write asks: what it was
 * asked, the issues it has by id, and how it answers for an id it does not have.
 */
function fakeLinear(o: { notFound?: "in errors" | "as 400"; otherCaller?: boolean; byIdFails?: boolean } = {}) {
  const asked: { query: string; variables: Record<string, any>; authorization: string | null }[] = [];
  const issues = new Map<string, { id: string; identifier: string; url: string; title: string; description: string }>();
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const issueOf = (input: { id: string; title: string; description: string }, key: string) => ({
    id: input.id,
    identifier: key,
    url: `https://linear.app/acme/issue/${key}`,
    title: input.title,
    description: input.description,
  });
  const fetchImpl = async (_url: string, init?: RequestInit) => {
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, any> };
    asked.push({ query, variables, authorization: new Headers(init?.headers).get("authorization") });
    if (query.includes("query AutopilotTicket(")) {
      if (o.byIdFails) return answer({ errors: [{ message: "Authentication required" }] }, 401);
      const issue = issues.get(variables.id);
      if (issue) {
        return answer({
          data: {
            issue: {
              ...issue,
              trashed: null,
              archivedAt: null,
              team: { key: "ENG" },
              state: { type: "backlog" },
              labels: { nodes: [] },
              children: { nodes: [] },
            },
          },
        });
      }
      if (o.notFound === "as 400") return answer({ errors: [{ message: "Entity not found: Issue" }] }, 400);
      return answer({ data: null, errors: [{ message: "Entity not found: Issue", extensions: { code: "INPUT_ERROR" } }] });
    }
    if (query.includes("query AutopilotTeam(")) {
      return answer({ data: { teams: { nodes: [{ id: "team-ski", key: variables.key }] } } });
    }
    if (query.includes("mutation AutopilotCreateIssue(")) {
      const input = variables.input as { id: string; title: string; description: string };
      if (o.otherCaller) {
        // Another call made it a moment ago, and Linear refuses a second ticket with its id.
        issues.set(input.id, issueOf(input, "ENG-77"));
        return answer({ errors: [{ message: "Argument Validation Error: id must be unique" }] }, 400);
      }
      const issue = issueOf(input, `ENG-${900 + issues.size}`);
      issues.set(input.id, issue);
      return answer({ data: { issueCreate: { success: true, issue: { id: issue.id, identifier: issue.identifier, url: issue.url } } } });
    }
    throw new Error(`not faked: ${query}`);
  };
  const named = (name: string) => asked.filter((one) => one.query.includes(` ${name}(`));
  return { asked, issues, fetchImpl, named, creates: () => named("AutopilotCreateIssue") };
}

describe("the ticket Runners makes", () => {
  const ask = { id: ticketIdFor("pr-checks/web"), teamKey: "ENG", title: "[FE-web] Run checks on pull requests", description: "Add checks." };
  const key = async () => "linear-key-for-tests";
  const nameOf = (query: string) => /(?:query|mutation) (\w+)/.exec(query)?.[1];

  it("asks Linear for it with its own id and no label, as every ticket Autopilot makes is made", async () => {
    const linear = fakeLinear();
    const made = await linearTickets(key, linear.fetchImpl).create(ask);
    expect(made).toEqual({ key: "ENG-900", url: "https://linear.app/acme/issue/ENG-900", made: true });
    // linear-write's own reads and its one way to make a ticket.
    expect(linear.asked.map((one) => nameOf(one.query))).toEqual(["AutopilotTicket", "AutopilotTeam", "AutopilotCreateIssue"]);
    expect(linear.creates().map((one) => one.variables.input)).toEqual([
      { id: ask.id, teamId: "team-ski", title: ask.title, description: ask.description },
    ]);
    expect(linear.asked.some((one) => /issueAddLabel|labelIds/.test(one.query + JSON.stringify(one.variables)))).toBe(false);
    expect(linear.asked.every((one) => one.authorization === "linear-key-for-tests")).toBe(true);
  });

  it("keeps the ids it made before it went through linear-write, so it finds the tickets made then", () => {
    expect(ticketIdFor("pr-checks/web")).toBe("b1952f12-0d7d-4f76-8b40-ccd11db25f97");
  });

  it("finds the ticket it made when asked again with the same id, and makes no second", async () => {
    const linear = fakeLinear();
    const tickets = linearTickets(key, linear.fetchImpl);
    await tickets.create(ask);
    expect(await tickets.create(ask)).toEqual({ key: "ENG-900", url: "https://linear.app/acme/issue/ENG-900", made: false });
    expect(linear.creates()).toHaveLength(1);
    expect(linear.issues.size).toBe(1);
  });

  it("answers with the other call's ticket when Linear refuses its id as taken", async () => {
    const linear = fakeLinear({ otherCaller: true });
    expect(await linearTickets(key, linear.fetchImpl).create(ask)).toEqual({
      key: "ENG-77",
      url: "https://linear.app/acme/issue/ENG-77",
      made: false,
    });
    expect(linear.named("AutopilotTicket").map((one) => one.variables.id)).toEqual([ask.id, ask.id]);
  });

  it("takes either of Linear's not-found answers as no ticket yet, and fails on any other error", async () => {
    const as400 = fakeLinear({ notFound: "as 400" });
    expect((await linearTickets(key, as400.fetchImpl).create(ask)).made).toBe(true);
    const inErrors = fakeLinear({ notFound: "in errors" });
    expect((await linearTickets(key, inErrors.fetchImpl).create(ask)).made).toBe(true);
    const refused = fakeLinear({ byIdFails: true });
    await expect(linearTickets(key, refused.fetchImpl).create(ask)).rejects.toThrow(/401/);
    expect(refused.creates()).toEqual([]);
  });
});

// --- Releases and Environments ----------------------------------------------------------

const pull = (number: number, mergedAgo: number, change: Partial<ShippedPull> = {}): ShippedPull => ({
  number,
  title: `Change ${number}`,
  url: `https://github.com/acme/api/pull/${number}`,
  mergedAt: ago(mergedAgo),
  mergeSha: null,
  author: "dev",
  branch: `change-${number}`,
  body: "",
  ...change,
});

const deploy = (id: number, sha: string, startedAgo: number, conclusion: string | null = "success") =>
  run({
    id,
    workflowId: 11,
    name: "ECS Backend Deployment",
    path: ".github/workflows/ecs-deployment.yaml",
    event: "push",
    branch: "main",
    sha,
    status: conclusion === null ? "in_progress" : "completed",
    conclusion,
    createdAt: ago(startedAgo),
    url: `https://github.com/acme/api/actions/runs/${id}`,
  });

const API_SERVICE: ApiService = {
  status: "ACTIVE",
  desired: 1,
  running: 1,
  pending: 0,
  deployments: [
    {
      status: "PRIMARY",
      rollout: "COMPLETED",
      rolloutReason: null,
      revision: 57,
      desired: 1,
      running: 1,
      failedTasks: 0,
      createdAt: ago(HOUR - MINUTE),
      updatedAt: ago(HOUR - 5 * MINUTE),
    },
  ],
  tags: [`gateway-service-${SHA.c.slice(0, 7)}-1764900000`],
};

const amplifyJob = (id: string, status: string, startedAgo: number, commit = SHA.d): AmplifyJob => ({
  id,
  commitId: commit,
  commitMessage: "Merge",
  commitTime: ago(startedAgo + MINUTE),
  startTime: ago(startedAgo),
  endTime: status === "SUCCEED" ? ago(startedAgo - 4 * MINUTE) : null,
  status,
  type: "WEB_HOOK",
});

function releasesWorld(o: Partial<OpsWorld> = {}, change: Partial<World> = {}, options = {}) {
  return opsWorld(
    {
      workflows: {
        "api": [{ id: 11, name: "ECS Backend Deployment", path: ".github/workflows/ecs-deployment.yaml", state: "active" }],
        app: [
          { id: 21, name: "iOS Deploy", path: ".github/workflows/ios-build.yml", state: "active" },
          { id: 22, name: "Android Release", path: ".github/workflows/android-release.yml", state: "active" },
          { id: 23, name: "Test", path: ".github/workflows/test.yml", state: "active" },
        ],
      },
      workflowRuns: {
        "api/11": [deploy(203, SHA.c, HOUR), deploy(202, SHA.b, DAY, "failure"), deploy(201, SHA.a, 2 * DAY)],
        "app/21": [run({ id: 401, workflowId: 21, event: "workflow_dispatch", branch: "main", sha: SHA.e, createdAt: ago(5 * DAY) })],
        "app/22": [
          run({ id: 501, workflowId: 22, event: "push", branch: "main", sha: SHA.e, createdAt: ago(5 * DAY) }),
        ],
      },
      jobs: {
        "app/401/1": [
          job(1, "Detect JS vs native changes", "success"),
          job(2, "Publish JS bundle via Stallion OTA", "success"),
          job(3, "Build & upload to TestFlight (Blacksmith)", "skipped"),
        ],
      },
      pulls: {
        "api": [
          pull(30, HOUR + MINUTE, {
            title: "Part of ENG-611: refund gate",
            branch: "autopilot/eng-611-refunds",
            mergeSha: SHA.c,
            body: "## Summary\nAdds the refund gate, so a refund waits for review.\n\n## Tests\nAll pass.",
          }),
          pull(20, DAY + MINUTE, {
            title: "Fix the login redirect",
            branch: "ENG-600-login",
            mergeSha: SHA.b,
            body: "Part of ENG-600. Sends people back to the page they came from.\n\nMore below.",
          }),
          pull(10, 2 * DAY + MINUTE, { mergeSha: SHA.a }),
        ],
      },
      heads: { "api": SHA.c, site: SHA.e, app: "f".repeat(40) },
      api: API_SERVICE,
      targets: { healthy: 1, total: 1, others: {} },
      checkers: { api: { healthy: 16, total: 16 }, web: { healthy: 15, total: 16 } },
      uptime: { api: { percent: 99.954, hours: 168 }, web: { percent: 100, hours: 31 } },
      amplify: [amplifyJob("12", "SUCCEED", 3 * HOUR), amplifyJob("11", "FAILED", 2 * DAY, SHA.e)],
      ...o,
    },
    {
      pulls: { 30: { number: 30, url: "", state: "merged", endedAt: ago(HOUR), mergedBy: "octo-cat" } as PullState },
      ...change,
    },
    options,
  );
}

describe("Releases", () => {
  it("logs each deploy with what it shipped, and ECS names the one that is live", async () => {
    const { status, body } = await releasesWorld().get("/api/releases");
    expect(status).toBe(200);
    expect(body.releases.map((release: { id: string; state: string }) => `${release.id} ${release.state}`)).toEqual([
      "backend-ecs-203 live",
      "web-amplify-12 live",
      "backend-ecs-202 failed",
      "backend-ecs-201 replaced",
      "web-amplify-11 failed",
      "mobile-ota-401 live",
    ]);
    const live = body.releases[0];
    expect(live).toMatchObject({
      repo: "backend",
      via: "ecs",
      commit: SHA.c.slice(0, 7),
      commitUrl: `https://github.com/acme/api/commit/${SHA.c}`,
      outcome: "ECS rollout completed",
      detail: "task definition revision 57",
      at: ago(HOUR),
      url: "https://github.com/acme/api/actions/runs/203",
      branch: null,
      pullsMore: false,
    });
    // The failed deploy shipped nothing: its pull request went out with the next one.
    expect(live.pulls).toEqual([
      {
        number: 30,
        title: "Part of ENG-611: refund gate",
        url: "https://github.com/acme/api/pull/30",
        author: "dev",
        mergedBy: "octo-cat",
        mergedAt: ago(HOUR + MINUTE),
        tickets: ["ENG-611"],
        notes: "Adds the refund gate, so a refund waits for review.",
      },
      expect.objectContaining({ number: 20, tickets: ["ENG-600"], notes: "Part of ENG-600. Sends people back to the page they came from." }),
    ]);
    expect(body.releases[2].pulls.map((one: { number: number }) => one.number)).toEqual([20]);
    expect(body.releases[3]).toMatchObject({ outcome: "Deployed to ECS", pullsMore: true });
    expect(body.releases[5]).toMatchObject({ via: "ota", outcome: "OTA update published", commit: SHA.e.slice(0, 7) });
  });

  it("says how each repository ships, and how old each part is", async () => {
    const { body } = await releasesWorld().get("/api/releases");
    expect(body.ships).toEqual([
      { repo: "backend", via: "ecs", when: "merge" },
      { repo: "mobile", via: "ota", when: "hand" },
      { repo: "web", via: "amplify", when: "merge" },
    ]);
    expect(body.next).toEqual([]);
    expect(body.since).toBe(ago(30 * DAY));
    for (const key of ["backend", "mobile", "web", "next"]) {
      expect(body.sources[key], key).toEqual({ at: ago(0), failed: false, off: false });
    }
  });

  it("takes the newest deploy that worked as live when ECS cannot be read, and says AWS failed", async () => {
    const { body } = await releasesWorld({ failing: new Set(["production"]) }).get("/api/releases");
    expect(body.releases[0]).toMatchObject({ id: "backend-ecs-203", state: "live", outcome: "Deployed to ECS", detail: null });
    expect(body.releases.some((release: { repo: string }) => release.repo === "web")).toBe(false);
    expect(body.sources.web).toMatchObject({ failed: true });
  });

  it("tells an OTA update from a TestFlight upload by the job that ran", () => {
    expect(iosDeliveryOf([job(1, "Publish JS bundle via Stallion OTA", "skipped"), job(2, "Build & upload to TestFlight", "success")])).toEqual({
      via: "testflight",
      state: "done",
    });
    expect(iosDeliveryOf([job(1, "Publish JS bundle via Stallion OTA", "failure"), job(2, "Build & upload to TestFlight", "skipped")])).toEqual({
      via: "ota",
      state: "failed",
    });
    expect(iosDeliveryOf([job(1, "Detect JS vs native changes", "success")])).toBeNull();
  });
});

describe("Environments", () => {
  it("shows each service where it runs, the commit it runs, its uptime and its health", async () => {
    const { status, body } = await releasesWorld().get("/api/environments");
    expect(status).toBe(200);
    expect(body.services).toEqual([
      {
        key: "api",
        name: "API",
        host: "api.example.com",
        place: "api.example.com",
        runsOn: "ECS · acme-production",
        state: "1 of 1 tasks · rollout completed",
        at: ago(HOUR - MINUTE),
        commit: SHA.c.slice(0, 7),
        commitUrl: `https://github.com/acme/api/commit/${SHA.c.slice(0, 7)}`,
        uptime: 99.95,
        uptimeDays: 7,
        health: "healthy",
        healthNote: "Route 53: 16 of 16 checkers · 1 of 1 targets healthy",
        byHand: false,
      },
      {
        key: "website",
        name: "Website",
        host: "example.com",
        place: "example.com",
        runsOn: "Amplify · main",
        state: "Last build succeeded",
        at: ago(3 * HOUR - 4 * MINUTE),
        commit: SHA.d.slice(0, 7),
        commitUrl: `https://github.com/acme/site/commit/${SHA.d}`,
        uptime: 100,
        uptimeDays: 1.3,
        health: "healthy",
        healthNote: "Route 53: 15 of 16 checkers",
        byHand: false,
      },
      expect.objectContaining({ key: "ios", state: "OTA update published", commit: SHA.e.slice(0, 7), health: "unknown", byHand: true, uptime: null }),
      expect.objectContaining({ key: "android", state: "Release APK built", place: "Play Console", byHand: true }),
    ]);
    expect(body.overall).toBe("healthy");
    expect(body.sync).toEqual([
      { repo: "backend", inSync: true },
      { repo: "mobile", inSync: false },
      { repo: "web", inSync: false },
    ]);
    expect(body.lastDeploy).toEqual({ repo: "backend", at: ago(HOUR), tickets: ["ENG-611", "ENG-600"], by: "octo-cat" });
    expect(body.sources.aws).toEqual({ at: ago(0), failed: false, off: false });
  });

  it("names production's own cluster and addresses as the install sets them, and none it did not set", async () => {
    const world = releasesWorld();
    world.deps.env = { ...world.deps.env, ui: { ...world.deps.env.ui, prodCluster: "acme-prod", prodApiHost: undefined, prodWebHost: undefined } };
    const { body } = await world.get("/api/environments");
    expect(body.services[0]).toMatchObject({ key: "api", runsOn: "ECS · acme-prod", host: null, place: "Address not set" });
    expect(body.services[1]).toMatchObject({ key: "website", host: null, place: "Address not set" });
  });

  it("takes production's cluster and addresses from the install seed where the install sets none, and a set variable wins", async () => {
    const world = releasesWorld();
    world.deps.env = { ...world.deps.env, ui: { ...world.deps.env.ui, prodCluster: undefined, prodApiHost: "api.other.example", prodWebHost: undefined } };
    world.config.saved["install-seed"] = { production: { cluster: "arn:aws:ecs:us-east-1:111111111111:cluster/acme-live", apiHost: "api.example.com", webHost: "example.com" } };
    const { body } = await world.get("/api/environments");
    expect(body.services[0]).toMatchObject({ key: "api", runsOn: "ECS · acme-live", host: "api.other.example", place: "api.other.example" });
    expect(body.services[1]).toMatchObject({ key: "website", host: "example.com", place: "example.com" });
  });

  it("goes on without the seed when the bucket cannot give it, and tries again a minute later", async () => {
    const world = releasesWorld();
    world.deps.env = { ...world.deps.env, ui: { ...world.deps.env.ui, prodCluster: undefined, prodApiHost: undefined, prodWebHost: undefined } };
    const store = world.deps.ui.store!;
    let reads = 0;
    world.deps.ui.store = {
      ...store,
      get: ((name: Parameters<typeof store.get>[0]) =>
        name === "install-seed" ? (reads++, Promise.reject(new Error("bucket down"))) : store.get(name)) as typeof store.get,
    };
    const { status, body } = await world.get("/api/environments");
    expect(status).toBe(200);
    expect(body.services[0]).toMatchObject({ key: "api", host: null, place: "Address not set" });
    await world.get("/api/environments");
    expect(reads).toBe(1);
    expect(noted(world.deps).filter((line) => line.startsWith("install seed | config/install-seed.json could not be read"))).toHaveLength(1);
    world.later(60_000);
    await world.get("/api/environments");
    expect(reads).toBe(2);
  });

  it("reads production's cluster each time AWS is asked, so one the seed gives after the start is used", () => {
    const { deps } = setup();
    const env = { ...deps.env, ui: { readonlyRoleArn: "arn:aws:iam::111111111111:role/readonly" } };
    const port = opsPort({ env, secrets: deps.secrets, now: deps.now, objects: null });
    const places = (port.production as unknown as { places: { cluster: string } }).places;
    expect(places.cluster).toBe(env.clusterArn);
    (env.ui as { prodCluster?: string }).prodCluster = "acme-live";
    expect(places.cluster).toBe("acme-live");
  });

  it("with no seed and nothing set, says the addresses are not set", async () => {
    const world = releasesWorld();
    world.deps.env = { ...world.deps.env, ui: { ...world.deps.env.ui, prodCluster: undefined, prodApiHost: undefined, prodWebHost: undefined } };
    const { status, body } = await world.get("/api/environments");
    expect(status).toBe(200);
    expect(body.services[0]).toMatchObject({ key: "api", host: null, place: "Address not set" });
    expect(body.services[1]).toMatchObject({ key: "website", host: null, place: "Address not set" });
  });

  it("says what is not set up rather than guess, and still shows the apps", async () => {
    const { body } = await releasesWorld({}, {}, { production: false }).get("/api/environments");
    expect(body.services[0]).toMatchObject({ key: "api", state: "Not set up yet", health: "unknown", commit: null, uptime: null });
    expect(body.services[1]).toMatchObject({ key: "website", state: "Not set up yet", health: "unknown" });
    expect(body.services[2]).toMatchObject({ key: "ios", state: "OTA update published" });
    expect(body.overall).toBe("unknown");
    expect(body.sources.aws).toEqual({ at: null, failed: false, off: true });
    expect(body.sync[0]).toEqual({ repo: "backend", inSync: null });
  });

  it("calls a service down or degraded by its checkers and targets", () => {
    expect(checkersHealth({ healthy: 16, total: 16 })).toBe("healthy");
    expect(checkersHealth({ healthy: 8, total: 16 })).toBe("degraded");
    expect(checkersHealth({ healthy: 2, total: 16 })).toBe("down");
    expect(checkersHealth({ healthy: 0, total: 0 })).toBe("unknown");
    expect(targetsHealth({ healthy: 0, total: 2, others: { unhealthy: 2 } })).toBe("down");
    expect(targetsHealth({ healthy: 1, total: 2, others: { draining: 1 } })).toBe("degraded");
    expect(worstOf(["healthy", "unknown", "degraded"])).toBe("degraded");
    expect(worstOf(["unknown"])).toBe("unknown");
  });
});

describe("Home's production card", () => {
  it("gives the API, the website and the iOS app, each with its health and state", async () => {
    const t = releasesWorld();
    expect(await productionSummary(t.deps)).toEqual({
      services: [
        { key: "api", name: "API", host: "api.example.com", health: "healthy", state: "1 of 1 tasks · rollout completed" },
        { key: "website", name: "Website", host: "example.com", health: "healthy", state: "Last build succeeded" },
        { key: "ios", name: "iOS app", host: null, health: "unknown", state: "OTA update published" },
      ],
      generatedAt: ago(0),
    });
  });

  it("reads only production and the iOS app's deliveries, not the rest of Releases", async () => {
    const t = releasesWorld();
    await productionSummary(t.deps);
    expect(t.calls.filter((one) => /^(pulls|head|runs) /.test(one))).toEqual([]);
    expect(t.calls.filter((one) => one.startsWith("workflow runs"))).toEqual(["workflow runs app 21"]);
  });

  it("is stamped with its oldest read, and gives health as not known when AWS could not be read", async () => {
    const t = releasesWorld();
    await productionSummary(t.deps);
    t.later(2 * MINUTE);
    t.ops.failing.add("production");
    const card = (await productionSummary(t.deps))!;
    // Production's last answer is from two minutes ago: so is the card's.
    expect(card.generatedAt).toBe(ago(0));
    expect(card.services.map(({ key, health }) => `${key} ${health}`)).toEqual(["api unknown", "website unknown", "ios unknown"]);
    expect(card.services[0]!.state).toBe("1 of 1 tasks · rollout completed");
  });

  it("is stamped with the oldest read of what it shows, not the list of workflows kept for longer", async () => {
    // The deliveries are read again after a minute; the list of workflows is kept for ten.
    const t = releasesWorld();
    await productionSummary(t.deps);
    t.later(2 * MINUTE);
    expect((await productionSummary(t.deps))!.generatedAt).toBe(ago(-2 * MINUTE));

    // The API's service could not be read this time: its state is the one read before, and so is the stamp.
    t.later(MINUTE);
    t.ops.failing.add("api service");
    const card = (await productionSummary(t.deps))!;
    expect(card.services[0]).toMatchObject({ key: "api", state: "1 of 1 tasks · rollout completed", health: "healthy" });
    expect(card.generatedAt).toBe(ago(-2 * MINUTE));

    // A health that could not be read is not shown, so how old it is does not count.
    t.ops.failing.delete("api service");
    t.ops.failing.add("checkers api");
    t.later(MINUTE);
    const next = (await productionSummary(t.deps))!;
    expect(next.services[0]!.health).toBe("unknown");
    expect(next.generatedAt).toBe(ago(-4 * MINUTE));
  });

  it("gives one service's health as not known when only its health could not be read", async () => {
    const t = releasesWorld({ failing: new Set(["checkers api"]) });
    const card = (await productionSummary(t.deps))!;
    expect(card.services.map(({ key, health }) => `${key} ${health}`)).toEqual(["api unknown", "website healthy", "ios unknown"]);
  });

  it("is null when nothing about production can be read", async () => {
    const t = releasesWorld(
      { failing: new Set(["actions app", "actions api", "actions site"]) },
      {},
      { production: false },
    );
    t.deps.ui.ops.shipped = () => ({
      mergedPulls: async () => {
        throw new Error("down");
      },
      headSha: async () => {
        throw new Error("down");
      },
    });
    expect(await productionSummary(t.deps as Deps)).toBeNull();
  });
});

// --- The rules --------------------------------------------------------------------------

describe("what the area reads, by rules", () => {
  it("takes a pull request's own summary for its notes", () => {
    expect(summaryOf("## Summary\n- Adds the **refund** gate.\n- See [the doc](https://example.com).\n\n## Tests\nok")).toBe(
      "Adds the refund gate. See the doc.",
    );
    expect(summaryOf("Part of ENG-587. Adds the rating.\n\nDetails")).toBe("Part of ENG-587. Adds the rating.");
    expect(summaryOf("<!-- template -->\n\n## What\n\nFixes ghp_abcdefghijklmnopqrstuvwxyz0123 leak")).not.toContain("ghp_");
    expect(summaryOf("")).toBeNull();
    expect(summaryOf("## Summary\n(none given)")).toBeNull();
    const long = summaryOf(`## Summary\n${"word ".repeat(200)}`)!;
    expect(long.length).toBeLessThanOrEqual(401);
    expect(long.endsWith("…")).toBe(true);
  });

  it("masks a pull request's text before it takes markdown's marks out", () => {
    // Taking the underscores out first would leave "ghpabc…" and "linapi…", which no shape knows.
    const notes = summaryOf(
      "## Summary\nCalls with ghp_abcdefghijklmnopqrstuvwxyz0123 and lin_api_abcdefghijklmnopqrstuvwxyz, **then** stops.",
    )!;
    expect(notes).toBe("Calls with [redacted] and [redacted], then stops.");
    // An underscore marks emphasis only at a word's edge.
    expect(summaryOf("Renames user_id to account_id in _the_ table, __init__ too.")).toBe(
      "Renames user_id to account_id in the table, init too.",
    );
  });

  it("keeps the log's lines up to the last error mark", () => {
    expect(logTail("a\n##[error]bad\nafter")).toBe("a\nError: bad");
    expect(logTail("only\nlines")).toBe("only\nlines");
    expect(logTail(null)).toBeNull();
  });

  it("cleans the whole log before it cuts it to its last lines", () => {
    // A private key whose first line falls just above the 40 lines shown: cut first, the
    // masking would no longer know the rest of it as a key.
    const key = [
      "-----BEGIN RSA PRIVATE KEY-----",
      ...Array.from({ length: 45 }, (_, i) => `MIIEowIBAAKCAQEA${String(i).padStart(2, "0")}keymaterialkeymaterial`),
      "-----END RSA PRIVATE KEY-----",
    ];
    const log = ["2026-12-05T10:00:00.0000000Z Writing the key", ...key, "2026-12-05T10:00:09.0000000Z ##[error]Process completed with exit code 1."];
    const shown = logTail(log.join("\n"))!;
    expect(shown).not.toContain("keymaterial");
    expect(shown).not.toContain("PRIVATE KEY");
    expect(shown).toBe("Writing the key\n[redacted]\nError: Process completed with exit code 1.");

    // The end of a longer log may begin inside a key whose first line GitHub's cut left out.
    const cut = [...key.slice(10), "Run tests", "##[error]failed"].join("\n");
    expect(logTail(cut)).toBe("Run tests\nError: failed");
    // ...and the log may end before the key does, each line with its time as GitHub writes it.
    const body = Array.from({ length: 60 }, (_, i) => `${String(i).padStart(2, "0")}${"Qk9keW1hdGVyaWFsCg".repeat(4)}`.slice(0, 64));
    const noEnd = ["", ...body, "Zm9vYmFy"].map((line, i) => `2026-12-05T10:00:${String(i % 60).padStart(2, "0")}.0000000Z ${line}`.trimEnd());
    expect(logTail(noEnd.slice(1).join("\n"))).toBeNull();
    const after = [...noEnd.slice(1), "2026-12-05T10:01:00.0000000Z ##[error]Process completed with exit code 1."].join("\n");
    expect(logTail(after)).toBe("Error: Process completed with exit code 1.");
    expect(withoutCutKey("a\n-----BEGIN EC PRIVATE KEY-----\nb\n-----END EC PRIVATE KEY-----\nc")).toContain("BEGIN");
  });

  it("searches the spans no search has covered, newest first, in pieces", () => {
    expect(withSpan([[0, 10], [20, 30]], [10, 20])).toEqual([[0, 30]]);
    expect(withSpan([[0, 10]], [15, 20])).toEqual([[0, 10], [15, 20]]);
    expect(spansToSearch([[10, 20]], 0, 40, 15)).toEqual([[25, 40], [20, 25], [0, 10]]);
    expect(spansToSearch([[0, 40]], 0, 40, 15)).toEqual([]);
    expect(spansToSearch([], 0, 30, 15)).toEqual([[15, 30], [0, 15]]);
  });

  it("takes a re-run to deploy unless the run is known to ship nothing", () => {
    const one = (name: string, path: string, event = "push") => ({ name, path, event });
    // Whatever their names say, runs other than a pull request's may deploy.
    for (const [name, path] of [
      ["ECS Backend Deployment", ".github/workflows/ecs-deployment.yaml"],
      ["iOS Build", ".github/workflows/build.yml"],
      ["Promote", ".github/workflows/promote.yml"],
      ["Register iOS Dev Devices", ".github/workflows/register-devices.yml"],
      ["Test GitHub Variables", ".github/workflows/test-variables.yaml"],
    ] as const) {
      for (const event of ["push", "workflow_dispatch", "schedule", "release", "pull_request_target"]) {
        expect(mayDeploy(one(name, path, event)), `${name} on ${event}`).toBe(true);
      }
    }
    // A pull request's run ships nothing, unless its workflow or one of its jobs says it deploys.
    expect(mayDeploy(one("Test", ".github/workflows/test.yml", "pull_request"))).toBe(false);
    const jobs = (names: string[], more = false) => ({ jobs: names.map((name) => ({ name })), more });
    expect(mayDeploy(one("CI", ".github/workflows/ci.yml", "pull_request"), jobs(["test", "lint"]))).toBe(false);
    expect(mayDeploy(one("CI", ".github/workflows/ci.yml", "pull_request"), jobs(["test", "Deploy to ECS"]))).toBe(true);
    // A job past the ones read may deploy.
    expect(mayDeploy(one("CI", ".github/workflows/ci.yml", "pull_request"), jobs(["test", "lint"], true))).toBe(true);
    for (const name of ["EAS Update", "Fastlane Beta", "Push to ECR", "Submit to App Store", "Ship it", "Android Release"]) {
      expect(mayDeploy(one(name, ".github/workflows/x.yml", "pull_request")), name).toBe(true);
    }
    for (const name of ["Easy checks", "Variables", "Codecov upload", "Stale issues"]) {
      expect(mayDeploy(one(name, ".github/workflows/x.yml", "pull_request")), name).toBe(false);
    }
    // Releases lists the deploys by the same words.
    expect(isDeployWorkflow({ name: "EAS Update", path: ".github/workflows/x.yml" })).toBe(true);
    expect(isDeployWorkflow({ name: "ECS Backend Deployment", path: ".github/workflows/ecs-deployment.yaml" })).toBe(true);
    expect(isDeployWorkflow({ name: "Test GitHub Variables", path: ".github/workflows/test-variables.yaml" })).toBe(false);
  });

  it("finds the team's tickets in titles and branches", () => {
    expect(ticketKeysIn(["autopilot/eng-611-project-hub", "Part of ENG-587: x", "ABC-1 ENG-611"], "ENG")).toEqual([
      "ENG-611",
      "ENG-587",
    ]);
    // A ticket's later round, on a new branch after its first pull request was merged.
    expect(ticketKeysIn(["autopilot/eng-612-project-hub-2", "autopilot/eng-7-3"], "ENG")).toEqual(["ENG-612", "ENG-7"]);
  });

  it("reads image tags, run ids, statuses and start lines", () => {
    expect(commitOfTag("gateway-service-abc1234-1764900000")).toBe("abc1234");
    expect(commitOfTag("latest")).toBeNull();
    expect(parseRunnerId("gh-web-123")).toEqual({ repo: "web", runId: 123 });
    expect(parseRunnerId("gh-web-0")).toBeNull();
    expect(parseRunnerId("gh-ios-1")).toBeNull();
    expect(ciStatusOf("completed", "timed_out")).toBe("failed");
    expect(ciStatusOf("waiting", null)).toBe("queued");
    expect(ciStatusOf("completed", "neutral")).toBe("skipped");
    expect(readStartLine(`12:00:00 Run ${RUN_ID}: ENG-1 in acme/site, branch autopilot/eng-1-x`)).toEqual({
      runId: RUN_ID,
      kind: "run",
      ticketKey: "ENG-1",
      repo: "web",
      branch: "autopilot/eng-1-x",
    });
    expect(readStartLine("12:00:00 Cloned main at abc")).toBeNull();
  });

  it("gives a failure on a fix's own commit to the next fix", () => {
    const events = AGENT_LINES.slice(1)
      .map((line) => JSON.parse(line.message) as RunEvent)
      .concat([
        JSON.parse(eventLine({ seq: 40, phase: 4, kind: "run", title: "Claude Code is fixing the failed checks", meta: "fix 2 of 2" })),
        JSON.parse(eventLine({ seq: 41, phase: 4, kind: "note", title: "Claude", note: "A flaky timer; I made it wait." })),
      ]);
    expect(fixFor(events, SHA.b)).toEqual({ attempt: { number: 2, of: 2 }, diagnosis: "A flaky timer; I made it wait." });
    expect(fixFor(events, SHA.a)).toEqual({
      attempt: { number: 1, of: 2 },
      diagnosis: "The snapshot still had the old title. I updated the snapshot.",
    });
    expect(fixFor([], SHA.a)).toEqual({ attempt: null, diagnosis: null });
  });
});
