/**
 * Made-up data: reviews by role. Every ticket, person and address here is invented.
 *
 * - ENG-911's run (its run page): Codex reviews the plan and asks for changes, then approves it;
 *   reviews the change twice (three severe findings, then one fixed, one argued, one found
 *   again), and the note that settles them says what became of each.
 * - ENG-901's run: the code review could not run, and says why. No card.
 * - ENG-911's ticket page: web #14's newest review left findings of every severity open and one
 *   fixed, so Merge's confirm counts them and Request changes lists them; backend #35's review is
 *   of an older commit; ENG-901's web #12 had no review, and ENG-902's none at all.
 * - Request changes in the scenarios: `two-pulls` has backend #35 still open, so the list groups
 *   two pull requests (and #35's says it is before the latest commit); `moved-on` has web #14's
 *   review before its latest commit; `long-review` has web #14's findings written at length, so
 *   the ones ticked to begin with go as two comments (the card says simply that they all go).
 */
import {
  type SettledFinding,
  bindingName,
  defaultRepoSkillSettings,
  fitReviewCard,
  numberFindings,
  pullFindingsOf,
  settleFindings,
  shownFinding,
  type PullFindings,
  type ReviewCard,
  type ReviewFinding,
} from "@autopilot/core/screens";
import type { FeatureDetail, RunEvent, RunSummary, TicketRuns } from "../api/types";
import type { SampleRoute } from "./registry";
import { sampleSkillsOf } from "./skills-settings";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();
const older = (sha: string) => [...sha].reverse().join("");

const REVIEW_RUN = "7b1c2d3e4f50";
const NO_REVIEW_RUN = "7b1c2d3e4f51";
// The web repository's reviewer and rubric, as the sample's Settings → Skills has them.
const WEB = sampleSkillsOf("web") ?? defaultRepoSkillSettings();
const BY = bindingName(WEB.bindings.codeReviewer);
const RUBRIC = WEB.defaultSkill;

const finding = (
  severity: ReviewFinding["severity"],
  dimension: ReviewFinding["dimension"],
  title: string,
  place: string,
  same?: string,
): ReviewFinding => ({ severity, dimension, title, place, why: "", fix: "", ...(same ? { same } : {}) });

/* ------------------------------------------------------------------ the reviews */

const PLAN_FINDINGS = numberFindings(
  [
    finding("high", "business_flow", "The plan counts attempts per address only, not per account", "Step 2"),
    finding("medium", "delivery", "No step says how the limit is tested", "Step 4"),
  ],
  1,
  0,
);

const FIRST = numberFindings(
  [
    finding("high", "bugs", "The attempt counter resets when the server restarts", "src/auth/limits/store.ts:41"),
    finding("critical", "security", "A locked account can still sign in through the token refresh route", "src/auth/refresh.ts:18"),
    finding("high", "business_flow", "A locked account is not told when it may try again", "src/auth/limits/messages.ts:9"),
    finding("medium", "architecture", "The limit's numbers are written in two places", "src/auth/limits/config.ts:3"),
    finding("low", "delivery", "A test name says per minute where the limit is per hour", "src/auth/limits/store.test.ts:57"),
  ],
  1,
  0,
);
const SECOND = numberFindings(
  [finding("high", "business_flow", "A locked account is still not told when it may try again", "src/auth/limits/messages.ts:9", "F3")],
  2,
  FIRST.length,
);
const SETTLED = settleFindings(
  [
    { ran: true, findings: FIRST },
    { ran: true, findings: SECOND },
  ],
  [
    [
      { id: "F1", outcome: "fixed", reason: "" },
      { id: "F2", outcome: "argued", reason: "The refresh route checks the lock before it gives a token: see src/auth/refresh.ts:12." },
      { id: "F3", outcome: "fixed", reason: "" },
    ],
  ],
);

const card = (role: ReviewCard["role"], round: number, findings: ReviewCard["findings"], settled = false): ReviewCard =>
  fitReviewCard({ role, by: BY, rubric: RUBRIC, round, findings, more: 0, ...(settled ? { settled: true } : {}) });

/* ------------------------------------------------------------------ the runs */

type Step = Omit<RunEvent, "v" | "seq" | "ts" | "runId"> & { at: number };

