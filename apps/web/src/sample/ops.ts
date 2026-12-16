/**
 * Made-up answers for Runners, Releases and Environments. Every ticket, person and address here is invented;
 * an address is on example.com.
 *
 * `?sample=empty` is a team with nothing run yet, `?sample=error` a server that cannot read
 * its sources, and `?sample=slow` one that takes its time.
 */
import type {
  CheckTicketsResult,
  EnvironmentsData,
  FailedRunDetail,
  ReleasesData,
  RepoKey,
  RunnerRow,
  RunnersData,
  SourceState,
} from "../api/types";
import { addToRollup, codexCostUsd, usageWindow, type SessionUsage, type UsageRollup, type UsageWindow } from "@autopilot/core/screens";
import type { SampleCall, SampleRoute } from "./registry";
import { sampleRunLimit } from "./settings";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SLOW_MS = 2_500;

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** Colour codes, as Jest prints them: the API passes them through, and the page shows the colour. */
const ESC = String.fromCharCode(27);
const red = (words: string) => `${ESC}[31m${words}${ESC}[39m`;
const green = (words: string) => `${ESC}[32m${words}${ESC}[39m`;
const grey = (words: string) => `${ESC}[90m${words}${ESC}[39m`;
const bold = (words: string) => `${ESC}[1m${words}${ESC}[22m`;
const fresh = (): SourceState => ({ at: ago(20_000), failed: false, off: false });
const stale = (): SourceState => ({ at: ago(6 * MINUTE), failed: true, off: false });

const NAMES: Record<RepoKey, string> = { backend: "example-backend", mobile: "example-app", web: "example-web" };

/** Runs a person marked as flaky while the page has been open. */
const flaky = new Set<string>();
/** Tickets made with Create tickets while the page has been open. */
const made = new Map<RepoKey, { key: string; url: string }>();

async function slowly(scenario: string | null): Promise<void> {
  if (scenario === "slow") await new Promise((resolve) => window.setTimeout(resolve, SLOW_MS));
}

function row(over: Partial<RunnerRow> & Pick<RunnerRow, "id" | "title">): RunnerRow {
  return {
    kind: "actions",
    repo: "mobile",
    trigger: "pull request",
    branch: "autopilot/eng-310-dashboard-sections-in-api-order",
    status: "passed",
    durationSeconds: 245,
    startedAt: ago(HOUR),
    url: `https://example.com/actions/runs/${over.id}`,
    flaky: flaky.has(over.id),
    ticketKey: null,
    ...over,
  };
}

/**
 * What runs used, as the roll-up would hold it (core's usage-rollup.ts): 30 days of made-up runs
 * on two Claude models, each reviewed by Codex at list prices, so the card's figures add up.
 * `?sample=firstday`: recording began this morning, with two runs. `?sample=empty`: none yet.
 */
function sampleUsed(scenario: string | null): UsageWindow {
  const now = Date.now();
  const day = 86_400_000;
  const review = (n: number): SessionUsage => {
    const tokens = { input: 12_000 + (n % 5) * 1_500, output: 4_200 + (n % 3) * 600, cacheRead: 28_000 + (n % 4) * 2_000, cacheWrite: 0 };
    return { company: "openai", step: "code_review", model: "gpt-6.2-sol", effort: "high", costUsd: codexCostUsd("gpt-6.2-sol", tokens), tokens, turns: 1, ms: 50_000 };
  };
  const work = (n: number): SessionUsage => {
    const opus = n % 4 !== 0;
    return {
      company: "anthropic",
      step: "work",
      model: opus ? "claude-opus-5-5" : "claude-sonnet-5-5",
      effort: opus ? "max" : "high",
      costUsd: opus ? 2.4 + (n % 6) * 0.35 : 0.9 + (n % 3) * 0.2,
      tokens: { input: 1_500, output: 30_000 + (n % 7) * 4_000, cacheRead: 1_600_000 + (n % 5) * 200_000, cacheWrite: 60_000 },
      turns: 30,
      ms: 12 * 60_000,
    };
  };
  if (scenario === "empty") return usageWindow(null, now);
  let doc: UsageRollup | null = null;
  if (scenario === "firstday") {
    const morning = now - 3 * 3_600_000;
    doc = addToRollup(doc, "sample-run-1", morning, [work(1), review(1)]);
    doc = addToRollup(doc, "sample-run-2", now - 3_600_000, [work(4), review(2)]);
    return usageWindow(doc, now);
  }
  for (let n = 0; n < 46; n++) {
    const at = now - 34 * day + n * 0.75 * day;
    doc = addToRollup(doc, `sample-run-${n}`, at, n % 9 === 8 ? [review(n)] : [work(n), review(n)]) ?? doc;
  }
  return usageWindow(doc, now);
}

