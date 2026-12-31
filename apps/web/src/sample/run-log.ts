/**
 * Made-up run logs, for Run log at /runners/:id: each run of Runners' sample, opened as a log.
 * Every name and address here is invented; an address is on example.com.
 *
 * - gh-mobile-1003: a failed Actions run. Its Jest job has colours, folds, a long step cut to
 *   its last lines, and an error. gh-mobile-1002 failed the same way and was fixed since.
 * - gh-web-3001: an Actions run still going. Its jobs end one by one in the minute after the
 *   page first asks: until a job ends there is no log for it, and then there is.
 * - agent-0a1b2c3d: an agent worker still going. Its lines grow while the page is open, and
 *   once it is over, each command Claude Code ran opens to its output.
 * - agent-9f8e7d6c: an agent worker that is over, with a command that failed.
 * - gh-mobile-1000: a run whose logs are no longer kept.
 *
 * `?sample=error` is a log that could not be read just now, and `?sample=slow` one that takes
 * its time.
 */
import type { CiStatus, LogJob, LogLine, LogMark, LogStep, RunLog } from "../api/types";
import type { SampleCall, SampleRoute } from "./registry";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SLOW_MS = 2_500;
/** A step keeps this many of its last lines, as the API does (LOG_LIMITS.stepLines). */
const STEP_LINES = 2_000;

// --- Colour codes, as the tools print them ------------------------------------------------

const ESC = String.fromCharCode(27);
const sgr = (codes: string) => `${ESC}[${codes}m`;
const RESET = sgr("0");
const BOLD = sgr("1");
const NOT_BOLD = sgr("22");
const RED = sgr("31");
const GREEN = sgr("32");
const YELLOW = sgr("33");
const CYAN = sgr("36");
const GREY = sgr("90");
const PLAIN = sgr("39");
const red = (words: string) => `${RED}${words}${PLAIN}`;
const green = (words: string) => `${GREEN}${words}${PLAIN}`;
const yellow = (words: string) => `${YELLOW}${words}${PLAIN}`;
const cyan = (words: string) => `${CYAN}${words}${PLAIN}`;
const grey = (words: string) => `${GREY}${words}${PLAIN}`;
const bold = (words: string) => `${BOLD}${words}${NOT_BOLD}`;
/** Jest's badges: the words dark on a ground of their colour. */
const badge = (words: string, colour: "31" | "32") => `${RESET}${sgr("7")}${BOLD}${sgr(colour)} ${words} ${PLAIN}${NOT_BOLD}${sgr("27")}${RESET}`;
/** A 256-colour code and an RGB one, as a coverage table prints them. */
const orange = (words: string) => `${sgr("38;5;208")}${words}${PLAIN}`;
const mint = (words: string) => `${sgr("38;2;95;215;135")}${words}${PLAIN}`;

// --- Lines and steps --------------------------------------------------------------------

/** A line before it is numbered and timed: its words, or its words and what it is. */
type Draft = string | { text: string; mark?: LogMark; meta?: string; at?: false };

const group = (title: string, lines: Draft[]): Draft[] => [
  { text: title, mark: "group" },
  ...lines,
  { text: "", mark: "endgroup" },
];
const command = (text: string): Draft => ({ text, mark: "command" });
const error = (text: string): Draft => ({ text, mark: "error" });
const warning = (text: string): Draft => ({ text, mark: "warning" });
const notice = (text: string): Draft => ({ text, mark: "notice" });

interface StepPlan {
  name: string;
  status: CiStatus;
  /** Seconds after the job began, and how long it took. Null: it has not begun, or not ended. */
  start: number | null;
  took: number | null;
  lines: Draft[];
  /** The lines are an agent worker's: they carry no time of their own. */
  untimed?: boolean;
}

/** A step, its lines numbered from 1 and timed across its run, cut to its last lines. */
function stepOf(number: number, plan: StepPlan, jobStart: number): LogStep {
  const startedAt = plan.start === null ? null : jobStart + plan.start * SECOND;
  const completedAt = startedAt === null || plan.took === null ? null : startedAt + plan.took * SECOND;
  const span = (plan.took ?? 1) * SECOND;
  const all: LogLine[] = plan.lines.map((draft, index) => {
    const line = typeof draft === "string" ? { text: draft } : draft;
    const out: LogLine = { n: index + 1, text: line.text };
    if (line.mark !== undefined) out.mark = line.mark;
    if (line.meta !== undefined) out.meta = line.meta;
    if (!plan.untimed && line.at !== false && startedAt !== null) {
      out.at = new Date(startedAt + Math.round((span * index) / Math.max(1, plan.lines.length))).toISOString();
    }
    return out;
  });
  const cut = Math.max(0, all.length - STEP_LINES);
  return {
    number,
    name: plan.name,
    status: plan.status,
    startedAt: startedAt === null ? null : new Date(startedAt).toISOString(),
    completedAt: completedAt === null ? null : new Date(completedAt).toISOString(),
    lines: all.slice(cut),
    cut,
  };
}