const REVIEW_STEPS: Step[] = [
  { at: 0, phase: 0, kind: "run", title: "Reading the ticket", doing: "Reading the ticket" },
  { at: 1, phase: 1, kind: "run", title: "Claude Code sent its plan", doing: "Codex is reviewing the plan" },
  {
    at: 3,
    phase: 2,
    kind: "review",
    title: "Codex asked for changes to the plan",
    verdict: "changes",
    round: 1,
    note: "Count attempts per account as well, or one account can be tried from many addresses.",
    reviewCard: card("plan", 1, PLAN_FINDINGS.map((each) => shownFinding(each))),
    doing: "Claude Code is changing the plan",
  },
  {
    at: 5,
    phase: 2,
    kind: "review",
    title: "Codex approved the plan",
    verdict: "approved",
    round: 2,
    note: "",
    reviewCard: card("plan", 2, []),
    doing: "Waiting for the plan's approval",
  },
  { at: 9, phase: 3, kind: "run", title: "Started Claude Code", doing: "Claude Code is working on the ticket" },
  { at: 40, phase: 3, kind: "run", title: "Pushed autopilot/eng-911-limit-sign-in-attempts", meta: "4f2a9c1", doing: "Opening the pull request" },
  { at: 41, phase: 3, kind: "run", title: "Opened pull request #14", doing: "" },
  { at: 42, phase: 4, kind: "run", title: "Waiting for the checks on the pull request", meta: "ci.yml", doing: "Waiting for CI" },
  { at: 44, phase: 5, kind: "run", title: "Asked Codex to review the pull request", doing: "Codex is reviewing the change" },
  {
    at: 52,
    phase: 5,
    kind: "review",
    title: "Codex asked for changes",
    verdict: "changes",
    round: 1,
    reviewCard: card("code", 1, FIRST.map((each) => shownFinding(each))),
    doing: "Claude Code is answering the review's findings",
  },
  { at: 53, phase: 5, kind: "run", title: "Claude Code is answering the review's findings", meta: "round 1 of 2", note: "3 critical or high findings", doing: "Claude Code is answering the review's findings" },
  { at: 60, phase: 5, kind: "run", title: "Claude Code answered the review's findings", meta: "2 fixed, 1 argued", doing: "Running the full test suite" },
  { at: 63, phase: 5, kind: "run", title: "Pushed the answer to the review", meta: "9b07e3d", doing: "Codex is reviewing the change" },
  { at: 64, phase: 5, kind: "run", title: "Asked Codex to review the change again", meta: "second round", doing: "Codex is reviewing the change" },
  {
    at: 66,
    phase: 5,
    kind: "review",
    title: "Codex asked for changes",
    verdict: "changes",
    round: 2,
    reviewCard: card("code", 2, SECOND.map((each) => shownFinding(each))),
    doing: "Leaving the review on the pull request",
  },
  {
    at: 67,
    phase: 5,
    kind: "note",
    title: "What became of the code review's findings",
    reviewCard: card("code", 2, SETTLED.map((each) => shownFinding(each)), true),
    doing: "Leaving the review on the pull request",
  },
  {
    at: 72,
    phase: 5,
    kind: "end",
    title: "Opened a pull request",
    note: "Sign-in attempts are limited per account and per address. One finding from the code review is still open.",
    status: "done",
    doing: "",
  },
];

const NO_REVIEW_STEPS: Step[] = [
  { at: 0, phase: 0, kind: "run", title: "Reading the ticket", doing: "Reading the ticket" },
  { at: 9, phase: 3, kind: "run", title: "Started Claude Code", doing: "Claude Code is working on the ticket" },
  { at: 30, phase: 3, kind: "run", title: "Opened pull request #12", doing: "" },
  { at: 31, phase: 4, kind: "run", title: "Waiting for the checks on the pull request", meta: "ci.yml", doing: "Waiting for CI" },
  { at: 34, phase: 5, kind: "run", title: "Asked Codex to review the pull request", doing: "Codex is reviewing the change" },
  { at: 36, phase: 5, kind: "note", title: "Codex did not review the change", note: "No Codex API key is set.", bad: true, doing: "" },
  { at: 37, phase: 5, kind: "end", title: "Opened a pull request", note: "The billing page shows the plan's name.", status: "done", doing: "" },
];

interface SampleRun {
  key: string;
  title: string;
  repo: "backend" | "mobile" | "web";
  runId: string;
  steps: Step[];
  pull: number;
  ago: number;
}

