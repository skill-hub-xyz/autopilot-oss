/**
 * Made-up answers for the live run. Every ticket, person and address here is invented;
 * an address is on example.com.
 *
 * The run streams: from the first time a page asks, its steps come out over about a minute
 * and a quarter, as a real run's would over half an hour, then it ends with a pull request.
 * Stop run ends it as cancelled a moment later. `?sample=` picks a case:
 * - `empty`: the ticket has had no run.
 * - `nolog`: its one run ended long ago, and its steps were not kept.
 * - `error`: Linear and the log cannot be read.
 * - `slow`: every answer takes three seconds.
 * - `afresh`: the run does not go on from the run before (it kept no session), and says why.
 *
 * The run goes on from the session of the ticket's run before (docs/sessions.md), and is handed
 * the ticket's history: what was answered, and the notes earlier runs left. A question asked
 * again is answered from it.
 *
 * ENG-918's run is a live session instead, from session.ts: it asks, and waits for the answer.
 * ENG-917's run is from a server before sessions: its page has no question cards or reply box.
 */
import type {
  ActiveRuns,
  PlanItem,
  RunEvent,
  RunEventsPage,
  RunSummary,
  SessionUsage,
  StopRunResult,
  ScreenshotLinks,
  TicketRuns,
  TranscriptLink,
} from "../api/types";
import { codexCostUsd, usageTotal } from "@autopilot/core/screens";
import { SAMPLE_BLOCKED, backlog, sampleBlockedStands, sampleHeldRow, sampleWasSent } from "./home";
import type { SampleAnswer, SampleCall, SampleRoute } from "./registry";
import {
  SESSION_RUN,
  SESSION_TICKET,
  SESSION_TITLE,
  SESSION_URL,
  answerSession,
  messageSession,
  saidInSession,
  sessionEvents,
  sessionRun,
  stopSession,
} from "./session";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SLOW_MS = 3000;

const RUN_ID = "5a3b1e0c9d21";
const FAILED_RUN = "4f2a90b7c3e8";
const STOPPED_RUN = "3e19c4d5a6b0";
const TITLE = "Replace the manifest's placeholder names";
const BRANCH = "autopilot/eng-917-replace-manifest-placeholders";
const PULL = "https://example.com/pulls/web/15";

function ticketUrl(key: string): string {
  return `https://example.com/linear/${key}`;
}

const items = (texts: string[], done: number): PlanItem[] =>
  texts.map((text, index) => ({ text, status: index < done ? "done" : index === done ? "active" : "todo" }));

const STEPS_TEXT = [
  "Find where the placeholder names are used",
  "Put the app's own names in the manifest",
  "Use the same name in the page title",
  "Run the tests",
];

type Step = Omit<RunEvent, "v" | "seq" | "ts" | "runId"> & { at: number };

/** What the run's Claude Code sessions used, at API prices, and its Codex calls, at list prices (core's usage.ts). */
const WORK_USED: SessionUsage = {
  company: "anthropic",
  step: "work",
  model: "claude-opus-5-5",
  effort: "max",
  costUsd: 3.4172,
  tokens: { input: 1_840, output: 41_260, cacheRead: 2_318_400, cacheWrite: 96_310 },
  turns: 38,
  ms: 11 * MINUTE + 42 * SECOND,
};
const EXPLAIN_USED: SessionUsage = {
  company: "anthropic",
  step: "explain",
  model: "claude-opus-5-5",
  effort: "max",
  costUsd: 0.4268,
  tokens: { input: 220, output: 3_940, cacheRead: 412_900, cacheWrite: 8_150 },
  turns: 4,
  ms: 58 * SECOND,
};
const REVIEW_TOKENS = { input: 16_466, output: 5_318, cacheRead: 31_744, cacheWrite: 0 };
const REVIEW_USED: SessionUsage = {
  company: "openai",
  step: "code_review",
  model: "gpt-6.2-sol",
  effort: "high",
  costUsd: codexCostUsd("gpt-6.2-sol", REVIEW_TOKENS),
  tokens: REVIEW_TOKENS,
  turns: 1,
  ms: 6 * SECOND + 400,
};
/**
 * The failed run before it: its fix of the tests was stopped before Claude Code said its cost,
 * and its code review ran on Codex's default model, whose name and price are not known.
 */