function runners(scenario: string | null): RunnersData {
  const empty = scenario === "empty";
  const runs: RunnerRow[] = empty
    ? []
    : [
        row({
          id: "agent-0a1b2c3d",
          kind: "agent",
          title: "ENG-616",
          trigger: "Fargate",
          branch: "autopilot/eng-616-reminders-for-overdue-tasks-and-a-weekly-digest",
          status: "running",
          durationSeconds: null,
          startedAt: ago(6 * MINUTE),
          url: null,
          ticketKey: "ENG-616",
        }),
        row({
          id: "gh-web-3001",
          title: "Test",
          repo: "web",
          branch: "autopilot/eng-617-billing-plan-name",
          status: "running",
          durationSeconds: null,
          startedAt: ago(2 * MINUTE),
        }),
        row({ id: "gh-mobile-1003", title: "Test", status: "failed", startedAt: ago(40 * MINUTE), durationSeconds: 312 }),
        row({ id: "gh-mobile-1002", title: "Test", status: "fixed", startedAt: ago(3 * HOUR), durationSeconds: 298 }),
        row({ id: "gh-mobile-1001", title: "Test", startedAt: ago(5 * HOUR), durationSeconds: 287 }),
        row({
          id: "gh-backend-2002",
          title: "Deploy to ECS",
          repo: "backend",
          trigger: "push to main",
          branch: "main",
          status: "failed",
          startedAt: ago(7 * HOUR),
          durationSeconds: 96,
        }),
        row({
          id: "agent-5e6f7a8b",
          kind: "agent",
          title: "Drafting tickets",
          repo: null,
          trigger: "Fargate",
          branch: null,
          startedAt: ago(9 * HOUR),
          durationSeconds: 95,
          url: null,
        }),
        row({
          id: "gh-backend-2001",
          title: "Deploy to ECS",
          repo: "backend",
          trigger: "push to main",
          branch: "main",
          startedAt: ago(26 * HOUR),
          durationSeconds: 131,
        }),
        row({
          id: "agent-9f8e7d6c",
          kind: "agent",
          title: "ENG-611",
          repo: "backend",
          trigger: "Fargate",
          branch: "autopilot/eng-611-invoice-totals",
          startedAt: ago(28 * HOUR),
          durationSeconds: 1_840,
          url: "https://example.com/pull/45",
          ticketKey: "ENG-611",
        }),
        row({
          id: "gh-mobile-1000",
          title: "OTA",
          trigger: "manual",
          branch: "main",
          startedAt: ago(3 * DAY + 2 * HOUR),
          durationSeconds: 402,
        }),
      ];
  return {
    agentsActive: { used: empty ? 0 : 1, total: sampleRunLimit() },
    ciRunning: empty ? 0 : 1,
    failed24h: empty ? 0 : 3,
    passRate30d: empty ? null : 86.4,
    passRateRuns: empty ? 0 : 44,
    passRateRepos: empty
      ? []
      : [
          { repo: "mobile", passed: 22, failed: 5 },
          { repo: "web", passed: 16, failed: 1 },
        ],
    withoutChecks: ["backend", "web"],
    checkTickets: [...made].map(([repo, ticket]) => ({ repo, ...ticket })),
    runs,
    more: false,
    failedId: empty ? null : "gh-mobile-1003",
    sources: { actions: fresh(), agents: fresh() },
    names: NAMES,
    used: scenario === "unread" ? null : sampleUsed(scenario),
    generatedAt: ago(0),
  };
}