const RUNS: readonly SampleRun[] = [
  { key: "ENG-911", title: "Limit sign-in attempts per account and per address", repo: "web", runId: REVIEW_RUN, steps: REVIEW_STEPS, pull: 14, ago: 2 * HOUR },
  { key: "ENG-901", title: "Show the plan name on the billing page", repo: "web", runId: NO_REVIEW_RUN, steps: NO_REVIEW_STEPS, pull: 12, ago: 4 * HOUR },
];

const startOf = (run: SampleRun) => Date.now() - run.ago;

function eventsOf(run: SampleRun): RunEvent[] {
  const start = startOf(run);
  return run.steps.map(({ at, ...step }, index) => ({ v: 1, seq: index + 1, ts: iso(start + at * MINUTE), runId: run.runId, ...step }));
}

function summaryOf(run: SampleRun): RunSummary {
  const events = eventsOf(run);
  return {
    runId: run.runId,
    kind: "run",
    ticketKey: run.key,
    ticketTitle: run.title,
    ticketUrl: `https://example.com/linear/issue/${run.key}`,
    repo: run.repo,
    state: "done",
    phase: 5,
    doing: "",
    command: null,
    filesChanged: 4,
    startedAt: iso(startOf(run)),
    endedAt: events.at(-1)!.ts,
    pullUrl: `https://example.com/github/${run.repo}/pull/${run.pull}`,
    branch: `autopilot/${run.key.toLowerCase()}`,
    planning: false,
    stoppedBy: null,
    claude: { model: "claude-opus-5-5", effort: "max" },
    usage: null,
  };
}

const runRoutes = (run: SampleRun): SampleRoute[] => [
  {
    method: "GET",
    path: `/api/tickets/${run.key}/runs`,
    answer: () => ({
      status: 200,
      body: {
        ticket: { key: run.key, title: run.title, url: `https://example.com/linear/issue/${run.key}` },
        current: null,
        earlier: [summaryOf(run)],
        generatedAt: iso(Date.now()),
      } satisfies TicketRuns,
    }),
  },
  {
    method: "GET",
    path: `/api/runs/${run.runId}/events`,
    answer: () => ({ status: 200, body: { runId: run.runId, events: eventsOf(run), next: null, done: true } }),
  },
];

/** The two runs' pages. They come before the other runs' samples, which answer for any ticket. */
export const REVIEWS_SAMPLES: readonly SampleRoute[] = RUNS.flatMap(runRoutes);

/* ------------------------------------------------------------------ the ticket page */

const at = (ms: number) => iso(Date.now() - ms);

/** A finding of the ticket page's newest review, settled, with what the reviewer wrote. */
const settled = (
  id: string,
  severity: SettledFinding["severity"],
  dimension: SettledFinding["dimension"],
  title: string,
  place: string,
  why: string,
  fix: string,
  outcome: SettledFinding["outcome"] = "left",
  reason?: string,
): SettledFinding => ({ id, round: 1, severity, dimension, title, place, why, fix, outcome, ...(reason ? { reason } : {}) });

/** web #14's newest review: open findings of every severity, and one the author fixed. */
const WEB_14: SettledFinding[] = [
  settled(
    "F1",
    "high",
    "bugs",
    "The attempt counter resets when the server restarts",
    "src/auth/limits/store.ts:41",
    "The counts live in memory, so a deploy or a crash gives every account a fresh set of attempts.",
    "Keep the counts in the shared cache with an expiry of one hour.",
    "fixed",
  ),
  settled(
    "F2",
    "critical",
    "security",
    "A locked account can still sign in through the token refresh route",
    "src/auth/refresh.ts:18",
    "The refresh route issues a new token without looking at the lock, so the limit can be stepped around.",
    "Check the lock in the refresh route before a token is issued, and add a test for a locked account.",
    "left",
    "The review found it again after the author answered it.",
  ),
  settled(
    "F3",
    "high",
    "business_flow",
    "A locked account is not told when it may try again",
    "src/auth/limits/messages.ts:9",
    "The message says the account is locked but not for how long, so people retry and stay locked.",
    "Say the time the lock ends in the message, in the person's own time zone.",
  ),
  settled(
    "F4",
    "medium",
    "architecture",
    "The limit's numbers are written in two places",
    "src/auth/limits/config.ts:3",
    "The server and the sign-in form each hold the limit, and they will drift apart.",
    "Read the limit from one setting and send it to the form.",
  ),
  settled(
    "F5",
    "medium",
    "bugs",
    "Attempts from the mobile app and the website are counted apart, so an account gets twice the attempts it should when someone signs in from both",
    "src/auth/limits/keys.ts:12",
    "The key for the count includes the client's name.",
    "Count by account alone.",
  ),
  settled(
    "F6",
    "low",
    "delivery",
    "A test name says per minute where the limit is per hour",
    "src/auth/limits/store.test.ts:57",
    "The name misleads the next reader.",
    "Rename the test.",
  ),
];