interface JobPlan {
  id: string;
  name: string;
  status: CiStatus;
  /** When it began, in ms. Null: it has not. */
  start: number | null;
  took: number | null;
  steps: StepPlan[];
  /** Whether its log can be had. Unless said, a job that is over has one and one still going has not. */
  log?: LogJob["log"];
  url?: string | null;
}

function jobOf(run: string, plan: JobPlan, withLines: boolean): LogJob {
  const start = plan.start ?? 0;
  const over = plan.status !== "running" && plan.status !== "queued";
  const log = plan.log ?? (over ? "read" : "running");
  return {
    id: plan.id,
    name: plan.name,
    status: plan.status,
    startedAt: plan.start === null ? null : new Date(plan.start).toISOString(),
    completedAt: plan.start === null || plan.took === null ? null : new Date(plan.start + plan.took * SECOND).toISOString(),
    url: plan.url === undefined ? `https://example.com/actions/runs/${run}/job/${plan.id}` : plan.url,
    steps: plan.steps.map((step, index) => {
      const made = stepOf(index + 1, step, start);
      // Only the job asked for carries its lines; the others say where theirs are.
      return withLines && log === "read" ? made : { ...made, lines: [], cut: 0 };
    }),
    log: withLines ? log : log === "read" ? "elsewhere" : log,
  };
}

// --- An Actions job's usual steps ---------------------------------------------------------

function setUpJob(name: string): Draft[] {
  return [
    "Current runner version: '2.321.0'",
    ...group("Operating System", ["Ubuntu", "24.04.1", "LTS"]),
    ...group("Runner Image", [
      "Image: ubuntu-24.04",
      "Version: 20250105.1.0",
      "Included Software: https://example.com/runner-images/ubuntu2404",
    ]),
    ...group("GITHUB_TOKEN Permissions", ["Contents: read", "Metadata: read", "PullRequests: read"]),
    "Secret source: Actions",
    "Prepare workflow directory",
    "Prepare all required actions",
    "Getting action download info",
    "Download action repository 'actions/checkout@v4' (SHA:11bd71901bbe5b1630ceea73d27597364c9af683)",
    "Download action repository 'actions/setup-node@v4' (SHA:39370e3970a6d050c480ffad4ff0ed4d3fdee5af)",
    `Complete job name: ${name}`,
  ];
}

function checkout(repo: string): Draft[] {
  return [
    ...group("Run actions/checkout@v4", ["with:", `  repository: example/${repo}`, "  fetch-depth: 1", "  clean: true"]),
    `Syncing repository: example/${repo}`,
    ...group("Getting Git version info", [
      `Working directory is '/home/runner/work/${repo}/${repo}'`,
      command("/usr/bin/git version"),
      "git version 2.47.1",
    ]),
    `Temporarily overriding HOME='/home/runner/work/_temp/0b6f' before making global git config changes`,
    command(`/usr/bin/git config --global --add safe.directory /home/runner/work/${repo}/${repo}`),
    ...group("Fetching the repository", [
      command("/usr/bin/git -c protocol.version=2 fetch --no-tags --prune --no-recurse-submodules --depth=1 origin"),
      "remote: Enumerating objects: 1183, done.",
      "remote: Counting objects: 100% (1183/1183), done.",
      "remote: Compressing objects: 100% (998/998), done.",
      "Receiving objects: 100% (1183/1183), 2.31 MiB | 18.42 MiB/s, done.",
    ]),
    command("/usr/bin/git log -1 --format=%H"),
    "4f2c9e1b7a0d3c58e6f9b2a4d1c7e0f3a5b8c9d2",
  ];
}

function setUpNode(): Draft[] {
  return [
    ...group("Run actions/setup-node@v4", ["with:", "  node-version: 20", "  cache: pnpm"]),
    "Found in cache @ /opt/hostedtoolcache/node/20.18.1/x64",
    ...group("Environment details", ["node: v20.18.1", "npm: 10.8.2", "yarn: 1.22.22"]),
    notice("Node 20 is used because the workflow pins it."),
    command("/usr/local/bin/pnpm store path --silent"),
    "/home/runner/setup-pnpm/node_modules/.bin/store/v3",
    `pnpm cache is found`,
  ];
}

function install(): Draft[] {
  return [
    ...group("Run pnpm install --frozen-lockfile", ["shell: /usr/bin/bash -e {0}"]),
    command("pnpm install --frozen-lockfile"),
    "Lockfile is up to date, resolution step is skipped",
    `Progress: resolved ${bold("1243")}, reused ${bold("1243")}, downloaded ${bold("0")}, added ${bold("1243")}, done`,
    warning("deprecated inflight@1.0.6: This module is not supported, and leaks memory."),
    "",
    `${cyan("dependencies:")}`,
    `${green("+")} expo ${grey("52.0.11")}`,
    `${green("+")} react ${grey("18.3.1")}`,
    `${green("+")} react-native ${grey("0.76.3")}`,
    `${green("+")} @tanstack/react-query ${grey("5.62.2")}`,
    "",
    `${cyan("devDependencies:")}`,
    `${green("+")} jest ${grey("29.7.0")}`,
    `${green("+")} typescript ${grey("5.7.2")}`,
    "",
    `Done in 37.2s using pnpm v9.15.0`,
  ];
}