/** The failed deploy: its re-run would send its commit to production, so the panel asks first. */
function failedDeploy(id: string): FailedRunDetail {
  return {
    runnerId: id,
    title: "Deploy to ECS",
    repo: "backend",
    branch: "main",
    jobs: [
      { id: 81, name: "Build image", status: "passed" },
      { id: 82, name: "Deploy to ECS", status: "failed" },
    ],
    failedJob: { id: 82, name: "Deploy to ECS", step: "Wait for the service to be stable" },
    log: [
      "Waiting for service example-production to be stable…",
      "Error: The service did not become stable within 10 minutes.",
      "Error: Process completed with exit code 1.",
    ].join("\n"),
    diagnosis: null,
    attempt: null,
    runAttempt: 1,
    flaky: flaky.has(id),
    url: `https://example.com/actions/runs/${id}`,
    canRerun: true,
    rerunNote: null,
    deploys: "4f2c9e1",
    generatedAt: ago(0),
  };
}

function failedRun(id: string): FailedRunDetail | null {
  const run = runners(null).runs.find((one) => one.id === id && one.kind === "actions");
  if (!run || run.repo === null) return null;
  if (id === "gh-backend-2002") return failedDeploy(id);
  const failed = run.status === "failed" || run.status === "fixed";
  return {
    runnerId: id,
    title: run.title,
    repo: run.repo,
    branch: run.branch,
    jobs: [
      { id: 71, name: "TypeScript check", status: "passed" },
      { id: 72, name: "Jest", status: failed ? "failed" : "passed" },
    ],
    failedJob: failed ? { id: 72, name: "Jest", step: "Run tests" } : null,
    log: failed
      ? [
          `${ESC}[0m${ESC}[7m${ESC}[1m${ESC}[31m FAIL ${ESC}[39m${ESC}[22m${ESC}[27m${ESC}[0m ${grey("__tests__/hooks/")}${bold("useDashboardSections.test.ts")} (6.71 s)`,
          `  ${bold(red("● useDashboardSections › returns sections in API order"))}`,
          "",
          `    ${green("- Expected  - 1")}`,
          `    ${red("+ Received  + 1")}`,
          "",
          `    ${bold(red(">"))}${grey(" 105 |")}     expect(queryKeyOf(result)).toEqual(["dashboard", "sections"]);`,
          `    ${grey("     |")}                                ${bold(red("^"))}`,
          "",
          `${bold("Tests:")}       ${bold(red("1 failed"))}, ${bold(green("611 passed"))}, 612 total`,
          `${red("Error:")} Process completed with exit code 1.`,
        ].join("\n")
      : null,
    diagnosis: failed ? "The new hook wasn't registered in the query-key factory. Added the key; the re-run passed." : null,
    attempt: failed ? { number: 1, of: 2 } : null,
    runAttempt: 1,
    flaky: flaky.has(id),
    url: `https://example.com/actions/runs/${id}`,
    // Only the newest run of a workflow on its branch may be re-run: a fixed one had a newer.
    canRerun: run.status === "failed",
    rerunNote:
      run.status === "fixed"
        ? "A newer run of this workflow has run on this branch since. Only the newest run can be re-run: an older one would run old code again."
        : null,
    deploys: null,
    generatedAt: ago(0),
  };
}