const FAILED_USED: SessionUsage[] = [
  { ...WORK_USED, model: "claude-sonnet-5-5", effort: "high", costUsd: 1.0816, turns: 27, ms: 8 * MINUTE + 5 * SECOND },
  { ...REVIEW_USED, model: null, costUsd: null, tokens: { input: 9_204, output: 3_870, cacheRead: 22_016, cacheWrite: 0 }, ms: 51 * SECOND },
  {
    company: "anthropic",
    step: "tests",
    model: "claude-sonnet-5-5",
    effort: "high",
    costUsd: null,
    tokens: { input: 310, output: 6_020, cacheRead: 388_000, cacheWrite: 21_400 },
    turns: null,
    ms: 3 * MINUTE + 11 * SECOND,
  },
];

/** The run's steps, each at its second from the start. */
const SCRIPT: Step[] = [
  { at: 4, phase: 0, kind: "run", title: "Reading the ticket", doing: "Reading the ticket" },
  {
    at: 6,
    phase: 0,
    kind: "run",
    title: "Cloned web",
    meta: "main at 1a2b3c4",
    doing: "Preparing the agent's copy",
    from: { answers: 1, comments: 0, rules: "CLAUDE.md", figma: "none" },
  },
  {
    at: 7,
    phase: 0,
    kind: "run",
    title: "Read the ticket's history",
    meta: "1 answer · 1 note · 2 earlier runs",
    note: "Answered on 9 Dec, 10:12 UTC: TeamDesk\nNote from run 4f2a90b7c3e8: The names are also in index.html's title. The test in src/manifest.test.ts spells the name.",
    doing: "Preparing the agent's copy",
  },
  {
    at: 8,
    phase: 0,
    kind: "run",
    title: "Picked up the session of run 4f2a90b7c3e8",
    note: "Continues run 4f2a90b7c3e8, which failed after Claude Code finished, from where it was on 9 Dec, 10:26 UTC.",
    doing: "Claude Code carries on where it stopped",
  },
  { at: 9, phase: 3, kind: "run", title: "Started Claude Code", meta: "40 min", doing: "Claude Code is working on the ticket" },
  {
    at: 10,
    phase: 3,
    kind: "run",
    title: "Answered from the ticket's history",
    meta: "1 question",
    note: "Which name should the app use?",
    doing: "Claude Code is working on the ticket",
  },
  {
    at: 12,
    phase: 3,
    kind: "search",
    title: "Searched with rg -n \"short_name|Placeholder\"",
    meta: "3 found",
    code: '$ rg -n "short_name|Placeholder"\npublic/manifest.json:2:  "name": "Placeholder App",\npublic/manifest.json:3:  "short_name": "Placeholder",\nindex.html:7:    <title>Placeholder App</title>',
    doing: "Claude Code is working on the ticket",
  },
  { at: 15, phase: 3, kind: "read", title: "Read public/manifest.json", meta: "lines 1–24", doing: "Claude Code is working on the ticket" },
  {
    at: 18,
    phase: 3,
    kind: "plan",
    title: "Made a checklist of 4 steps",
    items: items(STEPS_TEXT, 1),
    doing: STEPS_TEXT[1] ?? "",
  },
  {
    at: 21,
    phase: 3,
    kind: "note",
    title: "Claude",
    note: "The manifest still has the template's names. I'll use the app's own name, and keep the short name under 12 characters so it fits under the icon.",
    doing: STEPS_TEXT[1] ?? "",
  },
  {
    at: 25,
    phase: 3,
    kind: "edit",
    title: "Edited public/manifest.json",
    meta: "+2 −2",
    file: "public/manifest.json",
    add: 2,
    del: 2,
    doing: STEPS_TEXT[1] ?? "",
  },
  { at: 28, phase: 3, kind: "plan", title: "Updated its checklist: 2 of 4 done", items: items(STEPS_TEXT, 2), doing: STEPS_TEXT[2] ?? "" },
  { at: 31, phase: 3, kind: "edit", title: "Edited index.html", meta: "+1 −1", file: "index.html", add: 1, del: 1, doing: STEPS_TEXT[2] ?? "" },
  { at: 33, phase: 3, kind: "plan", title: "Updated its checklist: 3 of 4 done", items: items(STEPS_TEXT, 3), doing: STEPS_TEXT[3] ?? "" },
  {
    at: 38,
    phase: 3,
    kind: "run",
    title: "Ran pnpm test",
    meta: "failed after 6.1 s",
    bad: true,
    code: '$ pnpm test\n FAIL  src/manifest.test.ts\n  × names the app\n    expected "Teamdesk" to be "TeamDesk"\n Tests  1 failed | 41 passed (42)',
    doing: "Reading the failing test",
  },
  {
    at: 42,
    phase: 3,
    kind: "note",
    title: "Claude",
    note: "The test expects a capital D in the name. Fixing the manifest to match.",
    doing: "Fixing the name",
  },
  {
    at: 45,
    phase: 3,
    kind: "edit",
    title: "Edited public/manifest.json",
    meta: "+1 −1",
    file: "public/manifest.json",
    add: 1,
    del: 1,
    doing: "Running the tests again",
  },
  // A command that takes a while is printed when it starts and again when it ends, and the
  // screen shows the two as one row.
  { at: 46, phase: 3, kind: "run", title: "Ran pnpm test", meta: "running", code: "$ pnpm test", doing: "Running the tests again" },
  { at: 51, phase: 3, kind: "run", title: "Ran pnpm test", meta: "finished in 5.8 s", doing: "Running the tests again" },
  { at: 53, phase: 3, kind: "plan", title: "Updated its checklist: 4 of 4 done", items: items(STEPS_TEXT, 4), doing: "Finishing up" },
  // What the session used, as it ended: the Working from card adds these up. The stream does not show them.
  { at: 54, phase: 3, kind: "run", title: "Claude Code finished the work", used: WORK_USED, doing: "Finishing up" },
  // The pages it changed, as it saw them in the browser. The pictures' addresses lead nowhere.
  {
    at: 55,
    phase: 3,
    kind: "run",
    title: "Saved 3 screenshots",
    meta: "412 KB",
    shots: [
      { n: 1, page: "home", width: 375, imageWidth: 375, imageHeight: 1624, bytes: 98_000 },
      { n: 2, page: "home", width: 768, imageWidth: 768, imageHeight: 1180, bytes: 131_000 },
      { n: 3, page: "home", width: 1440, imageWidth: 1440, imageHeight: 900, bytes: 183_000 },
    ],
    doing: "Checking the change",
  },
  {
    at: 56,
    phase: 3,
    kind: "run",
    title: "Collected the change: 2 files",
    files: [
      { file: "public/manifest.json", add: 3, del: 3 },
      { file: "index.html", add: 1, del: 1 },
    ],
    doing: "Checking the change",
  },
  { at: 59, phase: 5, kind: "run", title: "Asked Codex to review the change", doing: "Codex is reviewing the change" },
  {
    at: 66,
    phase: 5,
    kind: "review",
    title: "Codex approved the change",
    verdict: "approved",
    round: 1,
    note: "The names match the test and the page title. Nothing else changed.",
    doing: "Pushing the branch",
  },
  { at: 66, phase: 5, kind: "run", title: "Codex finished reviewing the change", used: REVIEW_USED, doing: "Pushing the branch" },
  // The run's session explains its fix, as the last step before the pull request.
  { at: 67, phase: 5, kind: "run", title: "Claude Code is explaining the fix", doing: "Claude Code is explaining the fix" },
  { at: 68, phase: 5, kind: "run", title: "Explained the fix", meta: "2 files", doing: "Pushing the branch" },
  { at: 68, phase: 5, kind: "run", title: "Claude Code finished explaining the fix", used: EXPLAIN_USED, doing: "Pushing the branch" },
  { at: 69, phase: 5, kind: "run", title: `Pushed ${BRANCH}`, meta: "9f8e7d6", doing: "Opening the pull request" },
  { at: 72, phase: 5, kind: "run", title: "Opened pull request #15", doing: "" },
  { at: 74, phase: 5, kind: "run", title: "Saved the transcript", meta: "184 KB", doing: "Reporting the result" },
  {
    at: 75,
    phase: 5,
    kind: "end",
    title: "Opened a pull request",
    note: "Replaced the placeholder names in the manifest and the page title. The tests pass.",
    status: "done",
    doing: "",
  },
];