const post = (what: string, start: number): StepPlan => ({
  name: `Post ${what}`,
  status: "passed",
  start,
  took: 1,
  lines: [`Post job cleanup.`, command("/usr/bin/git version"), "git version 2.47.1"],
});

function complete(): Draft[] {
  return ["Cleaning up orphan processes"];
}

// --- Jest's output ----------------------------------------------------------------------

const AREAS = ["components", "hooks", "screens", "api", "utils", "navigation", "store"] as const;
const NAMES = ["Card", "Header", "Sections", "Progress", "Reminders", "Calendar", "Profile", "Settings", "Search", "Feed"] as const;

/** A passed test file, with now and then a warning a test printed. */
function passedFile(index: number): Draft[] {
  const area = AREAS[index % AREAS.length] ?? "components";
  const name = NAMES[index % NAMES.length] ?? "Card";
  const seconds = (1 + ((index * 37) % 400) / 100).toFixed(2);
  const lines: Draft[] = [`${badge("PASS", "32")} ${grey(`__tests__/${area}/`)}${bold(`${name}${index}.test.tsx`)} (${seconds} s)`];
  if (index % 3 === 0) {
    lines.push(
      `  ${yellow("Warning:")} Animated: \`useNativeDriver\` is not supported because the native animated module is missing.`,
      "",
      `      ${grey("at Object.warn (node_modules/react-native/Libraries/Animated/NativeAnimatedHelper.js:428:15)")}`,
      `      ${grey(`at Object.<anonymous> (__tests__/${area}/${name}${index}.test.tsx:${12 + (index % 40)}:5)`)}`,
      "",
    );
  }
  if (index % 5 === 0) {
    for (let test = 0; test < 9; test++) {
      lines.push(`  ${green("✓")} ${grey(`renders ${name.toLowerCase()} case ${test + 1}`)} ${grey(`(${(test * 7) % 30 + 3} ms)`)}`);
    }
  }
  return lines;
}

/** How the failing test failed, as Jest draws it. */
function failure(fixed: boolean): Draft[] {
  const file = "__tests__/hooks/useDashboardSections.test.ts";
  return [
    `${badge("FAIL", "31")} ${grey("__tests__/hooks/")}${bold("useDashboardSections.test.ts")} (6.71 s)`,
    `  ${bold(red("● useDashboardSections › returns sections in API order"))}`,
    "",
    `    ${grey("expect(")}${red("received")}${grey(").")}toEqual${grey("(")}${green("expected")}${grey(") // deep equality")}`,
    "",
    `    ${green("- Expected  - 1")}`,
    `    ${red("+ Received  + 1")}`,
    "",
    `    ${grey("  Array [")}`,
    `    ${green('-   "dashboard",')}`,
    `    ${red("+   undefined,")}`,
    `    ${grey('    "sections",')}`,
    `    ${grey("  ]")}`,
    "",
    `    ${grey(" 103 |")}     const { result } = renderHook(() => useDashboardSections(), { wrapper });`,
    `    ${grey(" 104 |")}     await waitFor(() => expect(result.current.isSuccess).toBe(true));`,
    `    ${bold(red(">"))}${grey(" 105 |")}     expect(queryKeyOf(result)).toEqual(["dashboard", "sections"]);`,
    `    ${grey("     |")}                                ${bold(red("^"))}`,
    `    ${grey(" 106 |")}   });`,
    `    ${grey(" 107 |")} });`,
    "",
    `      ${grey("at Object.toEqual (")}${cyan(file)}${grey(":105:32)")}`,
    "",
    ...group("Coverage summary", [
      `${grey("----------------|---------|----------|---------|---------|")}`,
      `File            | % Stmts | % Branch | % Funcs | % Lines |`,
      `${grey("----------------|---------|----------|---------|---------|")}`,
      `All files       | ${mint("  91.24")} | ${orange("   78.40")} | ${mint("  89.02")} | ${mint("  91.60")} |`,
      ` hooks          | ${mint("  94.10")} | ${orange("   81.25")} | ${mint("  92.31")} | ${mint("  94.44")} |`,
      ` screens        | ${orange("  76.92")} | ${red("   58.33")} | ${orange("  71.43")} | ${orange("  77.08")} |`,
      `${grey("----------------|---------|----------|---------|---------|")}`,
    ]),
    `${bold("Test Suites:")} ${bold(red("1 failed"))}, ${bold(green("139 passed"))}, 140 total`,
    `${bold("Tests:")}       ${bold(red("1 failed"))}, ${bold(green("611 passed"))}, 612 total`,
    `${bold("Snapshots:")}   ${bold(green("48 passed"))}, 48 total`,
    `${bold("Time:")}        158.234 s`,
    `${grey("Ran all test suites.")}`,
    `${sgr("41")}${sgr("30")} ELIFECYCLE ${RESET} ${red("Test failed. See above for more details.")}`,
    error(fixed ? "Process completed with exit code 1. A later run on this branch passed." : "Process completed with exit code 1."),
  ];
}