function releases(scenario: string | null): ReleasesData {
  const empty = scenario === "empty";
  return {
    next: empty
      ? []
      : [
          {
            ticketKey: "ENG-310",
            title: "Home screen: dashboard sections in the API's order",
            href: "https://example.com/pull/52",
            repos: ["backend", "mobile"],
          },
        ],
    releases: empty
      ? []
      : [
          {
            id: "backend-ecs-2001",
            repo: "backend",
            via: "ecs",
            commit: "4f2a9c1",
            commitUrl: "https://example.com/commit/4f2a9c1",
            state: "live",
            outcome: "ECS rollout completed",
            detail: "task definition revision 57",
            at: ago(26 * HOUR),
            url: "https://example.com/actions/runs/2001",
            branch: null,
            pulls: [
              {
                number: 45,
                title: "Part of ENG-611: sum only the month's invoices",
                url: "https://example.com/pull/45",
                author: "autopilot-bot",
                mergedBy: "sample-approver",
                mergedAt: ago(26 * HOUR + 2 * MINUTE),
                tickets: ["ENG-611"],
                notes: "The invoices list adds up only the month's invoices, and leaves out refunded ones.",
              },
            ],
            pullsMore: false,
          },
          {
            id: "web-amplify-88",
            repo: "web",
            via: "amplify",
            commit: "b71e0d4",
            commitUrl: "https://example.com/commit/b71e0d4",
            state: "live",
            outcome: "Amplify build succeeded",
            detail: null,
            at: ago(2 * DAY + 3 * HOUR),
            url: null,
            branch: null,
            pulls: [
              {
                number: 210,
                title: "Show the plan name on the billing page",
                url: "https://example.com/pull/210",
                author: "sample-dev",
                mergedBy: "sample-approver",
                mergedAt: ago(2 * DAY + 3 * HOUR + 5 * MINUTE),
                tickets: ["ENG-598"],
                notes: "Part of ENG-598. The billing page names the plan a person is on.",
              },
            ],
            pullsMore: false,
          },
          {
            id: "mobile-ota-1000",
            repo: "mobile",
            via: "ota",
            commit: "9c3d2e1",
            commitUrl: "https://example.com/commit/9c3d2e1",
            state: "live",
            outcome: "OTA update published",
            detail: null,
            at: ago(3 * DAY + 2 * HOUR),
            url: "https://example.com/actions/runs/1000",
            branch: null,
            pulls: [],
            pullsMore: true,
          },
        ],
    ships: [
      { repo: "backend", via: "ecs", when: "merge" },
      { repo: "mobile", via: "ota", when: "hand" },
      { repo: "web", via: "amplify", when: "merge" },
    ],
    since: ago(30 * DAY),
    sources: { backend: fresh(), mobile: fresh(), web: fresh(), next: fresh() },
    names: NAMES,
    generatedAt: ago(0),
  };
}