/** The same run when it does not go on from the run before: `?sample=afresh`. */
const AFRESH: Step[] = SCRIPT.flatMap((step): Step[] => {
  if (step.title.startsWith("Picked up the session")) {
    return [
      {
        ...step,
        title: "Started afresh",
        note: `Run ${FAILED_RUN} is not continued: it kept no session to go on from. Claude Code starts again with the ticket as it is now, and with its history.`,
        doing: "Preparing the agent's copy",
      },
    ];
  }
  return step.title === "Answered from the ticket's history" ? [] : [step];
});

/** The steps a stopped run prints on its way out. */
const STOPPED: Step[] = [
  { at: 0, phase: 3, kind: "run", title: "Saved the transcript", meta: "61 KB", doing: "Reporting the result" },
  { at: 1, phase: 3, kind: "end", title: "The run was stopped", note: "Stopped from the web app.", status: "cancelled", doing: "" },
];

/** When the streaming run began: the first time anything asked about it. */
let began: number | null = null;
/** When Stop run was pressed, in ms. */
let stoppedAt: number | null = null;

function clock(): number {
  began ??= Date.now();
  return Date.now() - began;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The steps printed so far, numbered. */
function printed(scenario: string | null = null): RunEvent[] {
  const now = clock();
  const start = began ?? Date.now();
  const steps = (scenario === "afresh" ? AFRESH : SCRIPT).filter((step) => step.at * SECOND <= now && (stoppedAt === null || start + step.at * SECOND < stoppedAt));
  if (stoppedAt !== null && !steps.some((step) => step.kind === "end")) {
    const since = Date.now() - stoppedAt;
    steps.push(
      ...STOPPED.filter((step) => step.at * SECOND <= since).map((step) => ({ ...step, at: (stoppedAt! - start) / SECOND + step.at })),
    );
  }
  return steps.map(({ at, ...step }, index) => ({
    v: 1,
    seq: index + 1,
    ts: iso(start + at * SECOND),
    runId: RUN_ID,
    ...step,
  }));
}

function streamingRun(key: string): RunSummary {
  const events = printed();
  const last = events[events.length - 1];
  const end = events.find((event) => event.kind === "end");
  const files = new Set(events.flatMap((event) => (event.kind === "edit" && event.file ? [event.file] : [])));
  const command = [...events].reverse().find((event) => event.code?.startsWith("$ "))?.code?.slice(2).split("\n")[0] ?? null;
  return {
    runId: RUN_ID,
    kind: "run",
    ticketKey: key,
    ticketTitle: TITLE,
    ticketUrl: ticketUrl(key),
    repo: "web",
    state: end?.status ?? (events.length === 0 ? "starting" : "running"),
    phase: last?.phase ?? 0,
    doing: last?.doing ?? "",
    command,
    filesChanged: files.size,
    startedAt: iso(began ?? Date.now()),
    endedAt: end?.ts ?? null,
    pullUrl: end?.status === "done" ? PULL : null,
    branch: BRANCH,
    planning: false,
    stoppedBy: stoppedAt === null ? null : "sample-approver",
    claude: { model: "claude-opus-5-5", effort: "max" },
    // Its end note's record once it has ended; while it goes, the page adds up its events.
    usage: end ? usageTotal(events.flatMap((event) => (event.used ? [event.used] : []))) : null,
  };
}

function pastRun(key: string, runId: string, over: Partial<RunSummary>): RunSummary {
  return {
    runId,
    kind: "run",
    ticketKey: key,
    ticketTitle: TITLE,
    ticketUrl: ticketUrl(key),
    repo: "web",
    state: "failed",
    phase: 0,
    doing: "",
    command: null,
    filesChanged: 0,
    startedAt: iso(Date.now() - 2 * DAY),
    endedAt: iso(Date.now() - 2 * DAY + 14 * MINUTE),
    pullUrl: null,
    branch: BRANCH,
    planning: false,
    stoppedBy: null,
    claude: { model: "claude-sonnet-5-5", effort: "high" },
    ...over,
  };
}

function ticketRuns(key: string, scenario: string | null): TicketRuns {
  const generatedAt = iso(Date.now());
  if (key === SESSION_TICKET && scenario !== "empty") {
    const run = sessionRun();
    const ticket = { key, title: SESSION_TITLE, url: SESSION_URL };
    const live = run.state === "starting" || run.state === "running";
    return { ticket, current: live ? run : null, earlier: live ? [] : [run], generatedAt };
  }
  // A held ticket has had no run, and none comes until what blocks it is in (held.ts on the server).
  const heldRow = sampleHeldRow(key);
  if (heldRow !== undefined) {
    return { ticket: { key, title: heldRow.title, url: heldRow.url }, current: null, earlier: [], held: heldRow.held, generatedAt };
  }
  // The blocked ticket before it is held: never sent, or sent a moment ago.
  if (key === SAMPLE_BLOCKED.key && sampleBlockedStands() !== "held") {
    return { ticket: { key, title: SAMPLE_BLOCKED.title, url: ticketUrl(key) }, current: null, earlier: [], generatedAt };
  }
  // A backlog ticket not sent yet has had no run: its page offers the Send sheet.
  const waiting = backlog().find((row) => row.key === key);
  if (waiting !== undefined && !sampleWasSent(key)) {
    return { ticket: { key, title: waiting.title, url: waiting.url }, current: null, earlier: [], generatedAt };
  }
  const ticket = { key, title: TITLE, url: ticketUrl(key) };
  if (scenario === "empty") return { ticket, current: null, earlier: [], generatedAt };
  const failed = pastRun(key, FAILED_RUN, { usage: usageTotal(FAILED_USED) });
  const stopped = pastRun(key, STOPPED_RUN, {
    state: "cancelled",
    startedAt: iso(Date.now() - 5 * DAY),
    endedAt: iso(Date.now() - 5 * DAY + 3 * MINUTE),
    stoppedBy: "sample-approver",
    // Started before runs said their model.
    claude: null,
  });
  // ENG-896's last run was adding to its pull request when a person merged it outside Autopilot:
  // stopped the run by itself (apps/api/src/pull-over.ts). It is no failure, and nobody is asked anything.
  if (key === "ENG-896") {
    const over = pastRun(key, "c0ffee000896", {
      repo: "backend",
      state: "cancelled",
      startedAt: iso(Date.now() - 40 * MINUTE),
      endedAt: iso(Date.now() - 26 * MINUTE),
      pullOver: { state: "merged", by: "sample-approver" },
    });
    const first = pastRun(key, "c0ffee000895", {
      repo: "backend",
      state: "done",
      startedAt: iso(Date.now() - 3 * HOUR),
      endedAt: iso(Date.now() - 2 * HOUR),
      pullUrl: "https://example.com/github/backend/pull/29",
    });
    return { ticket, current: null, earlier: [over, first], generatedAt };
  }
  // Home's ticket whose merge conflicts Claude fixes (home.ts) has no run going: the fix is not one.
  if (scenario === "nolog" || key === "ENG-913") return { ticket, current: null, earlier: [stopped], generatedAt };
  const streaming = streamingRun(key);
  // ?sample=within-reach: a run whose relay did not work, so Claude's sign-in was within reach of its commands.
  const run = scenario === "within-reach" ? { ...streaming, signInWithinReach: "the Claude API refused the sign-in sent through the relay (401)" } : streaming;
  const live = run.state === "starting" || run.state === "running";
  return live
    ? { ticket, current: run, earlier: [failed, stopped], generatedAt }
    : { ticket, current: null, earlier: [run, failed, stopped], generatedAt };
}

function eventsPage(runId: string, after: string | null, scenario: string | null): SampleAnswer {
  if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "AWS" } };
  if (runId === SESSION_RUN) return sessionEvents(after);
  const page = (body: RunEventsPage): SampleAnswer => ({ status: 200, body });
  if (runId !== RUN_ID || scenario === "nolog") {
    return page({ runId, events: [], next: null, done: true, missing: "no_log" });
  }
  const events = printed(scenario);
  const from = after === null ? 0 : Math.max(0, Number.parseInt(after, 10) || 0);
  const fresh = events.slice(from);
  if (events.length === 0) return page({ runId, events: [], next: "0", done: false, missing: "starting" });
  const ended = fresh.some((event) => event.kind === "end");
  return page({ runId, events: fresh, next: ended ? null : String(events.length), done: ended });
}