function runTests(fixed: boolean): Draft[] {
  const lines: Draft[] = [
    ...group("Run pnpm test -- --ci", ["shell: /usr/bin/bash -e {0}", "env:", "  CI: true"]),
    command("pnpm test -- --ci"),
    "",
    `> example-app@1.0.0 test /home/runner/work/example-app/example-app`,
    "> jest --ci",
    "",
  ];
  // More lines than a step keeps: the page says how many were left out.
  for (let index = 1; lines.length < 2_300; index++) lines.push(...passedFile(index));
  lines.push(...failure(fixed));
  return lines;
}

// --- The runs -----------------------------------------------------------------------------

/** When the page first asked for a run's log: a run still going goes on from then. */
const firstAsked = new Map<string, number>();

function sinceAsked(id: string): number {
  const now = Date.now();
  const first = firstAsked.get(id) ?? now;
  firstAsked.set(id, first);
  return now - first;
}

interface RunPlan {
  base: Omit<RunLog, "jobs" | "job" | "live" | "generatedAt">;
  jobs: JobPlan[];
  live: boolean;
}

function testRun(id: string, status: "failed" | "fixed", startedAgo: number): RunPlan {
  const start = Date.now() - startedAgo;
  const fixed = status === "fixed";
  const typecheck: JobPlan = {
    id: "71",
    name: "TypeScript check",
    status: "passed",
    start,
    took: 74,
    steps: [
      { name: "Set up job", status: "passed", start: 0, took: 2, lines: setUpJob("TypeScript check") },
      { name: "Run actions/checkout@v4", status: "passed", start: 2, took: 1, lines: checkout("example-app") },
      { name: "Set up Node", status: "passed", start: 3, took: 4, lines: setUpNode() },
      { name: "Install dependencies", status: "passed", start: 7, took: 38, lines: install() },
      {
        name: "Type-check",
        status: "passed",
        start: 45,
        took: 28,
        lines: [
          ...group("Run pnpm typecheck", ["shell: /usr/bin/bash -e {0}"]),
          command("pnpm typecheck"),
          "> example-app@1.0.0 typecheck /home/runner/work/example-app/example-app",
          "> tsc --noEmit",
          "",
          green("No type errors."),
        ],
      },
      post("Run actions/checkout@v4", 73),
      { name: "Complete job", status: "passed", start: 73, took: 1, lines: complete() },
    ],
  };
  const jest: JobPlan = {
    id: "72",
    name: "Jest",
    status: "failed",
    start: start + 2 * SECOND,
    took: 306,
    steps: [
      { name: "Set up job", status: "passed", start: 0, took: 2, lines: setUpJob("Jest") },
      { name: "Run actions/checkout@v4", status: "passed", start: 2, took: 1, lines: checkout("example-app") },
      { name: "Set up Node", status: "passed", start: 3, took: 4, lines: setUpNode() },
      { name: "Install dependencies", status: "passed", start: 7, took: 38, lines: install() },
      { name: "Run tests", status: "failed", start: 45, took: 259, lines: runTests(fixed) },
      // A step after one that failed does not run.
      { name: "Upload coverage", status: "skipped", start: null, took: null, lines: [] },
      post("Set up Node", 304),
      post("Run actions/checkout@v4", 305),
      { name: "Complete job", status: "passed", start: 305, took: 1, lines: complete() },
    ],
  };
  return {
    base: {
      runnerId: id,
      kind: "actions",
      title: "Test",
      repo: "mobile",
      branch: "autopilot/eng-310-dashboard-sections-in-api-order",
      commit: "4f2c9e1",
      trigger: "pull request",
      status,
      startedAt: new Date(start).toISOString(),
      durationSeconds: 312,
      runAttempt: 1,
      url: `https://example.com/actions/runs/${id}`,
      ticketKey: "ENG-310",
      pr: { number: 52, url: "https://example.com/pull/52" },
    },
    jobs: [typecheck, jest],
    live: false,
  };
}