function environments(scenario: string | null): EnvironmentsData {
  const off = scenario === "empty";
  return {
    services: [
      {
        key: "api",
        name: "API",
        host: "api.example.com",
        place: "api.example.com",
        runsOn: "ECS · example-production",
        state: off ? "Not set up yet" : "1 of 1 tasks · rollout completed",
        at: off ? null : ago(26 * HOUR),
        commit: off ? null : "4f2a9c1",
        commitUrl: off ? null : "https://example.com/commit/4f2a9c1",
        uptime: off ? null : 99.97,
        uptimeDays: off ? null : 7,
        health: off ? "unknown" : "healthy",
        healthNote: off ? null : "Route 53: 16 of 16 checkers · 1 of 1 targets healthy",
        byHand: false,
      },
      {
        key: "website",
        name: "Website",
        host: "example.com",
        place: "example.com",
        runsOn: "Amplify · main",
        state: off ? "Not set up yet" : "Last build succeeded",
        at: off ? null : ago(2 * DAY + 3 * HOUR),
        commit: off ? null : "b71e0d4",
        commitUrl: off ? null : "https://example.com/commit/b71e0d4",
        uptime: off ? null : 100,
        uptimeDays: off ? null : 1.4,
        health: off ? "unknown" : "healthy",
        healthNote: off ? null : "Route 53: 16 of 16 checkers",
        byHand: false,
      },
      {
        key: "ios",
        name: "iOS app",
        host: null,
        place: "TestFlight",
        runsOn: "Build plus OTA",
        state: "OTA update published",
        at: ago(3 * DAY + 2 * HOUR),
        commit: "9c3d2e1",
        commitUrl: "https://example.com/commit/9c3d2e1",
        uptime: null,
        uptimeDays: null,
        health: "unknown",
        healthNote: null,
        byHand: true,
      },
      {
        key: "android",
        name: "Android app",
        host: null,
        place: "Play Console",
        runsOn: "Release build",
        state: "Release APK built",
        at: ago(3 * DAY + 2 * HOUR),
        commit: "9c3d2e1",
        commitUrl: "https://example.com/commit/9c3d2e1",
        uptime: null,
        uptimeDays: null,
        health: "unknown",
        healthNote: null,
        byHand: true,
      },
    ],
    overall: off ? "unknown" : "healthy",
    sync: [
      { repo: "backend", inSync: off ? null : true },
      { repo: "mobile", inSync: true },
      { repo: "web", inSync: off ? null : true },
    ],
    lastDeploy: { repo: "backend", at: ago(26 * HOUR), tickets: ["ENG-611"], by: "sample-approver" },
    sources: { aws: off ? { at: null, failed: false, off: true } : fresh(), github: fresh() },
    generatedAt: ago(0),
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const REPO_KEYS: readonly string[] = ["backend", "mobile", "web"];

export const OPS_SAMPLES: readonly SampleRoute[] = [
  {
    method: "GET",
    path: "/api/runners",
    async answer({ scenario }: SampleCall) {
      await slowly(scenario);
      if (scenario === "error") {
        // One repository could not be read: its runs are missing, so nothing is counted.
        const data = runners(null);
        return {
          status: 200,
          body: {
            ...data,
            ciRunning: null,
            failed24h: null,
            passRate30d: null,
            passRateRuns: 0,
            passRateRepos: [],
            sources: { actions: stale(), agents: { ...stale(), partial: true } },
          },
        };
      }
      return { status: 200, body: runners(scenario) };
    },
  },
  {
    method: "GET",
    path: "/api/runners/runs/:id",
    async answer({ params, scenario }: SampleCall) {
      await slowly(scenario);
      const detail = failedRun(params.id ?? "");
      return detail ? { status: 200, body: detail } : { status: 404, body: { error: "no such run" } };
    },
  },
  {
    method: "POST",
    path: "/api/runners/rerun",
    answer({ body }: SampleCall) {
      if (!isRecord(body) || typeof body.runnerId !== "string" || typeof body.jobId !== "number") {
        return { status: 400, body: { error: "a run and one of its jobs are needed" } };
      }
      const deploys = failedRun(body.runnerId)?.deploys ?? null;
      if (deploys !== null && body.deploys !== deploys) {
        return { status: 409, body: { error: "the deploy is not confirmed", commit: deploys } };
      }
      return { status: 200, body: { runnerId: body.runnerId, jobId: body.jobId, status: "queued" } };
    },
  },
  {
    method: "POST",
    path: "/api/runners/flaky",
    answer({ body, scenario }: SampleCall) {
      if (!isRecord(body) || typeof body.runnerId !== "string" || typeof body.flaky !== "boolean") {
        return { status: 400, body: { error: "a run and whether it is flaky are needed" } };
      }
      if (scenario === "empty") return { status: 409, body: { error: "Autopilot has no bucket to keep the setting in yet" } };
      if (body.flaky) flaky.add(body.runnerId);
      else flaky.delete(body.runnerId);
      return { status: 200, body: { runnerId: body.runnerId, flaky: body.flaky } };
    },
  },
  {
    method: "POST",
    path: "/api/runners/tickets",
    answer({ body }: SampleCall) {
      const repos = isRecord(body) && Array.isArray(body.repos) ? body.repos : [];
      if (repos.length === 0 || !repos.every((repo) => typeof repo === "string" && REPO_KEYS.includes(repo))) {
        return { status: 400, body: { error: "name the repositories" } };
      }
      const result: CheckTicketsResult = { created: [], skipped: [] };
      for (const repo of repos as RepoKey[]) {
        const there = made.get(repo);
        if (there) {
          result.skipped.push({ repo, key: there.key });
          continue;
        }
        const key = `ENG-${940 + made.size}`;
        const ticket = { key, url: `https://example.com/linear/${key}` };
        made.set(repo, ticket);
        result.created.push({ repo, ...ticket });
      }
      return { status: 200, body: result };
    },
  },
  {
    method: "GET",
    path: "/api/releases",
    async answer({ scenario }: SampleCall) {
      await slowly(scenario);
      if (scenario === "error") {
        const data = releases(null);
        return { status: 200, body: { ...data, sources: { ...data.sources, web: stale() } } };
      }
      return { status: 200, body: releases(scenario) };
    },
  },
  {
    method: "GET",
    path: "/api/environments",
    async answer({ scenario }: SampleCall) {
      await slowly(scenario);
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "AWS" } };
      return { status: 200, body: environments(scenario) };
    },
  },
];