async function slowly(scenario: string | null, answer: () => SampleAnswer): Promise<SampleAnswer> {
  if (scenario === "slow") await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
  return answer();
}

export const RUNS_SAMPLES: readonly SampleRoute[] = [
  {
    method: "GET",
    path: "/api/tickets/:key/runs",
    answer: ({ params, scenario }: SampleCall) =>
      slowly(scenario, () =>
        scenario === "error"
          ? { status: 502, body: { error: "upstream", connector: "Linear" } }
          : { status: 200, body: ticketRuns((params.key ?? "ENG-917").toUpperCase(), scenario) },
      ),
  },
  {
    method: "GET",
    path: "/api/runs/:id/events",
    answer: ({ params, query, scenario }: SampleCall) =>
      slowly(scenario, () => eventsPage(params.id ?? "", query.get("after"), scenario)),
  },
  {
    method: "GET",
    path: "/api/runs/active",
    answer: ({ scenario }: SampleCall) =>
      slowly(scenario, () => {
        const runs = [streamingRun("ENG-917"), sessionRun()].filter(
          (run) => scenario !== "empty" && (run.state === "starting" || run.state === "running"),
        );
        const body: ActiveRuns = { runs, generatedAt: iso(Date.now()) };
        return { status: 200, body };
      }),
  },
  {
    method: "POST",
    path: "/api/runs/:id/stop",
    answer: ({ params }: SampleCall) => {
      if (params.id === SESSION_RUN) return stopSession();
      const run = streamingRun("ENG-917");
      const live = run.state === "starting" || run.state === "running";
      if (params.id !== RUN_ID || !live) {
        const body: StopRunResult = { ok: false, alreadyOver: true };
        return { status: 200, body };
      }
      stoppedAt ??= Date.now();
      const body: StopRunResult = { ok: true, ticketTold: true };
      return { status: 200, body };
    },
  },
  {
    method: "POST",
    path: "/api/runs/:id/answer",
    answer: ({ params, body }: SampleCall) =>
      params.id === SESSION_RUN
        ? answerSession(body)
        : { status: 409, body: { error: "This run waits on no answer." } },
  },
  {
    method: "POST",
    path: "/api/runs/:id/messages",
    answer: ({ params, body }: SampleCall) =>
      params.id === SESSION_RUN ? messageSession(body) : { status: 409, body: { error: "The run is over." } },
  },
  {
    method: "GET",
    path: "/api/runs/:id/said",
    answer: ({ params, query }: SampleCall) =>
      params.id === SESSION_RUN ? saidInSession(query) : { status: 404, body: { error: "no such answer" } },
  },
  {
    method: "GET",
    path: "/api/runs/:id/transcript",
    answer: ({ params }: SampleCall) => {
      const body: TranscriptLink = {
        url: `https://example.com/transcripts/${params.id ?? "run"}.jsonl`,
        expiresAt: iso(Date.now() + 5 * MINUTE),
      };
      return { status: 200, body };
    },
  },
  {
    method: "GET",
    path: "/api/runs/:id/screenshots",
    answer: ({ params, query }: SampleCall) => {
      const count = Math.min(12, Math.max(0, Number(query.get("count")) || 0));
      const body: ScreenshotLinks = {
        urls: Array.from({ length: count }, (_, i) => `https://example.com/screenshots/${params.id ?? "run"}/${i + 1}.png`),
        expiresAt: iso(Date.now() + 15 * MINUTE),
      };
      return { status: 200, body };
    },
  },
];