/** A run that passed: every job's steps passed, and their logs are read. */
function passedRun(id: string, title: string, repo: "mobile" | "backend", branch: string, trigger: string, startedAgo: number): RunPlan {
  const start = Date.now() - startedAgo;
  const repoName = repo === "mobile" ? "example-app" : "example-backend";
  const job = (jobId: string, name: string, offset: number, last: StepPlan): JobPlan => ({
    id: jobId,
    name,
    status: "passed",
    start: start + offset * SECOND,
    took: 120,
    steps: [
      { name: "Set up job", status: "passed", start: 0, took: 2, lines: setUpJob(name) },
      { name: "Run actions/checkout@v4", status: "passed", start: 2, took: 1, lines: checkout(repoName) },
      { name: "Set up Node", status: "passed", start: 3, took: 4, lines: setUpNode() },
      { name: "Install dependencies", status: "passed", start: 7, took: 38, lines: install() },
      last,
      { name: "Complete job", status: "passed", start: 119, took: 1, lines: complete() },
    ],
  });
  const jobs =
    repo === "backend"
      ? [
          job("81", "Build image", 0, {
            name: "Build and push",
            status: "passed",
            start: 45,
            took: 70,
            lines: [
              ...group("Run docker build", ["shell: /usr/bin/bash -e {0}"]),
              command("docker build -t example-backend:4f2a9c1 ."),
              "#0 building with \"default\" instance using docker driver",
              grey(" => [internal] load build definition from Dockerfile"),
              grey(" => [build 4/6] RUN pnpm install --frozen-lockfile"),
              grey(" => exporting to image"),
              green("Pushed example-backend:4f2a9c1"),
            ],
          }),
          job("82", "Deploy to ECS", 125, {
            name: "Wait for the service to be stable",
            status: "passed",
            start: 45,
            took: 70,
            lines: ["Waiting for service example-production to be stable…", green("Service example-production is stable.")],
          }),
        ]
      : [
          job("71", "TypeScript check", 0, {
            name: "Type-check",
            status: "passed",
            start: 45,
            took: 28,
            lines: [command("pnpm typecheck"), green("No type errors.")],
          }),
          job("72", "Jest", 2, {
            name: "Run tests",
            status: "passed",
            start: 45,
            took: 70,
            lines: [command("pnpm test -- --ci"), ...Array.from({ length: 30 }, (_, index) => passedFile(index + 1)[0]!), bold(green("Tests: 612 passed, 612 total"))],
          }),
        ];
  return {
    base: {
      runnerId: id,
      kind: "actions",
      title,
      repo,
      branch,
      commit: "4f2a9c1",
      trigger,
      status: "passed",
      startedAt: new Date(start).toISOString(),
      durationSeconds: repo === "backend" ? 131 : 287,
      runAttempt: 1,
      url: `https://example.com/actions/runs/${id}`,
      ticketKey: null,
      pr: null,
    },
    jobs,
    live: false,
  };
}

/** The deploy that failed: the service did not become stable. */
function failedDeploy(id: string): RunPlan {
  const plan = passedRun(id, "Deploy to ECS", "backend", "main", "push to main", 7 * HOUR);
  const deploy = plan.jobs[1]!;
  deploy.status = "failed";
  deploy.took = 96;
  deploy.steps[4] = {
    name: "Wait for the service to be stable",
    status: "failed",
    start: 45,
    took: 50,
    lines: [
      ...group("Run aws ecs wait services-stable", ["shell: /usr/bin/bash -e {0}", "env:", "  AWS_REGION: eu-west-1"]),
      command("aws ecs wait services-stable --cluster example --services example-production"),
      "Waiting for service example-production to be stable…",
      yellow("Task 3f9c… stopped: Essential container in task exited (exit code 1)"),
      yellow("Task 8a2d… stopped: Essential container in task exited (exit code 1)"),
      red("Waiter ServicesStable failed: Max attempts exceeded"),
      error("The service did not become stable within 10 minutes."),
      error("Process completed with exit code 255."),
    ],
  };
  deploy.steps[5] = { name: "Complete job", status: "passed", start: 95, took: 1, lines: complete() };
  return { ...plan, base: { ...plan.base, status: "failed", durationSeconds: 96 } };
}

/** An Actions run still going: its jobs end one by one in the minute after the page first asks. */
function runningTest(id: string): RunPlan {
  const since = sinceAsked(id);
  const start = Date.now() - since - 2 * MINUTE;
  const at = (seconds: number) => since >= seconds * SECOND;
  const unitDone = at(20);
  const buildDone = at(40);
  const job = (jobId: string, name: string, offset: number, took: number, status: CiStatus, last: StepPlan): JobPlan => ({
    id: jobId,
    name,
    status,
    start: status === "queued" ? null : start + offset * SECOND,
    took: status === "passed" ? took : null,
    steps: [
      { name: "Set up job", status: status === "queued" ? "queued" : "passed", start: status === "queued" ? null : 0, took: 2, lines: setUpJob(name) },
      { name: "Run actions/checkout@v4", status: status === "queued" ? "queued" : "passed", start: status === "queued" ? null : 2, took: 1, lines: checkout("example-web") },
      last,
    ],
  });
  const lint = job("91", "Lint", 0, 41, "passed", {
    name: "Run pnpm lint",
    status: "passed",
    start: 3,
    took: 38,
    lines: [command("pnpm lint"), "", `${green("✔")} No problems found`],
  });
  const unitStatus: CiStatus = unitDone ? "passed" : "running";
  const unit = job("92", "Unit tests", 0, 140 + 20, unitStatus, {
    name: "Run pnpm test",
    status: unitStatus,
    start: 3,
    took: unitDone ? 150 : null,
    lines: [command("pnpm test"), ...Array.from({ length: 24 }, (_, index) => passedFile(index + 1)[0]!), bold(green("Tests: 498 passed, 498 total"))],
  });
  const buildStatus: CiStatus = buildDone ? "passed" : unitDone ? "running" : "queued";
  const build = job("93", "Build", 165, 25, buildStatus, {
    name: "Run pnpm build",
    status: buildStatus,
    start: buildStatus === "queued" ? null : 3,
    took: buildDone ? 20 : null,
    lines: [command("pnpm build"), grey("vite v8.0.1 building for production..."), `${green("✓")} 412 modules transformed.`, green("✓ built in 14.62s")],
  });
  return {
    base: {
      runnerId: id,
      kind: "actions",
      title: "Test",
      repo: "web",
      branch: "autopilot/eng-617-billing-plan-name",
      commit: "9b1d2e4",
      trigger: "pull request",
      status: buildDone ? "passed" : "running",
      startedAt: new Date(start).toISOString(),
      durationSeconds: buildDone ? Math.round((since + 2 * MINUTE) / SECOND) : null,
      runAttempt: 1,
      url: `https://example.com/actions/runs/${id}`,
      ticketKey: "ENG-617",
      pr: { number: 61, url: "https://example.com/pull/61" },
    },
    jobs: [lint, unit, build],
    live: !buildDone,
  };
}