/** backend #35's review, before its latest commit. */
const BACKEND_35: SettledFinding[] = [
  settled(
    "F1",
    "high",
    "bugs",
    "The cleanup job can delete a lock that is still running",
    "internal/limits/cleanup.go:31",
    "It deletes by age alone, so a lock made a second before the cutoff goes with the old ones.",
    "Delete only locks whose end time has passed.",
  ),
  settled(
    "F2",
    "medium",
    "bugs",
    "The cleanup job reads every row to find the old ones",
    "internal/limits/cleanup.go:22",
    "It loads the whole table on each pass.",
    "Select by the end time, with an index on it.",
  ),
  settled("F3", "low", "delivery", "A log line says attempt where it means attempts", "internal/limits/store.go:88", "", "Fix the word."),
];

/** A text said again until it is about 950 characters, ending on a whole sentence. */
const long = (text: string): string => {
  const said: string[] = [];
  while ((said.length + 1) * (text.length + 1) <= 950) said.push(text);
  return said.join(" ");
};

/** A finding whose reviewer wrote at length: why it matters and the fix, each a long paragraph. */
const atLength = (finding: SettledFinding): SettledFinding => ({
  ...finding,
  why: long(finding.why),
  fix: long(finding.fix),
});

const reviewOf = (findings: SettledFinding[], sha: string, ago: number, rounds = 2): PullFindings =>
  pullFindingsOf({ v: 1, repo: "", pull: 1, runId: REVIEW_RUN, sha, at: at(ago), by: BY, rubric: RUBRIC, rounds, didNotRun: null, findings });

function findingsFor(key: string, pull: { repo: string; number: number; headSha: string }, scenario: string | null): PullFindings | null {
  switch (`${key}|${pull.number}`) {
    case "ENG-911|14":
      return reviewOf(scenario === "long-review" ? WEB_14.map(atLength) : WEB_14, scenario === "moved-on" ? older(pull.headSha) : pull.headSha, HOUR);
    case "ENG-911|35":
      // Reviewed before the last commit was pushed.
      return reviewOf(BACKEND_35, older(pull.headSha), 5 * HOUR, 1);
    case "ENG-901|12":
      return { by: BY, rubric: RUBRIC, rounds: 0, didNotRun: "No Codex API key is set.", findings: [], open: 0, at: at(4 * HOUR), sha: pull.headSha };
    default:
      return null;
  }
}

/** A ticket page's rows with each pull request's code review, where the samples have one. */
function withFindings(detail: FeatureDetail, scenario: string | null): FeatureDetail {
  return {
    ...detail,
    repos: detail.repos.map((row) => {
      const findings = row.pull && row.evidence ? findingsFor(detail.key, row.pull, scenario) : null;
      if (!findings || !row.evidence) return row;
      // A severe finding still open: the last review asked for changes, and the table says so.
      const codex =
        findings.open > 0
          ? { verdict: "request_changes" as const, text: "Critical or high findings are still open after two rounds.", at: findings.at, sha: findings.sha }
          : row.evidence.codex;
      return { ...row, evidence: { ...row.evidence, findings, codex } };
    }),
  };
}

/** The ticket page's samples, with the code reviews added to what they answer. */
export function withSampleReviews(routes: readonly SampleRoute[]): SampleRoute[] {
  return routes.map((route) =>
    route.method === "GET" && route.path === "/api/features/:key"
      ? {
          ...route,
          async answer(call) {
            const answered = await route.answer(call);
            return answered.status === 200 ? { ...answered, body: withFindings(answered.body as FeatureDetail, call.scenario) } : answered;
          },
        }
      : route,
  );
}