// --- Agent workers ------------------------------------------------------------------------

/** A command Claude Code ran: once the run is over, a fold with its output; until then, a line. */
function ran(over: boolean, what: string, took: string, output: Draft[]): Draft[] {
  if (!over) return [{ text: `Ran ${what}`, mark: "command", meta: took }];
  return [{ text: `Ran ${what}`, mark: "group", meta: took }, ...output, { text: "", mark: "endgroup" }];
}

/** What the worker on ENG-616 does in Implement, in order: the page shows more of it as time passes. */
function implementing(over: boolean): Draft[] {
  const files = ["useTasks", "useProjects", "useMembers", "useNotifications", "useSchedule", "useDueDates"];
  return [
    "Searched the code for overdue",
    ...files.flatMap((name): Draft[] => [`Read src/hooks/${name}.ts`, `Read __tests__/hooks/${name}.test.ts`]),
    "Read src/api/tasks.ts",
    "Read src/screens/Tasks.tsx",
    "Claude: reminders belong in a hook of their own, beside useTasks.",
    { text: "Edited src/hooks/useReminders.ts", meta: "+42 −3" },
    { text: "Edited src/api/tasks.ts", meta: "+6 −0" },
    ...ran(over, "pnpm test -- useReminders", "12 s", [
      `${badge("PASS", "32")} ${grey("__tests__/hooks/")}${bold("useReminders.test.ts")}`,
      `  ${green("✓")} ${grey("lists overdue tasks first (8 ms)")}`,
      `  ${green("✓")} ${grey("sends one digest a week (3 ms)")}`,
      `${bold("Tests:")}       ${bold(green("2 passed"))}, 2 total`,
    ]),
    "Claude: the hook works; the screen still shows the old list.",
    { text: "Edited src/screens/Tasks.tsx", meta: "+18 −2" },
    { text: "Edited src/screens/TaskRow.tsx", meta: "+9 −4" },
    { text: "Edited __tests__/screens/Tasks.test.tsx", meta: "+31 −0" },
    { text: "Edited src/i18n/en.json", meta: "+4 −0" },
    ...ran(over, "pnpm typecheck", "21 s", ["> tsc --noEmit", green("No type errors.")]),
    ...ran(over, "pnpm test", "48 s", [
      `${bold("Test Suites:")} ${bold(green("141 passed"))}, 141 total`,
      `${bold("Tests:")}       ${bold(green("615 passed"))}, 615 total`,
    ]),
    { text: "Committed: Reminders for overdue tasks", meta: "5 files" },
  ];
}

/** The worker on ENG-616: still going. Its lines grow while the page is open, and it ends in a minute and a half. */
function liveAgent(id: string): RunPlan {
  const since = sinceAsked(id);
  const start = Date.now() - since - 6 * MINUTE;
  const over = since >= 90 * SECOND;
  const all = implementing(over);
  // Two more lines every three seconds; all of them once it is over.
  const shown = over ? all.length : Math.min(all.length - 1, 4 + 2 * Math.floor(since / (3 * SECOND)));
  const implement = all.slice(0, shown);
  const job: JobPlan = {
    id: "worker",
    name: "Agent worker",
    status: over ? "passed" : "running",
    start,
    took: over ? Math.round((since + 6 * MINUTE) / SECOND) : null,
    url: null,
    log: "read",
    steps: [
      {
        name: "Intake",
        status: "passed",
        start: 0,
        took: 34,
        untimed: true,
        lines: [
          "Read ENG-616: Reminders for overdue tasks",
          { text: "Cloned example-app", meta: "main at 1a2b3c4" },
          "Created the branch autopilot/eng-616-reminders-for-overdue-tasks-and-a-weekly-digest",
          "Skills it may use: expo, react-query, testing",
        ],
      },
      { name: "Clarify", status: "passed", start: 34, took: 9, untimed: true, lines: ["No questions: the ticket says what to build."] },
      {
        name: "Plan review",
        status: "passed",
        start: 43,
        took: 71,
        untimed: true,
        lines: ["Wrote the plan: 4 steps", { text: "Codex reviewed the plan", meta: "approved" }],
      },
      {
        name: "Implement",
        status: over ? "passed" : "running",
        start: 114,
        took: over ? Math.round((since + 6 * MINUTE) / SECOND) - 114 - 40 : null,
        untimed: true,
        lines: implement,
      },
      ...(over
        ? [
            {
              name: "CI checks",
              status: "passed" as const,
              start: Math.round((since + 6 * MINUTE) / SECOND) - 40,
              took: 30,
              untimed: true,
              lines: ["Pushed autopilot/eng-616-reminders-for-overdue-tasks-and-a-weekly-digest", { text: "Checks passed", meta: "test, lint" }],
            },
          ]
        : []),
    ],
  };
  return {
    base: {
      runnerId: id,
      kind: "agent",
      title: "ENG-616",
      repo: "mobile",
      branch: "autopilot/eng-616-reminders-for-overdue-tasks-and-a-weekly-digest",
      commit: null,
      trigger: "Fargate",
      status: over ? "passed" : "running",
      startedAt: new Date(start).toISOString(),
      durationSeconds: over ? Math.round((since + 6 * MINUTE) / SECOND) : null,
      runAttempt: null,
      url: null,
      ticketKey: "ENG-616",
      pr: null,
    },
    jobs: [job],
    live: !over,
  };
}

/** The worker on ENG-611: over, with each command a fold, and one that failed. */
function finishedAgent(id: string): RunPlan {
  const start = Date.now() - 28 * HOUR;
  const job: JobPlan = {
    id: "worker",
    name: "Agent worker",
    status: "passed",
    start,
    took: 1_840,
    url: null,
    steps: [
      {
        name: "Intake",
        status: "passed",
        start: 0,
        took: 41,
        untimed: true,
        lines: [
          "Read ENG-611: Invoices list shows the wrong totals",
          { text: "Cloned example-backend", meta: "main at 7c8d9e0" },
          "Created the branch autopilot/eng-611-invoice-totals",
          "Skills it may use: nestjs, testing",
        ],
      },
      { name: "Clarify", status: "passed", start: 41, took: 12, untimed: true, lines: ["No questions: the ticket says what to build."] },
      {
        name: "Plan review",
        status: "passed",
        start: 53,
        took: 96,
        untimed: true,
        lines: ["Wrote the plan: 3 steps", { text: "Codex reviewed the plan", meta: "approved" }],
      },
      {
        name: "Implement",
        status: "passed",
        start: 149,
        took: 1_210,
        untimed: true,
        lines: [
          "Read src/invoices/invoices.service.ts",
          "Searched the code for sumInvoices",
          { text: "Edited src/invoices/invoices.service.ts", meta: "+14 −6" },
          ...ran(true, "pnpm test --filter invoices", "14 s", [
            `${badge("PASS", "32")} ${grey("src/invoices/")}${bold("invoices.service.spec.ts")}`,
            `  ${green("✓")} ${grey("sums the invoices of the month (4 ms)")}`,
            `  ${green("✓")} ${grey("leaves out refunded invoices (2 ms)")}`,
            `${bold("Tests:")}       ${bold(green("12 passed"))}, 12 total`,
          ]),
          ...ran(true, "pnpm lint", "failed", [
            "/home/worker/app/src/invoices/invoices.service.ts",
            `  ${grey("41:7")}  ${red("error")}  'total' is assigned a value but never used  ${grey("@typescript-eslint/no-unused-vars")}`,
            "",
            `${red(bold("✖ 1 problem (1 error, 0 warnings)"))}`,
          ]),
          "Claude: a leftover variable; taking it out.",
          { text: "Edited src/invoices/invoices.service.ts", meta: "+0 −1" },
          ...ran(true, "pnpm lint", "9 s", [green("No problems found.")]),
          { text: "Committed: Invoices list sums only the month's invoices", meta: "2 files" },
        ],
      },
      {
        name: "CI checks",
        status: "passed",
        start: 1_359,
        took: 312,
        untimed: true,
        lines: ["Pushed autopilot/eng-611-invoice-totals", { text: "Opened the pull request", meta: "example-backend" }, { text: "Checks passed", meta: "test, lint, build" }],
      },
      {
        name: "Code review",
        status: "passed",
        start: 1_671,
        took: 169,
        untimed: true,
        lines: [{ text: "Codex reviewed the pull request", meta: "no findings" }, "Ready to merge"],
      },
    ],
  };
  return {
    base: {
      runnerId: id,
      kind: "agent",
      title: "ENG-611",
      repo: "backend",
      branch: "autopilot/eng-611-invoice-totals",
      commit: "7e1f2a3",
      trigger: "Fargate",
      status: "passed",
      startedAt: new Date(start).toISOString(),
      durationSeconds: 1_840,
      runAttempt: null,
      url: null,
      ticketKey: "ENG-611",
      pr: { number: 45, url: "https://example.com/pull/45" },
    },
    jobs: [job],
    live: false,
  };
}

/**
 * The workers whose run is one person's own (a draft), by their id on Runners, with who asked for
 * it: a member who is someone else is refused its log, as the server refuses it.
 */
export const SAMPLE_OWN_RUNS: Readonly<Record<string, string>> = { "agent-5e6f7a8b": "sample-approver" };

/** That worker's draft, by its id, with who asked for it: anyone else but an admin is refused it on New task. */
export const SAMPLE_OWN_DRAFTS: Readonly<Record<string, string>> = { "5e6f7a8b9c0d": "sample-approver" };

/** A worker that drafted tickets: no repository, no branch. */
function draftingAgent(id: string): RunPlan {
  const start = Date.now() - 9 * HOUR;
  const job: JobPlan = {
    id: "worker",
    name: "Agent worker",
    status: "passed",
    start,
    took: 95,
    url: null,
    steps: [
      {
        name: "Intake",
        status: "passed",
        start: 0,
        took: 20,
        untimed: true,
        lines: ["Read the request: tickets for the billing page", "Read the Figma frame Billing / Plan"],
      },
      {
        name: "Plan review",
        status: "passed",
        start: 20,
        took: 75,
        untimed: true,
        lines: [
          { text: "Drafted ENG-617: Show the plan name on the billing page", meta: "web" },
          { text: "Drafted ENG-618: Plan names from the API", meta: "backend" },
          "Saved the drafts for a person to send",
        ],
      },
    ],
  };
  return {
    base: {
      runnerId: id,
      kind: "agent",
      title: "Drafting tickets",
      repo: null,
      branch: null,
      commit: null,
      trigger: "Fargate",
      status: "passed",
      startedAt: new Date(start).toISOString(),
      durationSeconds: 95,
      runAttempt: null,
      url: null,
      ticketKey: null,
      pr: null,
    },
    jobs: [job],
    live: false,
  };
}

/** A run whose logs are no longer kept: its steps are there, their lines are not. */
function goneRun(id: string): RunPlan {
  const plan = passedRun(id, "OTA", "mobile", "main", "manual", 3 * DAY + 2 * HOUR);
  for (const job of plan.jobs) job.log = "gone";
  return { ...plan, base: { ...plan.base, durationSeconds: 402, title: "OTA" } };
}

function planOf(id: string): RunPlan | null {
  switch (id) {
    case "gh-mobile-1003":
      return testRun(id, "failed", 40 * MINUTE);
    case "gh-mobile-1002":
      return testRun(id, "fixed", 3 * HOUR);
    case "gh-mobile-1001":
      return passedRun(id, "Test", "mobile", "autopilot/eng-310-dashboard-sections-in-api-order", "pull request", 5 * HOUR);
    case "gh-web-3001":
      return runningTest(id);
    case "gh-backend-2002":
      return failedDeploy(id);
    case "gh-backend-2001":
      return passedRun(id, "Deploy to ECS", "backend", "main", "push to main", 26 * HOUR);
    case "gh-mobile-1000":
      return goneRun(id);
    case "agent-0a1b2c3d":
      return liveAgent(id);
    case "agent-9f8e7d6c":
      return finishedAgent(id);
    case "agent-5e6f7a8b":
      return draftingAgent(id);
    default:
      return null;
  }
}

/** The job whose lines an answer carries: the one asked for, else the first that failed, else the first. */
function pickedJob(plan: RunPlan, asked: string | null): string | null {
  if (asked !== null) return asked;
  return (plan.jobs.find((job) => job.status === "failed") ?? plan.jobs[0])?.id ?? null;
}

export const RUN_LOG_SAMPLES: readonly SampleRoute[] = [
  {
    method: "GET",
    path: "/api/runners/runs/:id/log",
    async answer({ params, query, scenario }: SampleCall) {
      if (scenario === "slow") await new Promise((resolve) => window.setTimeout(resolve, SLOW_MS));
      const plan = planOf(params.id ?? "");
      if (plan === null) return { status: 404, body: { error: "no such run" } };
      const job = pickedJob(plan, query.get("job"));
      if (job !== null && !plan.jobs.some((one) => one.id === job)) {
        return { status: 404, body: { error: "no such job in this run" } };
      }
      const jobs = plan.jobs.map((one) => {
        const made = jobOf(plan.base.runnerId, one, one.id === job);
        // The log could not be read just now.
        return scenario === "error" && one.id === job && made.log === "read"
          ? { ...made, log: "failed" as const, steps: made.steps.map((step) => ({ ...step, lines: [], cut: 0 })) }
          : made;
      });
      const body: RunLog = { ...plan.base, jobs, job, live: plan.live, generatedAt: new Date().toISOString() };
      return { status: 200, body };
    },
  },
];
