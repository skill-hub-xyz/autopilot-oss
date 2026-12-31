import { describe, expect, it } from "vitest";
import {
  ASK_LIMITS,
  OWN_READS,
  RUN_ID,
  UNSAID_READS,
  THREAD_POST_MAX,
  ledgerKey,
  readPendingAsk,
  signRunToken,
  wholeAnswerKey,
  signSession,
  signTaskToken,
  type ActiveRuns,
  type AnswerRecord,
  type PendingAsk,
  type RunClaims,
  type RunEvent,
  type RunEventsPage,
  type RunInput,
  type RunResult,
  type ScreenshotLinks,
  type SessionMessage,
  type SessionSaid,
  type ShellData,
  type StopRunResult,
  type TicketRuns,
  type TranscriptLink,
} from "@autopilot/core";
import type { TaskSummary } from "@autopilot/connectors/aws";
import type { BoardNote } from "@autopilot/connectors/linear";
import { ObjectStore } from "@autopilot/connectors/s3";
import type { StopOutcome, WorkerTask } from "@autopilot/connectors/worker-tasks";
import { busyComment, resultComment, startOverComment, startedComment } from "../src/messages";
import type { Deps, ObjectStorePort } from "../src/ports";
import { STAMP_KEY } from "../src/stamp";
import { readCursor, writeCursor } from "../src/web/runs/events";
import { readStopNote, stopNote } from "../src/web/runs/notes";
import type { RunsPort } from "../src/web/runs/port";
import {
  ASK_SUPERSEDED,
  MAX_MESSAGES,
  MESSAGES_READ_BYTES,
  answerKey,
  answerRun,
  appendMessage,
  messagesKey,
  readMessages,
  parkedAnswerText,
  pendingKey,
  type Restart,
  type SessionObjects,
} from "../src/web/runs/sessions";
import { ANSWER_BODY_BYTES } from "../src/web/runs/routes";
import { SCREENSHOT_LINK_SECONDS, screenshotKey } from "../src/web/runs/screenshots";
import { transcriptKey } from "../src/web/runs/transcript";
import { pushing } from "./push-support";
import { BRANCH, ISSUE, ISSUE_ID, NOTES_SINCE, NOW, REPO, RUN_KEY, checkedKey, http, httpEvent, noted, setup, taggedObjects, type World } from "./world";

/**
 * The live run screen's endpoints: a run's events, a ticket's runs, the runs going on
 * now, Stop run, and the run's transcript. CloudWatch Logs, ECS, Linear and S3 are fakes.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };

const RUN = "0123456789ab";
const TASK = "0123456789abcdef0123456789abcdef";
const OTHER_RUN = "bbbbbbbbbbbb";
const OTHER_TASK = "b".repeat(32);
/** A ticket draft: a task that belongs to no ticket, with a run id of its own. */
const DRAFT = "d1d2d3d4d5d6";
const DRAFT_TASK = "d".repeat(32);
const LOG_KEPT_MS = 30 * 24 * 60 * 60_000;

const asApp = (method: string, path: string, body = "") =>
  httpEvent(method, path, body, {
    origin: ORIGIN,
    authorization: `Bearer ${signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600 }, RUN_KEY)}`,
    ...(body ? { "content-type": "application/json" } : {}),
  });

const claims = (change: Partial<RunClaims> = {}): RunClaims => ({
  v: 1,
  runId: RUN,
  issueId: ISSUE_ID,
  issueKey: "ENG-42",
  repo: REPO,
  branch: BRANCH,
  exp: NOW / 1000 + 600,
  ...change,
});

const asWorker = (path: string, runId = RUN) =>
  httpEvent("POST", path, "", { authorization: `Bearer ${signRunToken(claims({ runId }), RUN_KEY)}` });

const bodyOf = <T>(response: { body: string }) => JSON.parse(response.body) as T;

const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

let seq = 0;
/** One line as the worker prints an event. */
const line = (change: Partial<RunEvent> = {}) =>
  JSON.stringify({
    v: 1,
    seq: ++seq,
    ts: ago(1),
    runId: RUN,
    phase: 3,
    kind: "run",
    title: "Ran the tests",
    doing: "Claude Code is working on the ticket",
    ...change,
  });

/** A worker task as ECS lists it. */
const listed = (change: Partial<TaskSummary> = {}): TaskSummary => ({
  taskId: TASK,
  runId: RUN,
  startedBy: "autopilot/eng-42",
  createdAt: ago(5),
  lastStatus: "RUNNING",
  ...change,
});

/** A worker task as ECS describes it. */
const described = (change: Partial<WorkerTask> = {}): WorkerTask => ({
  taskId: TASK,
  lastStatus: "RUNNING",
  desiredStatus: "RUNNING",
  tagged: true,
  startedBy: "autopilot/eng-42",
  runId: RUN,
  ...change,
});

interface FakeRuns {
  /** What each task printed, by task id. A task that is not here has no stream. */
  streams: Record<string, string[]>;
  /** How ECS describes each task. One that is not here, it does not know. */
  tasks: Record<string, WorkerTask | null>;
  /** The task the log group's search finds. */
  found: string | null;
  readError?: Error;
  stopAnswer: StopOutcome | Error;
  reads: [string, string | undefined][];
  searched: [string, number][];
  describedTasks: string[];
  stops: [string, string, string][];
}

/** CloudWatch Logs and ECS, as the runs port reaches them. A token is the place in a stream. */
function fakeRuns(deps: Deps, change: Partial<FakeRuns> = {}): FakeRuns {
  const fake: FakeRuns = {
    streams: {},
    tasks: {},
    found: null,
    stopAnswer: { kind: "stopped", task: described() },
    reads: [],
    searched: [],
    describedTasks: [],
    stops: [],
    ...change,
  };
  const port: RunsPort = {
    logs: {
      read: async (taskId, after) => {
        fake.reads.push([taskId, after]);
        if (fake.readError) throw fake.readError;
        const lines = fake.streams[taskId];
        if (!lines) return null;
        const from = after ? Number(after.slice("f/".length)) : 0;
        return {
          lines: lines.slice(from).map((message, index) => ({ message, at: NOW + from + index })),
          next: `f/${lines.length}`,
        };
      },
      findTask: async (runId, since) => {
        fake.searched.push([runId, since]);
        return fake.found;
      },
    },
    tasks: {
      describe: async (taskId) => {
        fake.describedTasks.push(taskId);
        return fake.tasks[taskId] ?? null;
      },
      stopRun: async (taskId, runId, reason) => {
        fake.stops.push([taskId, runId, reason]);
        if (fake.stopAnswer instanceof Error) throw fake.stopAnswer;
        return fake.stopAnswer;
      },
    },
  };
  deps.ui.runs = port;
  return fake;
}

/** Autopilot's bucket, holding `json` by key. Every address it signs, and every read, is recorded. */
function fakeObjects(deps: Deps, fail?: Error, json: Record<string, unknown> = {}) {
  const signed: string[] = [];
  const objects: ObjectStorePort = {
    getJson: async (key) => {
      // Every signed-in read looks at the change stamp first (stamp.ts): no part of what is asked here.
      if (checkedKey(key) === STAMP_KEY) return null;
      signed.push(`read ${key}`);
      return json[key] ?? null;
    },
    putJson: async (key) => void checkedKey(key),
    uploadUrl: async (key, contentType, seconds, exact) => {
      signed.push(`upload ${checkedKey(key)} ${contentType} ${seconds}${exact ? ` exactly ${exact.bytes} bytes` : ""}`);
      if (fail) throw fail;
      return `https://example-bucket.s3.amazonaws.com/${key}?signed-put`;
    },
    downloadUrl: async (key, seconds, options) => {
      signed.push(`download ${checkedKey(key)} ${seconds}${options?.contentType ? ` as ${options.contentType}` : ""}`);
      if (fail) throw fail;
      return `https://example-bucket.s3.amazonaws.com/${key}?signed-get`;
    },
  };
  deps.ui.objects = objects;
  return signed;
}

function awsError(name: string): Error {
  return Object.assign(new Error(`${name}: not this time`), { name, $metadata: { httpStatusCode: 400 } });
}

let noteId = 0;
const note = (body: string, minutesAgo: number): BoardNote => ({ id: `note-${++noteId}`, body, createdAt: ago(minutesAgo) });
const startedNote = (runId: string, taskId: string, minutesAgo: number) =>
  note(startedComment({ repo: REPO, branch: BRANCH, runId, taskId }), minutesAgo);
const endedNote = (runId: string, result: RunResult, minutesAgo: number) =>
  note(resultComment(claims({ runId }), result), minutesAgo);

const PULL = "https://github.com/acme/site/pull/12";

describe("a run's events", () => {
  const events = (deps: Deps, after?: string, runId = RUN) =>
    http(asApp("GET", `/api/runs/${runId}/events${after === undefined ? "" : `?after=${after}`}`), deps);

  it("says the screen is not set up while the log group is not named", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.recentTasks = [listed()];
    deps.ui.runs = { logs: null, tasks: unusedTasks() };
    const response = await events(deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf<RunEventsPage>(response)).toEqual({ runId: RUN, events: [], next: null, done: true, missing: "not_set_up" });
  });

  it("gives the run's events from its task's stream, and only the run's, then goes on from there", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.recentTasks = [listed({ runId: OTHER_RUN, taskId: OTHER_TASK }), listed()];
    const fake = fakeRuns(deps, {
      streams: {
        [TASK]: [
          "Cloning acme/site",
          line({ phase: 0, title: "Cloned site", from: { answers: 1, comments: 0, rules: "CLAUDE.md", figma: "none" } }),
          line({ runId: OTHER_RUN, title: "Another run's event" }),
          '{"v":1,"seq":0,"title":"not an event"}',
          line({ kind: "edit", title: "Edited public/manifest.json", file: "public/manifest.json", add: 2, del: 2 }),
        ],
      },
    });

    const first = await events(deps);
    expect(first.statusCode).toBe(200);
    const page = bodyOf<RunEventsPage>(first);
    expect(page.events.map((event) => event.title)).toEqual(["Cloned site", "Edited public/manifest.json"]);
    expect(page.events[1]).toMatchObject({ kind: "edit", file: "public/manifest.json", add: 2, del: 2 });
    // What the run works from goes to the screen as the worker said it.
    expect(page.events[0]?.from).toEqual({ answers: 1, comments: 0, rules: "CLAUDE.md", figma: "none" });
    expect(page.done).toBe(false);
    expect(page).not.toHaveProperty("missing");
    // The cursor carries the task, its place in the stream, and when ECS says the task started.
    expect(readCursor(page.next!)).toEqual({ task: TASK, token: "f/5", since: NOW - 5 * 60_000 });

    fake.streams[TASK]!.push(line({ title: "Ran pnpm test", code: "$ pnpm test\nok" }));
    const second = bodyOf<RunEventsPage>(await events(deps, page.next!));
    expect(second.events.map((event) => event.title)).toEqual(["Ran pnpm test"]);
    expect(fake.reads).toEqual([
      [TASK, undefined],
      [TASK, "f/5"],
    ]);
    // ECS was asked once, for the first page. The cursor carries the task from then on.
    expect(fake.searched).toEqual([]);
  });

  it("never gives another run's lines, whatever task a cursor names", async () => {
    const { deps } = setup({ web: WEB_ON });
    fakeRuns(deps, { streams: { [OTHER_TASK]: [line({ runId: OTHER_RUN, title: "Another run's event" })] } });
    const page = bodyOf<RunEventsPage>(await events(deps, writeCursor({ task: OTHER_TASK })));
    expect(page.events).toEqual([]);
    expect(page.done).toBe(false);
  });

  it("ends at the run's end event", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.recentTasks = [listed()];
    fakeRuns(deps, {
      streams: {
        [TASK]: [
          line({ title: "Opened a pull request" }),
          line({ kind: "end", title: "Done", status: "done", pr: PULL, phase: 6 }),
          "Worker finished",
        ],
      },
    });
    const page = bodyOf<RunEventsPage>(await events(deps));
    expect(page.events.map((event) => event.kind)).toEqual(["run", "end"]);
    expect(page.events[1]).toMatchObject({ status: "done", pr: PULL });
    expect(page.done).toBe(true);
    expect(page.next).toBeNull();
  });

  it("says a run is starting while its task has printed nothing, and that it has no log once the task is over", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.recentTasks = [listed({ lastStatus: "PENDING" })];
    const fake = fakeRuns(deps, { tasks: { [TASK]: described({ lastStatus: "PENDING" }) } });

    const page = bodyOf<RunEventsPage>(await events(deps));
    expect(page).toMatchObject({ runId: RUN, events: [], done: false, missing: "starting" });
    expect(readCursor(page.next!)).toEqual({ task: TASK, since: NOW - 5 * 60_000 });

    fake.tasks[TASK] = described({ lastStatus: "STOPPED", desiredStatus: "STOPPED", stoppedAt: ago(10) });
    expect(bodyOf<RunEventsPage>(await events(deps, page.next!))).toEqual({
      runId: RUN,
      events: [],
      next: null,
      done: true,
      missing: "no_log",
    });
  });

  it("ends a run whose task stopped without its end, once its last lines have had a minute to come", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    let clock = NOW;
    deps.now = () => clock;
    world.recentTasks = [listed()];
    const stoppedAt = new Date(NOW - 30_000).toISOString();
    const fake = fakeRuns(deps, {
      streams: { [TASK]: [line({ title: "Ran pnpm build" })] },
      tasks: { [TASK]: described({ lastStatus: "STOPPED", desiredStatus: "STOPPED", stoppedAt }) },
    });

    const first = bodyOf<RunEventsPage>(await events(deps));
    expect(first.events).toHaveLength(1);
    // A page that brought lines does not ask ECS anything.
    expect(fake.describedTasks).toEqual([]);

    // Stopped 30 seconds ago: its last lines may still be on their way.
    const second = bodyOf<RunEventsPage>(await events(deps, first.next!));
    expect(second).toMatchObject({ events: [], done: false });
    expect(fake.describedTasks).toHaveLength(1);

    // A page soon after does not ask again.
    clock = NOW + 5_000;
    const third = bodyOf<RunEventsPage>(await events(deps, second.next!));
    expect(third.done).toBe(false);
    expect(fake.describedTasks).toHaveLength(1);

    clock = NOW + 40_000;
    const fourth = bodyOf<RunEventsPage>(await events(deps, third.next!));
    expect(fourth).toEqual({ runId: RUN, events: [], next: null, done: true });
    expect(fake.describedTasks).toHaveLength(2);
  });

  it("finds a run ECS no longer lists by searching the log group", async () => {
    const { deps } = setup({ web: WEB_ON });
    deps.launcher.recentTasks = async () => {
      throw new Error("ECS is not answering");
    };
    const fake = fakeRuns(deps, { found: TASK, streams: { [TASK]: [line({ title: "Read the ticket" })] } });
    const page = bodyOf<RunEventsPage>(await events(deps));
    expect(page.events.map((event) => event.title)).toEqual(["Read the ticket"]);
    expect(fake.searched).toEqual([[RUN, NOW - LOG_KEPT_MS]]);

    fake.found = null;
    expect(bodyOf<RunEventsPage>(await events(deps))).toEqual({
      runId: RUN,
      events: [],
      next: null,
      done: true,
      missing: "no_log",
    });
  });

  it("serves a task's events the same way: a draft's, by the draft's own id", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.recentTasks = [listed({ runId: DRAFT, taskId: DRAFT_TASK, startedBy: "autopilot/task-draft" })];
    const fake = fakeRuns(deps, {
      streams: {
        [DRAFT_TASK]: [
          line({ runId: DRAFT, phase: 0, title: "Read the request", doing: "Reading the repositories" }),
          line({ runId: DRAFT, phase: 0, kind: "end", title: "The draft is ready", status: "done", doing: "" }),
        ],
      },
    });
    const page = bodyOf<RunEventsPage>(await events(deps, undefined, DRAFT));
    expect(page.events.map((event) => event.title)).toEqual(["Read the request", "The draft is ready"]);
    expect(page).toMatchObject({ runId: DRAFT, done: true, next: null });

    // ECS no longer lists it: the log group's search finds its stream by the draft's id.
    world.recentTasks = [];
    fake.found = DRAFT_TASK;
    expect(bodyOf<RunEventsPage>(await events(deps, undefined, DRAFT)).events).toHaveLength(2);
    expect(fake.searched).toEqual([[DRAFT, NOW - LOG_KEPT_MS]]);
  });

  it("finds a draft that ECS does not list yet and that has printed nothing, by its record in the bucket", async () => {
    const { deps } = setup({ web: WEB_ON });
    const fake = fakeRuns(deps, {
      tasks: { [DRAFT_TASK]: described({ taskId: DRAFT_TASK, runId: DRAFT, lastStatus: "PROVISIONING" }) },
    });
    const record = {
      v: 1,
      id: DRAFT,
      state: "drafting",
      taskArn: `arn:aws:ecs:us-east-1:111111111111:task/acme-production/${DRAFT_TASK}`,
    };
    const reads = fakeObjects(deps, undefined, { [`drafts/${DRAFT}.json`]: record });
    const page = bodyOf<RunEventsPage>(await events(deps, undefined, DRAFT));
    expect(page).toMatchObject({ runId: DRAFT, events: [], done: false, missing: "starting" });
    expect(readCursor(page.next!)).toEqual({ task: DRAFT_TASK });
    // The log group is searched first; the bucket only when the search finds nothing.
    expect(fake.searched).toEqual([[DRAFT, NOW - LOG_KEPT_MS]]);
    expect(reads).toEqual([`read drafts/${DRAFT}.json`]);

    // Its task stopped without printing anything: the draft is over, and has no record of steps.
    fake.tasks[DRAFT_TASK] = described({ taskId: DRAFT_TASK, runId: DRAFT, lastStatus: "STOPPED", stoppedAt: ago(5) });
    expect(bodyOf<RunEventsPage>(await events(deps, page.next!, DRAFT))).toEqual({
      runId: DRAFT,
      events: [],
      next: null,
      done: true,
      missing: "no_log",
    });

    // A record of another draft, or one that names no task, finds nothing.
    fakeObjects(deps, undefined, { [`drafts/${DRAFT}.json`]: { ...record, id: "e".repeat(12) } });
    expect(bodyOf<RunEventsPage>(await events(deps, undefined, DRAFT)).missing).toBe("no_log");
    fakeObjects(deps, undefined, { [`drafts/${DRAFT}.json`]: { ...record, taskArn: "arn:aws:ecs:task/../../x" } });
    expect(bodyOf<RunEventsPage>(await events(deps, undefined, DRAFT)).missing).toBe("no_log");
  });

  it("does not call a just-launched draft over while ECS does not describe its task yet", async () => {
    const { deps } = setup({ web: WEB_ON });
    let clock = NOW;
    deps.now = () => clock;
    // ECS lists nothing, the log group has nothing, and ECS does not describe the task yet.
    const fake = fakeRuns(deps);
    const record = {
      v: 1,
      id: DRAFT,
      state: "drafting",
      startedAt: NOW - 20_000,
      taskArn: `arn:aws:ecs:us-east-1:111111111111:task/acme-production/${DRAFT_TASK}`,
    };
    fakeObjects(deps, undefined, { [`drafts/${DRAFT}.json`]: record });

    const first = bodyOf<RunEventsPage>(await events(deps, undefined, DRAFT));
    expect(first).toMatchObject({ runId: DRAFT, events: [], done: false, missing: "starting" });
    expect(readCursor(first.next!)).toEqual({ task: DRAFT_TASK, since: NOW - 20_000 });
    expect(fake.describedTasks).toEqual([DRAFT_TASK]);

    // A minute later ECS still does not describe it: the draft is 80 seconds old, not over.
    clock = NOW + 60_000;
    const second = bodyOf<RunEventsPage>(await events(deps, first.next!, DRAFT));
    expect(second).toMatchObject({ done: false, missing: "starting" });

    // Two minutes after it began, a task ECS does not know is over.
    clock = NOW + 100_000;
    expect(bodyOf<RunEventsPage>(await events(deps, second.next!, DRAFT))).toEqual({
      runId: DRAFT,
      events: [],
      next: null,
      done: true,
      missing: "no_log",
    });

    // So is the task of a draft that began long ago, at once.
    clock = NOW;
    fakeObjects(deps, undefined, { [`drafts/${DRAFT}.json`]: { ...record, startedAt: NOW - 10 * 60_000 } });
    expect(bodyOf<RunEventsPage>(await events(deps, undefined, DRAFT))).toMatchObject({ done: true, missing: "no_log" });
  });

  it("refuses a cursor it did not give, and an id that is no run's", async () => {
    const { deps } = setup({ web: WEB_ON });
    const fake = fakeRuns(deps);
    expect((await events(deps, "not%20a%20cursor")).statusCode).toBe(400);
    const elsewhere = Buffer.from(JSON.stringify({ task: "../../other-group" })).toString("base64url");
    expect((await events(deps, elsewhere)).statusCode).toBe(400);
    expect((await events(deps, undefined, "not-a-run")).statusCode).toBe(404);
    expect(fake.reads).toEqual([]);
  });

  it("answers 502 naming AWS when CloudWatch cannot be read, and notes why", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.recentTasks = [listed()];
    fakeRuns(deps, { readError: awsError("AccessDeniedException") });
    const response = await events(deps);
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "AWS" });
    expect(noted(deps)).toContainEqual(expect.stringMatching(/^GET \/api\/runs\/0123456789ab\/events \| CloudWatch Logs could not be read/));
  });
});

/** ECS's part of a test that must not reach it. */
function unusedTasks(): RunsPort["tasks"] {
  const refuse = async (): Promise<never> => {
    throw new Error("ECS was asked");
  };
  return { describe: refuse, stopRun: refuse };
}

describe("a ticket's runs", () => {
  const runsOf = async (deps: Deps, key = "ENG-42") => http(asApp("GET", `/api/tickets/${key}/runs`), deps);

  it("gives the run under way with its progress, and the earlier runs as their notes end them", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.allNotes[ISSUE_ID] = [
      startedNote("aaaa11112222", "a".repeat(32), 300),
      endedNote("aaaa11112222", { status: "pr_opened", prUrl: PULL, summary: "Replaced the placeholders." }, 280),
      note(busyComment("dddd77778888", 2, 2), 200),
      startedNote("bbbb33334444", "c".repeat(32), 180),
      endedNote("bbbb33334444", { status: "failed", summary: "The tests did not pass." }, 170),
      startedNote("cccc55556666", "e".repeat(32), 120),
      note(stopNote("cccc55556666", "octo-cat"), 110),
      endedNote("cccc55556666", { status: "blocked", summary: "Stopped before pushing anything." }, 109),
      startedNote(RUN, TASK, 5),
    ];
    world.recentTasks = [listed()];
    fakeRuns(deps, {
      streams: {
        [TASK]: [
          line({ phase: 0, title: "Cloned site", doing: "Getting the code" }),
          line({ kind: "edit", title: "Edited public/manifest.json", file: "public/manifest.json", add: 2, del: 2 }),
          line({ title: "Ran pnpm test", code: "$ pnpm test\n  ok", doing: "Running the tests" }),
        ],
      },
    });

    const response = await runsOf(deps);
    expect(response.statusCode).toBe(200);
    const runs = bodyOf<TicketRuns>(response);
    expect(runs.ticket).toEqual({ key: "ENG-42", title: "Replace manifest placeholders", url: ISSUE.url });
    expect(runs.generatedAt).toBe(new Date(NOW).toISOString());
    expect(runs.current).toMatchObject({
      runId: RUN,
      kind: "run",
      ticketKey: "ENG-42",
      repo: "web",
      branch: BRANCH,
      state: "running",
      phase: 3,
      doing: "Running the tests",
      command: "pnpm test",
      filesChanged: 1,
      startedAt: ago(5),
      endedAt: null,
      stoppedBy: null,
    });
    // Newest first. A request that started nothing is not a run.
    expect(runs.earlier.map((run) => [run.runId, run.state, run.pullUrl, run.stoppedBy])).toEqual([
      ["cccc55556666", "cancelled", null, "octo-cat"],
      ["bbbb33334444", "failed", null, null],
      ["aaaa11112222", "done", PULL, null],
    ]);
    expect(runs.earlier[2]).toMatchObject({ startedAt: ago(300), endedAt: ago(280), repo: "web" });
  });

  it("says the model and effort each run was started with, as its start note names them", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    const named = startedComment({
      repo: REPO,
      branch: BRANCH,
      runId: "aaaa11112222",
      taskId: "a".repeat(32),
      claude: { model: "claude-sonnet-5-5", effort: "high" },
    });
    world.allNotes[ISSUE_ID] = [
      note(named, 300),
      endedNote("aaaa11112222", { status: "failed", summary: "The tests did not pass." }, 290),
      // A run from before notes said it.
      startedNote("bbbb33334444", "c".repeat(32), 200),
      endedNote("bbbb33334444", { status: "failed", summary: "The tests did not pass." }, 190),
      // A model Autopilot does not know, such as one added in Settings, Models and since removed, is named by its id.
      note(named.replace("aaaa11112222", "cccc55556666").replace("claude-sonnet-5-5", "claude-opus-4-1"), 100),
      endedNote("cccc55556666", { status: "failed", summary: "The tests did not pass." }, 90),
    ];
    fakeRuns(deps);
    const runs = bodyOf<TicketRuns>(await runsOf(deps));
    expect(runs.earlier.map((run) => [run.runId, run.claude])).toEqual([
      ["cccc55556666", { model: "claude-opus-4-1", effort: "high" }],
      ["bbbb33334444", null],
      ["aaaa11112222", { model: "claude-sonnet-5-5", effort: "high" }],
    ]);
  });

  it("keeps a run done when it was stopped after its pull request was open", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.allNotes[ISSUE_ID] = [
      startedNote(RUN, TASK, 30),
      note(stopNote(RUN, "octo-cat"), 21),
      endedNote(RUN, { status: "pr_opened", prUrl: PULL, summary: "Opened it.", stopped: true }, 20),
    ];
    fakeRuns(deps);
    const runs = bodyOf<TicketRuns>(await runsOf(deps));
    expect(runs.current).toBeNull();
    expect(runs.earlier[0]).toMatchObject({ state: "done", pullUrl: PULL, stoppedBy: "octo-cat" });
  });

  it("calls a run its worker says was stopped cancelled, even when the stop note did not reach the ticket", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.allNotes[ISSUE_ID] = [
      startedNote(RUN, TASK, 30),
      endedNote(RUN, { status: "failed", summary: "Stopped from outside.", stopped: true }, 20),
    ];
    fakeRuns(deps);
    const runs = bodyOf<TicketRuns>(await runsOf(deps));
    expect(runs.earlier[0]).toMatchObject({ runId: RUN, state: "cancelled" });
  });

  it("calls a run that never ended failed once it is older than any run can be, or cancelled if it was stopped", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.allNotes[ISSUE_ID] = [
      startedNote("aaaa11112222", "a".repeat(32), 300),
      startedNote("cccc55556666", "c".repeat(32), 200),
      note(stopNote("cccc55556666", "octo-cat"), 199),
    ];
    fakeRuns(deps);
    const runs = bodyOf<TicketRuns>(await runsOf(deps));
    expect(runs.current).toBeNull();
    expect(runs.earlier.map((run) => [run.runId, run.state])).toEqual([
      ["cccc55556666", "cancelled"],
      ["aaaa11112222", "failed"],
    ]);
  });

  it("shows a run whose task started before its note reached the ticket", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.recentTasks = [
      listed({ runId: "eeee99990000", taskId: "e".repeat(32), lastStatus: "PENDING", createdAt: ago(1) }),
      // Another ticket's task, and one that is over, are not this ticket's run.
      listed({ runId: "ffff00001111", taskId: "f".repeat(32), startedBy: "autopilot/eng-7" }),
      listed({ runId: "aaaa00001111", taskId: "a".repeat(32), lastStatus: "STOPPED" }),
    ];
    fakeRuns(deps);
    const runs = bodyOf<TicketRuns>(await runsOf(deps));
    expect(runs.current).toMatchObject({ runId: "eeee99990000", state: "starting", startedAt: ago(1), phase: 0, repo: null });
    expect(runs.earlier).toEqual([]);
  });

  it("takes a run's ending from its events before the ticket has it", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.allNotes[ISSUE_ID] = [startedNote(RUN, TASK, 10)];
    world.recentTasks = [listed()];
    fakeRuns(deps, {
      streams: { [TASK]: [line({ title: "Pushed" }), line({ kind: "end", title: "Done", status: "done", pr: PULL, ts: ago(0) })] },
    });
    const runs = bodyOf<TicketRuns>(await runsOf(deps));
    expect(runs.current).toBeNull();
    expect(runs.earlier[0]).toMatchObject({ runId: RUN, state: "done", pullUrl: PULL, endedAt: ago(0) });
  });

  it("says a run's state is unknown when ECS cannot tell how its task stands, and over when ECS has no task of it", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.allNotes[ISSUE_ID] = [startedNote(RUN, TASK, 10)];
    deps.launcher.recentTasks = async () => {
      throw new Error("ECS is not answering");
    };
    fakeRuns(deps, { readError: awsError("ThrottlingException") });
    // ECS could not be asked: the run is still the one under way, as nothing says it ended.
    let runs = bodyOf<TicketRuns>(await runsOf(deps));
    expect(runs.current).toMatchObject({ runId: RUN, state: "unknown", phase: 0, doing: "", command: null, endedAt: null });

    // ECS lists the task but will not describe it.
    deps.launcher.recentTasks = async () => [{ taskId: TASK, lastStatus: "UNREADABLE" }];
    runs = bodyOf<TicketRuns>(await runsOf(deps));
    expect(runs.current?.state).toBe("unknown");

    // ECS answers without the task: every running task is listed, so its worker went without
    // a word, and the run is over. Runs have no time limit: its age says nothing either way.
    deps.launcher.recentTasks = async () => [];
    runs = bodyOf<TicketRuns>(await runsOf(deps));
    expect(runs.current).toBeNull();
    expect(runs.earlier[0]?.state).toBe("failed");

    // Unless it was started a moment ago: ECS may not list a task that new.
    world.allNotes[ISSUE_ID] = [startedNote(RUN, TASK, 1)];
    runs = bodyOf<TicketRuns>(await runsOf(deps));
    expect(runs.current?.state).toBe("starting");

    // A run that started a day ago and whose task ECS has running is under way.
    world.allNotes[ISSUE_ID] = [startedNote(RUN, TASK, 24 * 60)];
    deps.launcher.recentTasks = async () => [{ taskId: TASK, runId: RUN, lastStatus: "RUNNING" }];
    expect(bodyOf<TicketRuns>(await runsOf(deps)).current?.state).toBe("running");
  });

  it("ends a run whose task ECS has stopped when the ticket has no word of how, at the time ECS gives", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.allNotes[ISSUE_ID] = [startedNote(RUN, TASK, 10)];
    world.recentTasks = [listed({ lastStatus: "STOPPED", stoppedAt: ago(2) })];
    fakeRuns(deps);
    let runs = bodyOf<TicketRuns>(await runsOf(deps));
    expect(runs.current).toBeNull();
    expect(runs.earlier[0]).toMatchObject({ runId: RUN, state: "failed", endedAt: ago(2) });

    // Stopped from the web app: cancelled.
    world.allNotes[ISSUE_ID] = [startedNote(RUN, TASK, 10), note(stopNote(RUN, "octo-cat"), 3)];
    runs = bodyOf<TicketRuns>(await runsOf(deps));
    expect(runs.earlier[0]).toMatchObject({ state: "cancelled", stoppedBy: "octo-cat", endedAt: ago(2) });

    // On its way out, before ECS gives the time.
    world.recentTasks = [listed({ lastStatus: "DEPROVISIONING" })];
    runs = bodyOf<TicketRuns>(await runsOf(deps));
    expect(runs.earlier[0]).toMatchObject({ state: "cancelled", endedAt: null });

    // A task that is STOPPING still runs its worker, which gets to report.
    world.allNotes[ISSUE_ID] = [startedNote(RUN, TASK, 10)];
    world.recentTasks = [listed({ lastStatus: "STOPPING" })];
    runs = bodyOf<TicketRuns>(await runsOf(deps));
    expect(runs.current).toMatchObject({ runId: RUN, state: "running" });
  });

  it("answers 404 for a ticket Linear does not have, or a key no ticket has", async () => {
    const { deps } = setup({ web: WEB_ON, issue: null });
    fakeRuns(deps);
    expect((await runsOf(deps)).statusCode).toBe(404);
    expect((await runsOf(deps, "not_a_ticket")).statusCode).toBe(404);
  });

  it("answers 502 naming Linear when Linear cannot be read", async () => {
    const { deps } = setup({ web: WEB_ON });
    fakeRuns(deps);
    const linear = await deps.linear();
    deps.linear = async () => ({
      ...linear,
      notes: async () => {
        throw new Error("Linear: 503");
      },
    });
    const response = await runsOf(deps);
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "Linear" });
  });
});

describe("the runs going on now", () => {
  const active = (deps: Deps) => http(asApp("GET", "/api/runs/active"), deps);

  it("lists every worker task that is not over, newest first, with its ticket and its progress", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.recentTasks = [
      listed(),
      listed({ runId: "ffff00001111", taskId: "d".repeat(32), startedBy: "autopilot/task-draft", lastStatus: "PROVISIONING", createdAt: ago(1) }),
      listed({ runId: "eeee99990000", taskId: "e".repeat(32), startedBy: "autopilot/eng-7", lastStatus: "STOPPED", createdAt: ago(2) }),
      listed({ runId: undefined, taskId: "f".repeat(32), startedBy: "autopilot/eng-8", createdAt: ago(3) }),
    ];
    fakeRuns(deps, {
      streams: { [TASK]: [line({ title: "Ran pnpm lint", code: "$ pnpm lint", doing: "Checking the code" })] },
    });
    const response = await active(deps);
    expect(response.statusCode).toBe(200);
    const body = bodyOf<ActiveRuns>(response);
    expect(body.generatedAt).toBe(new Date(NOW).toISOString());
    expect(body.runs).toEqual([
      expect.objectContaining({ runId: "ffff00001111", kind: "draft", ticketKey: null, ticketTitle: null, state: "starting", phase: 0 }),
      expect.objectContaining({
        runId: RUN,
        kind: "run",
        ticketKey: "ENG-42",
        ticketTitle: "Replace manifest placeholders",
        ticketUrl: ISSUE.url,
        repo: "web",
        state: "running",
        phase: 3,
        doing: "Checking the code",
        command: "pnpm lint",
        startedAt: ago(5),
      }),
    ]);
  });

  it("leaves a ticket's title unknown when Linear cannot give it", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.recentTasks = [listed()];
    fakeRuns(deps);
    deps.linear = async () => {
      throw new Error("Linear: 503");
    };
    const body = bodyOf<ActiveRuns>(await active(deps));
    expect(body.runs).toEqual([expect.objectContaining({ runId: RUN, ticketKey: "ENG-42", ticketTitle: null, ticketUrl: null, repo: null })]);
  });

  it("answers 502 naming ECS when ECS cannot list the tasks", async () => {
    const { deps } = setup({ web: WEB_ON });
    fakeRuns(deps);
    deps.launcher.recentTasks = async () => {
      throw new Error("ECS is not answering");
    };
    const response = await active(deps);
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "ECS" });
  });
});

describe("Stop run", () => {
  const stop = (deps: Deps, runId = RUN) => http(asApp("POST", `/api/runs/${runId}/stop`), deps);

  it("stops the run's task, then says so on its ticket", async () => {
    const { deps, world, comments } = setup({ web: WEB_ON });
    world.recentTasks = [listed({ runId: OTHER_RUN, taskId: OTHER_TASK }), listed()];
    const fake = fakeRuns(deps);
    const response = await stop(deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf<StopRunResult>(response)).toEqual({ ok: true, ticketTold: true });
    expect(fake.stops).toEqual([[TASK, RUN, "Stopped from the Autopilot web app by octo-cat"]]);
    expect(comments).toEqual([stopNote(RUN, "octo-cat")]);
    expect(readStopNote(comments[0]!)).toEqual({ runId: RUN, by: "octo-cat" });
    expect(noted(deps)).toContain(`POST /api/runs/${RUN}/stop | octo-cat stopped run ${RUN} (task ${TASK})`);
  });

  it("lets the stopped run's worker still upload its transcript and report", async () => {
    const { deps, world, comments } = setup({ web: WEB_ON });
    world.recentTasks = [listed()];
    fakeRuns(deps);
    const signed = fakeObjects(deps);
    expect((await stop(deps)).statusCode).toBe(200);
    expect(comments).toHaveLength(1);

    const upload = await http(asWorker("/runs/upload"), deps);
    expect(upload.statusCode).toBe(200);
    expect(bodyOf(upload)).toEqual({
      url: `https://example-bucket.s3.amazonaws.com/transcripts/${RUN}.jsonl?signed-put`,
      contentType: "application/x-ndjson",
    });
    expect(signed).toEqual([`upload transcripts/${RUN}.jsonl application/x-ndjson 300`]);
  });

  it("stops a task that belongs to no ticket without writing anywhere", async () => {
    const { deps, world, comments } = setup({ web: WEB_ON });
    world.recentTasks = [listed({ startedBy: "autopilot/task-review" })];
    fakeRuns(deps);
    expect(bodyOf<StopRunResult>(await stop(deps))).toEqual({ ok: true });
    expect(comments).toEqual([]);
  });

  it("says plainly that ECS refused, so the first real refusal is easy to tell apart", async () => {
    const { deps, world, comments } = setup({ web: WEB_ON });
    world.recentTasks = [listed()];
    fakeRuns(deps, { stopAnswer: awsError("AccessDeniedException") });
    const response = await stop(deps);
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "ECS refused to stop the task" });
    expect(comments).toEqual([]);
    expect(noted(deps)).toContainEqual(expect.stringMatching(new RegExp(`ECS refused to stop task ${TASK}: AccessDeniedException`)));
  });

  it("never stops a task that is not Autopilot's, or another run's", async () => {
    const { deps, world, comments } = setup({ web: WEB_ON });
    world.recentTasks = [listed()];
    const fake = fakeRuns(deps, { stopAnswer: { kind: "refused", why: "not_autopilot" } });
    let response = await stop(deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "not an Autopilot task" });
    fake.stopAnswer = { kind: "refused", why: "other_run" };
    response = await stop(deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "the task belongs to another run" });
    expect(comments).toEqual([]);
  });

  it("does not stop again a run that is over or already stopping", async () => {
    const { deps, world, comments } = setup({ web: WEB_ON });
    const fake = fakeRuns(deps);
    // ECS does not list it: over.
    expect(bodyOf<StopRunResult>(await stop(deps))).toEqual({ ok: false, alreadyOver: true });
    expect(fake.stops).toEqual([]);

    world.recentTasks = [listed()];
    fake.stopAnswer = { kind: "over", task: described({ lastStatus: "STOPPED" }) };
    expect(bodyOf<StopRunResult>(await stop(deps))).toEqual({ ok: false, alreadyOver: true });
    fake.stopAnswer = { kind: "stopping", task: described({ desiredStatus: "STOPPED" }) };
    expect(bodyOf<StopRunResult>(await stop(deps))).toEqual({ ok: true });
    expect(comments).toEqual([]);
  });

  it("still stops when the ticket cannot be told, and says so", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.recentTasks = [listed()];
    fakeRuns(deps);
    const linear = await deps.linear();
    deps.linear = async () => ({
      ...linear,
      createComment: async () => {
        throw new Error("Linear: 503");
      },
    });
    expect(bodyOf<StopRunResult>(await stop(deps))).toEqual({ ok: true, ticketTold: false });
    expect(noted(deps)).toContainEqual(expect.stringContaining("the run was stopped, but ENG-42 could not be told"));
  });

  it("answers 502 naming ECS when ECS cannot list or stop the task, and 404 for no run", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    const fake = fakeRuns(deps, { stopAnswer: awsError("ServerException") });
    world.recentTasks = [listed()];
    let response = await stop(deps);
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "ECS" });

    deps.launcher.recentTasks = async () => {
      throw new Error("ECS is not answering");
    };
    response = await stop(deps);
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "ECS" });

    expect((await stop(deps, "not-a-run")).statusCode).toBe(404);
    expect(fake.stops).toHaveLength(1);
  });
});

describe("a run's transcript", () => {
  const transcript = (deps: Deps, runId = RUN) => http(asApp("GET", `/api/runs/${runId}/transcript`), deps);

  it("gives an address to download it from for five minutes", async () => {
    const { deps } = setup({ web: WEB_ON });
    const signed = fakeObjects(deps);
    const response = await transcript(deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf<TranscriptLink>(response)).toEqual({
      url: `https://example-bucket.s3.amazonaws.com/transcripts/${RUN}.jsonl?signed-get`,
      expiresAt: new Date(NOW + 300_000).toISOString(),
    });
    expect(signed).toEqual([`download transcripts/${RUN}.jsonl 300`]);
  });

  it("says why there is none: no bucket yet, S3 failing, or no such run", async () => {
    const { deps } = setup({ web: WEB_ON });
    const none = await transcript(deps);
    expect(none.statusCode).toBe(409);
    expect(bodyOf(none)).toEqual({ error: "Autopilot has no bucket for transcripts yet" });

    fakeObjects(deps, new Error("S3 is not answering"));
    const failing = await transcript(deps);
    expect(failing.statusCode).toBe(502);
    expect(bodyOf(failing)).toEqual({ error: "upstream", connector: "S3" });

    expect((await transcript(deps, "nope")).statusCode).toBe(404);
  });

  it("gives the worker an upload address only for its own run's transcript, and only while the run is on", async () => {
    const { deps, comments } = setup({ web: WEB_ON });
    const none = await http(asWorker("/runs/upload"), deps);
    expect(none.statusCode).toBe(409);

    const signed = fakeObjects(deps);
    const other = await http(asWorker("/runs/upload", "cccc55556666"), deps);
    expect(bodyOf<{ url: string }>(other).url).toContain("/transcripts/cccc55556666.jsonl");
    expect(signed).toEqual(["upload transcripts/cccc55556666.jsonl application/x-ndjson 300"]);

    comments.push(resultComment(claims(), { status: "no_changes", summary: "Nothing to change." }));
    const ended = await http(asWorker("/runs/upload"), deps);
    expect(ended.statusCode).toBe(409);
    expect(bodyOf(ended)).toEqual({ error: "this run has ended" });
    expect(signed).toHaveLength(1);
  });

  it("refuses the worker plainly when S3 cannot sign the address", async () => {
    const { deps } = setup({ web: WEB_ON });
    fakeObjects(deps, new Error("S3 is not answering"));
    const response = await http(asWorker("/runs/upload"), deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "the upload address could not be signed" });
  });
});

describe("a run's screenshots", () => {
  const ask = (deps: Deps, body: unknown, token?: string) => http(workerCall("POST", "/runs/screenshots", body, token), deps);
  const shots = (...sizes: number[]) => ({ shots: sizes.map((bytes, i) => ({ n: i + 1, bytes })) });

  it("gives the worker an address for each, signed for its own run, its number, its size and PNG", async () => {
    const { deps } = setup({ web: WEB_ON });
    const signed = fakeObjects(deps);
    const response = await ask(deps, shots(20_663, 22_410));
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({
      contentType: "image/png",
      uploads: [
        { n: 1, url: `https://example-bucket.s3.amazonaws.com/transcripts/screenshots/${RUN}/1.png?signed-put` },
        { n: 2, url: `https://example-bucket.s3.amazonaws.com/transcripts/screenshots/${RUN}/2.png?signed-put` },
      ],
    });
    expect(signed).toEqual([
      `upload transcripts/screenshots/${RUN}/1.png image/png 300 exactly 20663 bytes`,
      `upload transcripts/screenshots/${RUN}/2.png image/png 300 exactly 22410 bytes`,
    ]);
    expect(screenshotKey(RUN, 12)).toBe(`transcripts/screenshots/${RUN}/12.png`);
  });

  it("refuses a list that is not one: too many, out of order, too large, or not JSON", async () => {
    const { deps } = setup({ web: WEB_ON });
    const signed = fakeObjects(deps);
    for (const body of [
      {},
      { shots: [] },
      shots(...Array.from({ length: 13 }, () => 10)),
      { shots: [{ n: 2, bytes: 10 }, { n: 1, bytes: 10 }] },
      { shots: [{ n: 1, bytes: 10 }, { n: 1, bytes: 10 }] },
      { shots: [{ n: 13, bytes: 10 }] },
      { shots: [{ n: 1, bytes: 5_000_001 }] },
      { shots: [{ n: 1, bytes: 0 }] },
      { shots: [{ n: 1.5, bytes: 10 }] },
      { shots: ["1"] },
    ]) {
      expect((await ask(deps, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const notJson = await http(
      httpEvent("POST", "/runs/screenshots", "{", { authorization: `Bearer ${signRunToken(claims(), RUN_KEY)}` }),
      deps,
    );
    expect(notJson.statusCode).toBe(400);
    expect(signed).toEqual([]);
  });

  it("is only a coding run's, only while the run is on, and says why there is no address", async () => {
    const { deps, comments } = setup({ web: WEB_ON });
    const none = await ask(deps, shots(10));
    expect(none.statusCode).toBe(409);
    expect(bodyOf(none)).toEqual({ error: "Autopilot has no bucket for screenshots yet" });

    const signed = fakeObjects(deps);
    const plan = signRunToken({ v: 1, kind: "plan", runId: RUN, issueId: ISSUE_ID, issueKey: "ENG-42", exp: NOW / 1000 + 600 }, RUN_KEY);
    const task = signTaskToken({ v: 1, kind: "draft", runId: RUN, repos: [REPO], exp: NOW / 1000 + 600 }, RUN_KEY);
    for (const token of [plan, task]) {
      const refused = await ask(deps, shots(10), token);
      expect(refused.statusCode).toBe(403);
      expect(bodyOf(refused)).toEqual({ error: "only a coding run takes screenshots" });
    }
    expect((await http(httpEvent("POST", "/runs/screenshots", JSON.stringify(shots(10))), deps)).statusCode).toBe(401);
    expect(signed).toEqual([]);

    comments.push(resultComment(claims(), { status: "no_changes", summary: "Nothing to change." }));
    const ended = await ask(deps, shots(10));
    expect(ended.statusCode).toBe(409);
    expect(bodyOf(ended)).toEqual({ error: "this run has ended" });
    expect(signed).toEqual([]);
  });

  it("refuses the worker plainly when S3 cannot sign", async () => {
    const { deps } = setup({ web: WEB_ON });
    fakeObjects(deps, new Error("S3 is not answering"));
    const response = await ask(deps, shots(10));
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "the upload addresses could not be signed" });
  });

  const links = (deps: Deps, query: string, runId = RUN) => http(asApp("GET", `/api/runs/${runId}/screenshots${query}`), deps);

  it("shows them to a signed-in person through addresses that work for 15 minutes, answered as PNG", async () => {
    const { deps } = setup({ web: WEB_ON });
    const signed = fakeObjects(deps);
    const response = await links(deps, "?count=3");
    expect(response.statusCode).toBe(200);
    expect(bodyOf<ScreenshotLinks>(response)).toEqual({
      urls: [1, 2, 3].map((n) => `https://example-bucket.s3.amazonaws.com/transcripts/screenshots/${RUN}/${n}.png?signed-get`),
      expiresAt: new Date(NOW + 15 * 60_000).toISOString(),
    });
    expect(SCREENSHOT_LINK_SECONDS).toBe(900);
    expect(signed).toEqual([1, 2, 3].map((n) => `download transcripts/screenshots/${RUN}/${n}.png 900 as image/png`));

    // Nobody else: the web app's session is needed.
    const anyone = await http(httpEvent("GET", `/api/runs/${RUN}/screenshots?count=3`, "", { origin: ORIGIN }), deps);
    expect(anyone.statusCode).toBe(401);
    expect(signed).toHaveLength(3);
  });

  it("says why there are none: a count that is not one, no such run, no bucket, S3 failing", async () => {
    const { deps } = setup({ web: WEB_ON });
    for (const query of ["", "?count=0", "?count=13", "?count=two", "?count=1.5"]) {
      expect((await links(deps, query)).statusCode, query).toBe(400);
    }
    expect((await links(deps, "?count=1", "nope")).statusCode).toBe(404);
    const none = await links(deps, "?count=1");
    expect(none.statusCode).toBe(409);
    expect(bodyOf(none)).toEqual({ error: "Autopilot has no bucket for screenshots yet" });
    fakeObjects(deps, new Error("S3 is not answering"));
    const failing = await links(deps, "?count=1");
    expect(failing.statusCode).toBe(502);
    expect(bodyOf(failing)).toEqual({ error: "upstream", connector: "S3" });
  });

  it("are linked from the pull request through the ticket's page in the web app", async () => {
    const on = setup({ web: WEB_ON });
    const input = bodyOf<RunInput>(await http(workerCall("POST", "/runs/input"), on.deps));
    expect(input.runPage).toBe(`${ORIGIN}/run/ENG-42`);
    const off = setup();
    expect(bodyOf<RunInput>(await http(workerCall("POST", "/runs/input"), off.deps)).runPage).toBeUndefined();
  });
});

// --- a coding run's session ---------------------------------------------------------------

/** Every key a session's records may have: in the run's own folder under transcripts/sessions/. */
/** With `ledger`, the ticket's history and the long answers kept beside it too. */
const LEDGER_KEY = /^config\/tickets\/[A-Z0-9-]+\/(?:history\.json|answers\/a[0-9a-f]{12}\.json)$/;
const SESSION_KEY = /^transcripts\/sessions\/[0-9a-f]{12}\/(?:pending\.json|messages\.json|answers\/a[0-9a-f]{12}\.json|messages\/m[0-9a-f]{16}\.json)$/;

/**
 * The bucket's session records, with S3's conditional writes: an ETag for each version, a
 * write `ifNoneMatch` only where nothing is, `ifMatch` only over that version. `meddle` runs
 * before each conditional write, as another writer at the same moment would. A key that is not
 * a session record's fails the test.
 */
function fakeBucket(deps: Deps, ledger = false) {
  const kept = new Map<string, { body: string; etag: string }>();
  let version = 0;
  const sessionKey = (key: string) => {
    if (!SESSION_KEY.test(key) && !(ledger && LEDGER_KEY.test(key))) throw new Error(`Not a session record's key: ${key}`);
    return checkedKey(key);
  };
  const bucket = {
    kept,
    reads: 0,
    fail: undefined as Error | undefined,
    meddle: undefined as ((key: string) => void | Promise<void>) | undefined,
    get: (key: string) => (kept.has(key) ? JSON.parse(kept.get(key)!.body) : undefined),
    set: (key: string, value: unknown) => void kept.set(sessionKey(key), { body: JSON.stringify(value), etag: `"v${++version}"` }),
  };
  const objects: SessionObjects = {
    getJson: async (key) => {
      bucket.reads += 1;
      if (bucket.fail) throw bucket.fail;
      return bucket.get(sessionKey(key)) ?? null;
    },
    getJsonTagged: async (key) => {
      if (bucket.fail) throw bucket.fail;
      const got = kept.get(sessionKey(key));
      return got ? { value: JSON.parse(got.body), etag: got.etag } : null;
    },
    putJsonIf: async (key, value, condition) => {
      if (bucket.fail) throw bucket.fail;
      await bucket.meddle?.(sessionKey(key));
      const got = kept.get(key);
      const holds = "ifNoneMatch" in condition ? got === undefined : got?.etag === condition.ifMatch;
      if (!holds) return null;
      bucket.set(key, value);
      return kept.get(key)!.etag;
    },
  };
  deps.ui.runs = { ...deps.ui.runs, sessions: objects };
  return Object.assign(bucket, { objects });
}

const ASK_ID = "a0123456789ab";
const QUESTIONS = [
  {
    question: "Which name should the manifest use?",
    header: "Name",
    options: [{ label: "Acme", description: "The product's name" }, { label: "Acme Co" }],
  },
];
const askBody = (change: Record<string, unknown> = {}) => ({
  askId: ASK_ID,
  kind: "questions",
  questions: QUESTIONS,
  waitUntil: new Date(NOW + 120 * 60_000).toISOString(),
  ...change,
});

const workerCall = (method: string, path: string, body?: unknown, token = signRunToken(claims(), RUN_KEY)) =>
  httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
    authorization: `Bearer ${token}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  });

/** A session with its run going and the bucket set up, as the worker leaves it after asking. */
async function asking(change: Record<string, unknown> = {}, ledger = false) {
  const made = setup({ web: WEB_ON });
  made.world.recentTasks = [listed()];
  fakeRuns(made.deps);
  const bucket = fakeBucket(made.deps, ledger);
  const response = await http(workerCall("POST", "/runs/ask", askBody(change)), made.deps);
  expect(response.statusCode).toBe(200);
  return { ...made, bucket };
}

const answerCall = (deps: Deps, body: unknown, runId = RUN) =>
  http(asApp("POST", `/api/runs/${runId}/answer`, JSON.stringify(body)), deps);
const messageCall = (deps: Deps, text: unknown, runId = RUN) =>
  http(asApp("POST", `/api/runs/${runId}/messages`, JSON.stringify({ text })), deps);
const pick = (label: string) => ({ askId: ASK_ID, answer: { kind: "questions", answers: [{ picked: [label] }] } });

describe("a session's records in the bucket", () => {
  it("are kept under transcripts/sessions/, in the run's own folder, where no transcript is ever kept", async () => {
    expect(pendingKey(RUN)).toBe(`transcripts/sessions/${RUN}/pending.json`);
    expect(answerKey(RUN, ASK_ID)).toBe(`transcripts/sessions/${RUN}/answers/${ASK_ID}.json`);
    expect(messagesKey(RUN)).toBe(`transcripts/sessions/${RUN}/messages.json`);
    // A transcript sits right in transcripts/, named by a run id: 12 hex digits, never "sessions".
    expect(transcriptKey(RUN)).toBe(`transcripts/${RUN}.jsonl`);
    expect(RUN_ID.test("sessions")).toBe(false);
    for (const key of [pendingKey(RUN), answerKey(RUN, ASK_ID), messagesKey(RUN)]) {
      expect(key.startsWith("transcripts/sessions/")).toBe(true);
      expect(key).not.toBe(transcriptKey(RUN));
    }
    // A key is made only for a run id and an ask id: nothing else can name where it goes.
    for (const runId of ["sessions", "../config", `${RUN}/..`, "", RUN.toUpperCase()]) {
      expect(() => pendingKey(runId)).toThrow("Not a run id");
      expect(() => messagesKey(runId)).toThrow("Not a run id");
      expect(() => answerKey(runId, ASK_ID)).toThrow("Not a run id");
    }
    expect(() => answerKey(RUN, "../pending")).toThrow("Not an ask id");

    // The bucket's own check takes them, in the folders the control function's role allows.
    const store = new ObjectStore("autopilot-bucket", {
      send: async () => {
        throw Object.assign(new Error("The specified key does not exist."), { name: "NoSuchKey" });
      },
    } as unknown as ConstructorParameters<typeof ObjectStore>[1]);
    for (const key of [pendingKey(RUN), answerKey(RUN, ASK_ID), messagesKey(RUN)]) {
      expect(await store.getJson(key)).toBeNull();
    }
  });
});

describe("a session's ask, from the worker", () => {
  it("is kept as the run's pending ask, with its ticket and repository", async () => {
    const { bucket } = await asking();
    expect(bucket.get(pendingKey(RUN))).toEqual({
      askId: ASK_ID,
      kind: "questions",
      questions: QUESTIONS,
      v: 1,
      runId: RUN,
      askedAt: new Date(NOW).toISOString(),
      waitUntil: new Date(NOW + 120 * 60_000).toISOString(),
      ticket: "ENG-42",
      repo: REPO,
    } satisfies PendingAsk);
  });

  it("is pushed to every browser that takes alerts, to be answered on the run's page", async () => {
    const { deps, world } = setup({ web: WEB_ON });
    world.recentTasks = [listed()];
    fakeRuns(deps);
    fakeBucket(deps);
    const push = pushing(deps);
    expect((await http(workerCall("POST", "/runs/ask", askBody()), deps)).statusCode).toBe(200);
    expect(push.sent).toHaveLength(1);
    // Its id is the session card's, as the page's own alerts have it: one ask, one alert.
    expect(push.read(0)).toEqual({
      v: 1,
      id: `session:${RUN}:${ASK_ID}`,
      title: "Claude asks on ENG-42",
      body: "Which name should the manifest use?",
      // The ticket's page, as every alert: it takes the session's answer too.
      path: "/features/ENG-42",
    });
    // The same ask sent again, its answer lost: taken as done, and alerted once.
    expect((await http(workerCall("POST", "/runs/ask", askBody()), deps)).statusCode).toBe(200);
    expect(push.sent).toHaveLength(1);
    // An ask turned down is not pushed.
    expect((await http(workerCall("POST", "/runs/ask", askBody({ askId: "a0123456789ac" })), deps)).statusCode).toBe(409);
    expect(push.sent).toHaveLength(1);
  });

  it("is refused when it is not an ask, or says it waits longer than a session can", async () => {
    const { deps } = setup({ web: WEB_ON });
    fakeRuns(deps);
    fakeBucket(deps);
    for (const body of [
      askBody({ askId: "nope" }),
      askBody({ questions: [{ question: "Which?", options: [{ label: "One" }] }] }),
      askBody({ waitUntil: new Date(NOW - 1_000).toISOString() }),
      askBody({ waitUntil: new Date(NOW + 200 * 60_000).toISOString() }),
      askBody({ kind: "plan", plan: { summary: "s", steps: ["a"], review: { verdict: "maybe" } } }),
    ]) {
      expect((await http(workerCall("POST", "/runs/ask", body), deps)).statusCode).toBe(400);
    }
    const bad = await http(httpEvent("POST", "/runs/ask", "{not json", { authorization: `Bearer ${signRunToken(claims(), RUN_KEY)}` }), deps);
    expect(bad.statusCode).toBe(400);
  });

  it("is refused once the ticket says the run ended, and without a bucket", async () => {
    const ended = setup({ web: WEB_ON });
    fakeRuns(ended.deps);
    fakeBucket(ended.deps);
    ended.comments.push(resultComment(claims(), { status: "failed", summary: "It broke." }));
    expect((await http(workerCall("POST", "/runs/ask", askBody()), ended.deps)).statusCode).toBe(409);

    const bare = setup({ web: WEB_ON });
    fakeRuns(bare.deps);
    const response = await http(workerCall("POST", "/runs/ask", askBody()), bare.deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "Autopilot has no bucket for sessions yet" });
  });

  it("is only a coding run's: a planning run's token and a task's token open no session", async () => {
    const { deps } = setup({ web: WEB_ON });
    fakeRuns(deps);
    const bucket = fakeBucket(deps);
    const plan = signRunToken({ v: 1, kind: "plan", runId: RUN, issueId: ISSUE_ID, issueKey: "ENG-42", exp: NOW / 1000 + 600 }, RUN_KEY);
    const task = signTaskToken({ v: 1, kind: "draft", runId: RUN, repos: [REPO], exp: NOW / 1000 + 600 }, RUN_KEY);
    for (const token of [plan, task]) {
      for (const [method, path, body] of [
        ["POST", "/runs/ask", askBody()],
        ["POST", "/runs/ask/close", { askId: ASK_ID }],
        ["GET", `/runs/answer?ask=${ASK_ID}`, undefined],
        ["GET", "/runs/messages?after=0", undefined],
      ] as const) {
        const response = await http(workerCall(method, path, body, token), deps);
        expect(response.statusCode, `${path}`).toBe(403);
      }
    }
    expect(bucket.kept.size).toBe(0);
    // And no token at all opens nothing.
    expect((await http(httpEvent("GET", `/runs/answer?ask=${ASK_ID}`), deps)).statusCode).toBe(401);
  });

  it("is withdrawn by the worker only while it is the one pending, and saying so again is safe", async () => {
    const { deps, bucket } = await asking();
    const other = await http(workerCall("POST", "/runs/ask/close", { askId: "a0000000000ff" }), deps);
    expect(bodyOf(other)).toEqual({ ok: true, closed: false });
    expect(bucket.get(pendingKey(RUN))).toMatchObject({ askId: ASK_ID });
    const closed = await http(workerCall("POST", "/runs/ask/close", { askId: ASK_ID }), deps);
    expect(bodyOf(closed)).toEqual({ ok: true, closed: true });
    expect(bucket.get(pendingKey(RUN))).toEqual({ v: 1, withdrawn: ASK_ID, at: new Date(NOW).toISOString() });
    // A close sent again (its answer was lost) hears the same: the ask is withdrawn.
    expect(bodyOf(await http(workerCall("POST", "/runs/ask/close", { askId: ASK_ID }), deps))).toEqual({ ok: true, closed: true });
    expect((await http(workerCall("POST", "/runs/ask/close", { askId: "../x" }), deps)).statusCode).toBe(400);
  });

  it("is kept only where no other ask of the run is still open, and the same ask sent again is taken as done", async () => {
    const { deps, bucket } = await asking();
    const kept = bucket.get(pendingKey(RUN));
    // The worker's call sent again, its answer lost: nothing changes.
    expect(bodyOf(await http(workerCall("POST", "/runs/ask", askBody()), deps))).toEqual({ ok: true });
    expect(bucket.get(pendingKey(RUN))).toEqual(kept);
    // Another ask while this one is open: the worker withdraws one before it asks the next.
    const other = await http(workerCall("POST", "/runs/ask", askBody({ askId: "a00000000000b" })), deps);
    expect(other.statusCode).toBe(409);
    expect(bodyOf(other)).toEqual({ error: "another ask of this run is still open" });
    expect(bucket.get(pendingKey(RUN))).toEqual(kept);

    // Answered: the same ask sent again does not open it again.
    expect((await answerCall(deps, pick("Acme"))).statusCode).toBe(200);
    expect(bodyOf(await http(workerCall("POST", "/runs/ask", askBody()), deps))).toEqual({ ok: true });
    expect(bucket.get(pendingKey(RUN))).toMatchObject({ answered: ASK_ID });
    // The next ask takes its place, and the answer is still there to read, from its own record.
    expect(bodyOf(await http(workerCall("POST", "/runs/ask", askBody({ askId: "a00000000000b" })), deps))).toEqual({ ok: true });
    expect(bucket.get(pendingKey(RUN))).toMatchObject({ askId: "a00000000000b" });
    const read = await http(workerCall("GET", `/runs/answer?ask=${ASK_ID}`), deps);
    expect(bodyOf(read)).toMatchObject({ answer: { askId: ASK_ID, by: "octo-cat" } });

    // Withdrawn: the next ask takes its place too.
    expect(bodyOf(await http(workerCall("POST", "/runs/ask/close", { askId: "a00000000000b" }), deps))).toEqual({ ok: true, closed: true });
    expect(bodyOf(await http(workerCall("POST", "/runs/ask", askBody({ askId: "a00000000000c" })), deps))).toEqual({ ok: true });
    expect(bucket.get(pendingKey(RUN))).toMatchObject({ askId: "a00000000000c" });
  });
});

describe("a session's answer", () => {
  it("is taken from a signed-in person, kept with who gave it, and read by the worker", async () => {
    const { deps, bucket } = await asking();
    const look = () => http(workerCall("GET", `/runs/answer?ask=${ASK_ID}`), deps);
    expect(bodyOf(await look())).toEqual({ answer: null });

    const response = await answerCall(deps, { askId: ASK_ID, answer: { kind: "questions", answers: [{ picked: ["Acme"], own: "Short." }] } });
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({ ok: true });
    const record: AnswerRecord = {
      v: 1,
      askId: ASK_ID,
      answer: { kind: "questions", answers: [{ picked: ["Acme"], own: "Short." }] },
      by: "octo-cat",
      at: new Date(NOW).toISOString(),
    };
    // Taken where the ask was: the page and Home stop asking for it, and nobody else can answer.
    expect(bucket.get(pendingKey(RUN))).toEqual({ v: 1, answered: ASK_ID, record, nonce: expect.stringMatching(/^[0-9a-f]{16}$/) });
    // And kept in its own record, for when a later ask takes the ask's place.
    expect(bucket.get(answerKey(RUN, ASK_ID))).toEqual(record);
    expect(bodyOf(await look())).toEqual({ answer: record });
    expect(noted(deps)).toContain(`POST /api/runs/${RUN}/answer | octo-cat answered ${ASK_ID}`);
  });

  it("takes the first answer only", async () => {
    const { deps, bucket } = await asking();
    expect((await answerCall(deps, pick("Acme"))).statusCode).toBe(200);
    const late = await answerCall(deps, pick("Acme Co"));
    expect(late.statusCode).toBe(409);
    expect(bodyOf(late)).toEqual({ error: "Someone answered this already." });
    // Two at the same moment: another's answer is taken between this one's read and its write.
    const again = await asking();
    let once = true;
    again.bucket.meddle = async (key) => {
      if (key !== pendingKey(RUN) || !once) return;
      once = false;
      expect((await answerCall(again.deps, pick("Acme"))).statusCode).toBe(200);
    };
    const second = await answerCall(again.deps, pick("Acme Co"));
    expect(second.statusCode).toBe(409);
    expect(bodyOf(second)).toEqual({ error: "Someone answered this already." });
    for (const kept of [again.bucket.get(answerKey(RUN, ASK_ID)), again.bucket.get(pendingKey(RUN)).record]) {
      expect(kept).toMatchObject({ answer: { answers: [{ picked: ["Acme"] }] } });
    }
    expect(bucket.get(answerKey(RUN, ASK_ID))).toMatchObject({ answer: { answers: [{ picked: ["Acme"] }] } });
  });

  it("is refused when the worker's withdrawal lands first, and the worker never reads it", async () => {
    const { deps, bucket } = await asking();
    let once = true;
    bucket.meddle = async () => {
      if (!once) return;
      once = false;
      // The session stops waiting between the answer's read and its write: the time ran out.
      const close = await http(workerCall("POST", "/runs/ask/close", { askId: ASK_ID }), deps);
      expect(bodyOf(close)).toEqual({ ok: true, closed: true });
    };
    const response = await answerCall(deps, pick("Acme"));
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "The session stopped waiting for this answer." });
    expect(bodyOf(await http(workerCall("GET", `/runs/answer?ask=${ASK_ID}`), deps))).toEqual({ answer: null });
    expect(bucket.kept.has(answerKey(RUN, ASK_ID))).toBe(false);
    expect(bucket.get(pendingKey(RUN))).toMatchObject({ withdrawn: ASK_ID });
    // Answering after the withdrawal hears the same.
    expect(bodyOf(await answerCall(deps, pick("Acme")))).toEqual({ error: "The session stopped waiting for this answer." });
  });

  it("wins over the worker's withdrawal when it lands first, and the close says the answer, again when sent again", async () => {
    const { deps, bucket } = await asking();
    let once = true;
    bucket.meddle = async () => {
      if (!once) return;
      once = false;
      // The person's answer is taken between the close's read and its write.
      expect((await answerCall(deps, pick("Acme"))).statusCode).toBe(200);
    };
    const close = await http(workerCall("POST", "/runs/ask/close", { askId: ASK_ID }), deps);
    const taken = { askId: ASK_ID, by: "octo-cat", answer: { answers: [{ picked: ["Acme"] }] } };
    expect(bodyOf(close)).toMatchObject({ ok: true, closed: false, answer: taken });
    expect(bucket.get(pendingKey(RUN))).toMatchObject({ answered: ASK_ID });
    const read = await http(workerCall("GET", `/runs/answer?ask=${ASK_ID}`), deps);
    expect(bodyOf(read)).toMatchObject({ answer: taken });
    // A close sent after the answer was taken loses too, and says the same answer.
    const again = await http(workerCall("POST", "/runs/ask/close", { askId: ASK_ID }), deps);
    expect(bodyOf(again)).toEqual(bodyOf(close));
  });

  it("is taken though its own record cannot be written, and the worker reads it where it was taken", async () => {
    const { deps, bucket } = await asking();
    bucket.meddle = async (key) => {
      if (key === answerKey(RUN, ASK_ID)) throw new Error("S3 is down");
    };
    expect((await answerCall(deps, pick("Acme"))).statusCode).toBe(200);
    expect(bucket.kept.has(answerKey(RUN, ASK_ID))).toBe(false);
    const read = await http(workerCall("GET", `/runs/answer?ask=${ASK_ID}`), deps);
    expect(bodyOf(read)).toMatchObject({ answer: { askId: ASK_ID, by: "octo-cat" } });
  });

  it("is refused when it does not fit the ask, saying why", async () => {
    const { deps, bucket } = await asking();
    for (const answer of [
      { kind: "questions", answers: [{ picked: ["Neither"] }] },
      { kind: "questions", answers: [{ picked: ["Acme", "Acme Co"] }] },
      { kind: "questions", answers: [] },
      { kind: "plan", approved: true },
    ]) {
      const response = await answerCall(deps, { askId: ASK_ID, answer });
      expect(response.statusCode).toBe(400);
      expect(typeof bodyOf<{ error: string }>(response).error).toBe("string");
    }
    expect((await answerCall(deps, { answer: { kind: "plan", approved: true } })).statusCode).toBe(400);
    expect(bucket.kept.has(answerKey(RUN, ASK_ID))).toBe(false);
  });

  it("is refused for an ask that is not the one pending, or that the session stopped waiting for", async () => {
    const { deps } = await asking();
    expect((await answerCall(deps, { ...pick("Acme"), askId: "a0000000000ff" })).statusCode).toBe(409);
    const late = await asking({ waitUntil: new Date(NOW + 60_000).toISOString() });
    late.deps.now = () => NOW + 61_000;
    const response = await answerCall(late.deps, pick("Acme"));
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "The session stopped waiting for this answer." });
  });

  it("is refused once the run is over, as ECS has it, and for a task that is not a ticket's coding run", async () => {
    const { deps, world } = await asking();
    world.recentTasks = [listed({ lastStatus: "STOPPED" })];
    expect(bodyOf(await answerCall(deps, pick("Acme")))).toEqual({ error: "the run is over" });
    world.recentTasks = [];
    expect((await answerCall(deps, pick("Acme"))).statusCode).toBe(409);
    world.recentTasks = [listed({ startedBy: "autopilot/task-draft" })];
    expect((await answerCall(deps, pick("Acme"))).statusCode).toBe(409);
    deps.launcher.recentTasks = async () => {
      throw new Error("ECS is not answering");
    };
    const failed = await answerCall(deps, pick("Acme"));
    expect(failed.statusCode).toBe(502);
    expect(bodyOf(failed)).toEqual({ error: "upstream", connector: "ECS" });
  });

  it("needs a signed-in person, and a run id", async () => {
    const { deps } = await asking();
    const anonymous = await http(httpEvent("POST", `/api/runs/${RUN}/answer`, JSON.stringify(pick("Acme")), { origin: ORIGIN }), deps);
    expect(anonymous.statusCode).toBe(401);
    expect((await answerCall(deps, pick("Acme"), "not-a-run")).statusCode).toBe(404);
  });

  it("says so when S3 cannot be reached", async () => {
    const { deps, bucket } = await asking();
    bucket.fail = new Error("S3 is down");
    const response = await answerCall(deps, pick("Acme"));
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "AWS" });
  });
});

describe("a session's messages", () => {
  it("are kept in order, each numbered, and read by the worker after the last it saw", async () => {
    const { deps, bucket } = await asking();
    const first = await messageCall(deps, "Use Acme, not Acme Co.");
    expect(bodyOf(first)).toEqual({ ok: true, seq: 1 });
    expect(bodyOf(await messageCall(deps, "  And the footer.  "))).toEqual({ ok: true, seq: 2 });
    // The newest message carries its request's note, which keeps that write's body its own.
    // Readers pass over it.
    const stored = bucket.get(messagesKey(RUN)) as (SessionMessage & { note?: string })[];
    expect(stored.at(-1)?.note).toMatch(/^[0-9a-f]{16}$/);
    const kept = stored.map(({ note: _note, ...message }) => message);
    expect(kept).toEqual([
      { seq: 1, text: "Use Acme, not Acme Co.", by: "octo-cat", at: new Date(NOW).toISOString() },
      { seq: 2, text: "And the footer.", by: "octo-cat", at: new Date(NOW).toISOString() },
    ]);
    const read = (after: string) => http(workerCall("GET", `/runs/messages?after=${after}`), deps);
    expect(bodyOf(await read("0"))).toEqual({ messages: kept });
    expect(bodyOf(await read("1"))).toEqual({ messages: [kept[1]] });
    expect(bodyOf(await read("2"))).toEqual({ messages: [] });
    expect((await read("-1")).statusCode).toBe(400);
    expect((await read("x")).statusCode).toBe(400);
  });

  it("keep two of the same words sent at the same millisecond, each with its own number", async () => {
    // A store that answers a lost conditional write as S3's ObjectStore does: the very body it
    // meant to write, found there, counts as its own write.
    let stored: { body: string; etag: string } | null = null;
    let version = 0;
    let reads = 0;
    let bothRead: () => void = () => {};
    const together = new Promise<void>((done) => {
      bothRead = done;
    });
    const objects: SessionObjects = {
      getJson: async (key) => (checkedKey(key), stored ? JSON.parse(stored.body) : null),
      getJsonTagged: async (key) => {
        checkedKey(key);
        const seen = stored;
        // Both read before either writes.
        if (reads < 2) {
          reads += 1;
          if (reads === 2) bothRead();
          await together;
        }
        return seen ? { value: JSON.parse(seen.body), etag: seen.etag } : null;
      },
      putJsonIf: async (key, value, condition) => {
        checkedKey(key);
        const body = JSON.stringify(value);
        const holds = "ifNoneMatch" in condition ? stored === null : stored?.etag === condition.ifMatch;
        if (!holds) return stored !== null && stored.body === body ? stored.etag : null;
        stored = { body, etag: `e${++version}` };
        return stored.etag;
      },
    };
    const send = () => appendMessage(objects, RUN, "Use the short name.", "octo-cat", () => NOW);
    const sent = await Promise.all([send(), send()]);
    expect(sent.map((one) => (one.ok ? one.seq : 0)).sort()).toEqual([1, 2]);
    const kept = JSON.parse(stored!.body) as { seq: number; text: string }[];
    expect(kept.map((one) => [one.seq, one.text])).toEqual([
      [1, "Use the short name."],
      [2, "Use the short name."],
    ]);
  });

  it("go over a message another person appended at the same moment", async () => {
    const { deps, bucket } = await asking();
    let once = true;
    bucket.meddle = (key) => {
      if (key !== messagesKey(RUN) || !once) return;
      once = false;
      bucket.set(key, [{ seq: 1, text: "Mine first.", by: "other-cat", at: new Date(NOW).toISOString() }]);
    };
    expect(bodyOf(await messageCall(deps, "Then mine."))).toEqual({ ok: true, seq: 2 });
    expect((bucket.get(messagesKey(RUN)) as SessionMessage[]).map((one) => [one.seq, one.by])).toEqual([
      [1, "other-cat"],
      [2, "octo-cat"],
    ]);
  });

  it("are refused empty, too long, past the most a session keeps, or once the run is over", async () => {
    const { deps, world, bucket } = await asking();
    expect((await messageCall(deps, "   ")).statusCode).toBe(400);
    expect((await messageCall(deps, "x".repeat(ASK_LIMITS.message + 1))).statusCode).toBe(400);
    expect((await messageCall(deps, 42)).statusCode).toBe(400);
    bucket.set(
      messagesKey(RUN),
      Array.from({ length: MAX_MESSAGES }, (_, i) => ({ seq: i + 1, text: "hi", by: "octo-cat", at: new Date(NOW).toISOString() })),
    );
    const full = await messageCall(deps, "One more.");
    expect(full.statusCode).toBe(400);
    expect(bodyOf(full)).toEqual({ error: `This session has had the ${MAX_MESSAGES} messages it takes.` });
    world.recentTasks = [];
    expect(bodyOf(await messageCall(deps, "Hello?"))).toEqual({ error: "the run is over" });
  });
});

describe("a session's polls", () => {
  it("never ask Linear, and leave no line in the self-check unless they fail", async () => {
    const { deps } = await asking();
    let asked = 0;
    const linear = deps.linear;
    deps.linear = async () => {
      asked += 1;
      return await linear();
    };
    const before = noted(deps).length;
    for (let i = 0; i < 5; i++) {
      expect((await http(workerCall("GET", `/runs/answer?ask=${ASK_ID}`), deps)).statusCode).toBe(200);
      expect((await http(workerCall("GET", "/runs/messages?after=0"), deps)).statusCode).toBe(200);
    }
    expect((await http(workerCall("POST", "/runs/ask/close", { askId: ASK_ID }), deps)).statusCode).toBe(200);
    expect(asked).toBe(0);
    expect(noted(deps).slice(before)).toEqual(["worker call /runs/ask/close | answered 200"]);
    // Opening an ask does ask Linear whether the run has ended.
    expect((await http(workerCall("POST", "/runs/ask", askBody()), deps)).statusCode).toBe(200);
    expect(asked).toBe(1);
  });

  it("never move the change stamp, as Claude's question and its withdrawal do", async () => {
    const { deps } = await asking();
    const moves: string[] = [];
    deps.ui.objects = {
      getJson: async (key) => (checkedKey(key), null),
      putJson: async (key) => void moves.push(checkedKey(key)),
      uploadUrl: async (key) => (checkedKey(key), "https://example.com/upload"),
      downloadUrl: async (key) => (checkedKey(key), "https://example.com/download"),
    };
    // A session looks every few seconds: thousands of times in a run. No page reads again for one.
    for (let i = 0; i < 5; i++) {
      expect((await http(workerCall("GET", `/runs/answer?ask=${ASK_ID}`), deps)).statusCode).toBe(200);
      expect((await http(workerCall("GET", "/runs/messages?after=0"), deps)).statusCode).toBe(200);
    }
    expect(moves).toEqual([]);
    // The question goes: Home's card and the ticket's go with it.
    expect((await http(workerCall("POST", "/runs/ask/close", { askId: ASK_ID }), deps)).statusCode).toBe(200);
    expect(moves).toEqual([STAMP_KEY]);
    // Claude asks again: they are back.
    expect((await http(workerCall("POST", "/runs/ask", askBody({ askId: "a00000000000b" })), deps)).statusCode).toBe(200);
    expect(moves).toEqual([STAMP_KEY, STAMP_KEY]);
    // One that is refused changes nothing.
    expect((await http(workerCall("POST", "/runs/ask", { askId: "no" }), deps)).statusCode).toBe(400);
    expect(moves).toHaveLength(2);
  });

  it("find nothing without a bucket", async () => {
    const { deps } = setup({ web: WEB_ON });
    fakeRuns(deps);
    expect(bodyOf(await http(workerCall("GET", `/runs/answer?ask=${ASK_ID}`), deps))).toEqual({ answer: null });
    expect(bodyOf(await http(workerCall("GET", "/runs/messages?after=0"), deps))).toEqual({ messages: [] });
  });
});

describe("a session on the run's page and on Home", () => {
  it("shows the pending ask with the run's events while the run goes on, and none once it is done", async () => {
    const { deps, bucket } = await asking();
    const pending = bucket.get(pendingKey(RUN));
    const page = async () => bodyOf<RunEventsPage>(await http(asApp("GET", `/api/runs/${RUN}/events`), deps));
    /** The run's stream as given, and its session's ask as the worker left it. */
    const streaming = (lines: string[]) => {
      fakeRuns(deps, { streams: { [TASK]: lines } });
      const objects = fakeBucket(deps);
      objects.set(pendingKey(RUN), pending);
      return objects;
    };

    const objects = streaming([line({ title: "Read the ticket" })]);
    const going = await page();
    expect(going.done).toBe(false);
    expect(going.pending).toMatchObject({ askId: ASK_ID, kind: "questions", ticket: "ENG-42" });
    objects.set(pendingKey(RUN), { v: 1, withdrawn: ASK_ID, at: new Date(NOW).toISOString() });
    expect((await page()).pending).toBeNull();

    streaming([line({ title: "Read the ticket" }), line({ kind: "end", title: "Opened a pull request", status: "done" })]);
    const done = await page();
    expect(done.done).toBe(true);
    expect(done.pending).toBeNull();

    // A bucket that cannot be read: the page goes on without the ask.
    streaming([line({ title: "Read the ticket" })]).fail = new Error("S3 is down");
    const without = await http(asApp("GET", `/api/runs/${RUN}/events`), deps);
    expect(without.statusCode).toBe(200);
    expect(bodyOf<RunEventsPage>(without).pending).toBeNull();

    // Without a bucket for sessions, the page says nothing of them.
    fakeRuns(deps, { streams: { [TASK]: [line({ title: "Read the ticket" })] } });
    expect(await page()).not.toHaveProperty("pending");
  });

  it("puts a card in Home's Needs you, and in the sidebar's count, while the session waits", async () => {
    const { deps, world, bucket } = await asking();
    world.board = [
      {
        id: ISSUE_ID,
        identifier: "ENG-42",
        title: "[FE-web] Replace manifest placeholders",
        url: "https://linear.app/acme/issue/ENG-42/replace-manifest-placeholders",
        updatedAt: ago(3),
        stateType: "started",
        notes: [startedNote(RUN, TASK, 3)],
      },
    ];
    const home = bodyOf<{ gates: { id: string; kind: string; detail: string; action: { label: string; href: string }; runId?: string; ask?: unknown; waitingSince: string }[]; cards: Record<string, { line: string | null; questions: string[] }> }>(
      await http(asApp("GET", "/api/home"), deps),
    );
    const gate = home.gates.find((one) => one.kind === "session");
    expect(gate).toMatchObject({
      id: `session:${RUN}:${ASK_ID}`,
      ticketKey: "ENG-42",
      ticketTitle: "Replace manifest placeholders",
      repo: "web",
      detail: "Claude asks: Which name should the manifest use?",
      action: { label: "Answer", href: `${ORIGIN}/run/ENG-42` },
      runId: RUN,
      ask: { askId: ASK_ID, kind: "questions", questions: QUESTIONS },
      waitingSince: new Date(NOW).toISOString(),
    });
    expect(home.cards[gate!.id]).toEqual({ line: null, questions: ["Which name should the manifest use?"] });
    const shell = bodyOf<ShellData>(await http(asApp("GET", "/api/shell"), deps));
    expect(shell.needsYou).toBe(1);
    // What the browser's alert is made from: answered on the ticket's page, as every ask is.
    expect(shell.asks).toEqual([
      {
        id: `session:${RUN}:${ASK_ID}`,
        ticketKey: "ENG-42",
        ticketTitle: "Replace manifest placeholders",
        kind: "questions",
        line: "Which name should the manifest use?",
        page: "feature",
      },
    ]);

    // Answered: the card goes at once.
    expect((await answerCall(deps, pick("Acme"))).statusCode).toBe(200);
    const after = bodyOf<{ gates: { kind: string }[] }>(await http(asApp("GET", "/api/home"), deps));
    expect(after.gates.filter((one) => one.kind === "session")).toEqual([]);
    expect(bucket.get(pendingKey(RUN))).toMatchObject({ answered: ASK_ID });
  });

  it("puts no card for a run that is over, or whose session no longer waits", async () => {
    const { deps, world } = await asking({ waitUntil: new Date(NOW + 60_000).toISOString() });
    world.board = [
      {
        id: ISSUE_ID,
        identifier: "ENG-42",
        title: "[FE-web] Replace manifest placeholders",
        url: "https://linear.app/acme/issue/ENG-42/replace-manifest-placeholders",
        updatedAt: ago(3),
        stateType: "started",
        notes: [startedNote(RUN, TASK, 3)],
      },
    ];
    world.recentTasks = [listed({ lastStatus: "STOPPED" })];
    const gates = async () => bodyOf<{ gates: { kind: string }[] }>(await http(asApp("GET", "/api/home"), deps)).gates;
    expect((await gates()).filter((one) => one.kind === "session")).toEqual([]);
    world.recentTasks = [listed()];
    delete deps.webMemory.home;
    deps.now = () => NOW + 61_000;
    expect((await gates()).filter((one) => one.kind === "session")).toEqual([]);
  });
});

describe("Autopilot's own answers, by Settings, Runs' switches", () => {
  const RECOMMENDED = [
    {
      question: "Which name should the manifest use?",
      header: "Name",
      options: [{ label: "Acme", description: "The product's name", recommended: true }, { label: "Acme Co" }],
    },
    { question: "Which sizes?", multiSelect: true, options: [{ label: "192", recommended: true }, { label: "512", recommended: true }, { label: "1024" }] },
  ];
  const PLAN_ID = "a0123456789ac";
  const planAsk = (review?: unknown) => ({
    askId: PLAN_ID,
    kind: "plan",
    plan: { summary: "Fill the manifest's placeholders.", steps: ["Read the manifest", "Fill each placeholder"], ...(review === undefined ? {} : { review }) },
    waitUntil: new Date(NOW + 120 * 60_000).toISOString(),
  });
  const switches = (deps: Deps, approvePlans: boolean, takeRecommended: boolean, at = ago(10)) =>
    deps.ui.store!.put("run-auto", { v: 1, approvePlans: { on: approvePlans, by: "octo-cat", at }, takeRecommended: { on: takeRecommended, by: "octo-cat", at } });

  /** A run going, its bucket, alerts and run record, the switches as given; nothing asked yet. */
  async function going(approvePlans: boolean, takeRecommended: boolean) {
    const made = setup({ web: WEB_ON });
    made.world.recentTasks = [listed()];
    made.world.board = [
      {
        id: ISSUE_ID,
        identifier: "ENG-42",
        title: "[FE-web] Replace manifest placeholders",
        url: "https://linear.app/acme/issue/ENG-42/replace-manifest-placeholders",
        updatedAt: ago(3),
        stateType: "started",
        notes: [startedNote(RUN, TASK, 3)],
      },
    ];
    fakeRuns(made.deps);
    const bucket = fakeBucket(made.deps, true);
    const push = pushing(made.deps);
    const records = taggedObjects();
    (made.deps.ui as { development: unknown }).development = { writes: records };
    await switches(made.deps, approvePlans, takeRecommended);
    const ask = (body: unknown) => http(workerCall("POST", "/runs/ask", body), made.deps);
    const look = async (askId: string) => bodyOf<{ answer: AnswerRecord | null }>(await http(workerCall("GET", `/runs/answer?ask=${askId}`), made.deps)).answer;
    const needsYou = async () => {
      delete made.deps.webMemory.home;
      return bodyOf<{ gates: { kind: string }[] }>(await http(asApp("GET", "/api/home"), made.deps)).gates.filter((one) => one.kind === "session");
    };
    const record = () => [...records.saved.values()].find((value) => isRecordOf(value)) as { answers: unknown[] } | undefined;
    return { ...made, bucket, push, records, ask, look, needsYou, record };
  }
  const isRecordOf = (value: unknown) => typeof value === "object" && value !== null && "answers" in value;

  it("takes Claude's recommended answers the moment the ask is opened, as Autopilot's, with nobody asked or alerted", async () => {
    const { deps, bucket, push, ask, look, needsYou, record } = await going(false, true);
    expect(bodyOf(await ask(askBody({ questions: RECOMMENDED })))).toEqual({ ok: true });
    const kept: AnswerRecord = {
      v: 1,
      askId: ASK_ID,
      answer: { kind: "questions", answers: [{ picked: ["Acme"] }, { picked: ["192", "512"] }] },
      by: "Autopilot",
      at: new Date(NOW).toISOString(),
      auto: true,
    };
    expect(bucket.get(pendingKey(RUN))).toMatchObject({ answered: ASK_ID, record: kept });
    // The worker reads it at its next look, marked.
    expect(await look(ASK_ID)).toEqual(kept);
    expect(push.sent).toHaveLength(0);
    expect(await needsYou()).toEqual([]);
    expect(bodyOf<ShellData>(await http(asApp("GET", "/api/shell"), deps)).needsYou).toBe(0);
    // The run's record and the ticket's history keep it as Autopilot's, never a person's.
    expect(record()?.answers).toEqual([{ askId: ASK_ID, turn: "questions", at: NOW, by: "Autopilot", auto: true }]);
    expect(bucket.get(ledgerKey("ENG-42")).entries).toEqual([expect.objectContaining({ kind: "answer", by: "Autopilot", auto: true })]);
    // The page reads it whole with its mark.
    expect(bodyOf<SessionSaid>(await http(asApp("GET", `/api/runs/${RUN}/said?ask=${ASK_ID}`), deps))).toEqual({ kind: "answer", record: kept });
    expect(noted(deps)).toContain(`POST /runs/ask | Autopilot took Claude's recommended answers for ${ASK_ID} of run ${RUN}`);
    // The worker's call made again, its answer lost: the same, and still nobody is alerted.
    expect(bodyOf(await ask(askBody({ questions: RECOMMENDED })))).toEqual({ ok: true });
    expect(push.sent).toHaveLength(0);
    expect(await look(ASK_ID)).toEqual(kept);
  });

  it("leaves the whole ask for a person when one question has no recommendation, or the switch is off", async () => {
    const half = await going(false, true);
    const unmarked = [RECOMMENDED[0], { ...RECOMMENDED[1], options: [{ label: "192" }, { label: "512" }] }];
    expect(bodyOf(await half.ask(askBody({ questions: unmarked })))).toEqual({ ok: true });
    expect(half.bucket.get(pendingKey(RUN))).toMatchObject({ askId: ASK_ID, questions: [{ options: [{ label: "Acme", recommended: true }, { label: "Acme Co" }] }, {}] });
    expect(await half.look(ASK_ID)).toBeNull();
    expect(half.push.sent).toHaveLength(1);
    expect(await half.needsYou()).toHaveLength(1);

    const off = await going(true, false);
    expect(bodyOf(await off.ask(askBody({ questions: RECOMMENDED })))).toEqual({ ok: true });
    expect(await off.look(ASK_ID)).toBeNull();
    expect(off.push.sent).toHaveLength(1);
    // The mark shows on the page, whatever the switches say.
    fakeRuns(off.deps, { streams: { [TASK]: [line({ title: "Read the ticket" })] } });
    off.deps.ui.runs = { ...off.deps.ui.runs, sessions: off.bucket.objects };
    expect(bodyOf<RunEventsPage>(await http(asApp("GET", `/api/runs/${RUN}/events`), off.deps)).pending).toMatchObject({
      questions: [{ options: [{ label: "Acme", recommended: true }, { label: "Acme Co" }] }, {}],
    });
  });

  it("approves a plan Codex reviewed, approved or with changes, and leaves one without a review or a blocked one", async () => {
    for (const verdict of ["approved", "changes"] as const) {
      const { bucket, push, ask, look, record, needsYou } = await going(true, false);
      expect(bodyOf(await ask(planAsk({ verdict, note: "F1: say how the fallback is tested." })))).toEqual({ ok: true });
      expect(await look(PLAN_ID)).toEqual({ v: 1, askId: PLAN_ID, answer: { kind: "plan", approved: true }, by: "Autopilot", at: new Date(NOW).toISOString(), auto: true });
      expect(bucket.get(pendingKey(RUN))).toMatchObject({ answered: PLAN_ID });
      expect(push.sent).toHaveLength(0);
      expect(await needsYou()).toEqual([]);
      expect(record()?.answers).toEqual([{ askId: PLAN_ID, turn: "plan", at: NOW, by: "Autopilot", verdict: "approved", auto: true }]);
    }
    // No review: Codex did not run, or gave no verdict, and the worker sent the plan without one.
    for (const review of [undefined, { verdict: "blocked", note: "Out of scope." }]) {
      const { push, ask, look, needsYou } = await going(true, true);
      expect(bodyOf(await ask(planAsk(review)))).toEqual({ ok: true });
      expect(await look(PLAN_ID)).toBeNull();
      expect(push.sent).toHaveLength(1);
      expect(await needsYou()).toHaveLength(1);
    }
    // The questions' switch approves no plan.
    const other = await going(false, true);
    expect(bodyOf(await other.ask(planAsk({ verdict: "approved" })))).toEqual({ ok: true });
    expect(await other.look(PLAN_ID)).toBeNull();
  });

  it("leaves an ask a person answered first as theirs, and one kept waiting for a person, whatever the switch says when the call comes again", async () => {
    // Asked with the switch off: a person answers, then the worker's call comes again with it on.
    const first = await going(false, false);
    expect(bodyOf(await first.ask(askBody({ questions: RECOMMENDED })))).toEqual({ ok: true });
    expect((await answerCall(first.deps, { askId: ASK_ID, answer: { kind: "questions", answers: [{ picked: ["Acme Co"] }, { picked: ["1024"] }] } })).statusCode).toBe(200);
    await switches(first.deps, false, true, new Date(NOW).toISOString());
    expect(bodyOf(await first.ask(askBody({ questions: RECOMMENDED })))).toEqual({ ok: true });
    expect(await first.look(ASK_ID)).toMatchObject({ by: "octo-cat", answer: { answers: [{ picked: ["Acme Co"] }, { picked: ["1024"] }] } });
    expect((await first.look(ASK_ID))?.auto).toBeUndefined();
    // Answered: nobody is alerted again.
    expect(first.push.sent).toHaveLength(1);

    // Kept waiting, then the switch is turned on, then the call comes again: still a person's, alerted once.
    const waiting = await going(false, false);
    expect(bodyOf(await waiting.ask(askBody({ questions: RECOMMENDED })))).toEqual({ ok: true });
    await switches(waiting.deps, false, true, new Date(NOW).toISOString());
    expect(bodyOf(await waiting.ask(askBody({ questions: RECOMMENDED })))).toEqual({ ok: true });
    expect(await waiting.look(ASK_ID)).toBeNull();
    expect(await waiting.needsYou()).toHaveLength(1);
    expect(waiting.push.sent).toHaveLength(1);
  });

  it("keeps an ask it answers as answered in its one write: no reader ever finds it waiting", async () => {
    for (const [approvePlans, takeRecommended, body, askId] of [
      [false, true, askBody({ questions: RECOMMENDED }), ASK_ID],
      [true, false, planAsk({ verdict: "approved" }), PLAN_ID],
    ] as const) {
      const { bucket, ask, look } = await going(approvePlans, takeRecommended);
      const written: unknown[] = [];
      const seen: unknown[] = [];
      // A reader at every moment between writes, and every write of pending.json.
      bucket.meddle = (key) => void seen.push(bucket.get(pendingKey(RUN)) ?? null, key);
      const put = bucket.objects.putJsonIf;
      bucket.objects.putJsonIf = async (key, value, condition) => {
        if (key === pendingKey(RUN)) written.push(structuredClone(value));
        return await put(key, value, condition);
      };
      expect(bodyOf(await ask(body))).toEqual({ ok: true });
      seen.push(bucket.get(pendingKey(RUN)));
      expect(written).toEqual([expect.objectContaining({ answered: askId, record: expect.objectContaining({ auto: true }) })]);
      for (const value of [...written, ...seen]) expect(readPendingAsk(value)).toBeNull();
      expect(await look(askId)).toMatchObject({ by: "Autopilot", auto: true });
    }
  });

  it("decides nothing anew for a call made again: one it answered stays so, with no alert, after its switch is turned off", async () => {
    const { deps, bucket, push, ask, look, needsYou } = await going(true, false);
    expect(bodyOf(await ask(planAsk({ verdict: "approved" })))).toEqual({ ok: true });
    const kept = bucket.kept.get(pendingKey(RUN));
    // The answer did not come back; an admin turns the switch off; the worker sends the ask again.
    await switches(deps, false, false, new Date(NOW).toISOString());
    expect(bodyOf(await ask(planAsk({ verdict: "approved" })))).toEqual({ ok: true });
    expect(bucket.kept.get(pendingKey(RUN))).toEqual(kept);
    expect(push.sent).toHaveLength(0);
    expect(await needsYou()).toEqual([]);
    expect(await look(PLAN_ID)).toMatchObject({ by: "Autopilot", auto: true });

    // Withdrawn by the worker, then sent again: nothing to alert of.
    const withdrawn = await going(false, false);
    expect(bodyOf(await withdrawn.ask(askBody()))).toEqual({ ok: true });
    expect(bodyOf(await http(workerCall("POST", "/runs/ask/close", { askId: ASK_ID }), withdrawn.deps))).toMatchObject({ closed: true });
    withdrawn.push.sent.length = 0;
    expect(bodyOf(await withdrawn.ask(askBody()))).toEqual({ ok: true });
    expect(withdrawn.push.sent).toHaveLength(0);
  });

  it("writes nothing for a call held up until its ask was answered and a later ask took its place", async () => {
    const LATER_ID = "a0123456789ad";
    const NEXT_ID = "a0123456789ae";
    // What the held-up call read before it was held up: the switch off (it would keep the ask
    // waiting), or on (it would answer it by itself).
    for (const readOn of [false, true]) {
      const { deps, bucket, push, ask, look, needsYou } = await going(false, readOn);
      const written: unknown[] = [];
      bucket.meddle = async (key) => {
        if (key !== pendingKey(RUN)) return;
        bucket.meddle = undefined;
        // Held up at its write. Meanwhile the switch is on, the worker sends the ask again, reads
        // Autopilot's answer, and Claude asks the next thing, answered the same way.
        await switches(deps, false, true, new Date(NOW).toISOString());
        expect(bodyOf(await ask(askBody({ questions: RECOMMENDED })))).toEqual({ ok: true });
        expect(await look(ASK_ID)).toMatchObject({ by: "Autopilot", auto: true });
        expect(bodyOf(await ask(askBody({ askId: LATER_ID, questions: RECOMMENDED })))).toEqual({ ok: true });
        const put = bucket.objects.putJsonIf;
        bucket.objects.putJsonIf = async (at, value, condition) => {
          const etag = await put(at, value, condition);
          if (at === pendingKey(RUN) && etag !== null) written.push(structuredClone(value));
          return etag;
        };
      };
      expect(bodyOf(await ask(askBody({ questions: RECOMMENDED })))).toEqual({ ok: true });
      // The later ask's answer stands, the first ask waits for nobody, and nobody is alerted.
      expect(written).toEqual([]);
      expect(bucket.get(pendingKey(RUN))).toMatchObject({ answered: LATER_ID, record: { by: "Autopilot", auto: true } });
      expect(push.sent).toHaveLength(0);
      expect(await needsYou()).toEqual([]);
      expect(await look(ASK_ID)).toMatchObject({ askId: ASK_ID, by: "Autopilot", auto: true });
      expect(await look(LATER_ID)).toMatchObject({ askId: LATER_ID, by: "Autopilot", auto: true });
      // The run's next ask is taken: nothing of the first one stands in its way.
      expect((await ask(askBody({ askId: NEXT_ID }))).statusCode).toBe(200);
      expect(readPendingAsk(bucket.get(pendingKey(RUN)))?.askId).toBe(NEXT_ID);
    }
  });

  it("finishes what follows its answer when the call made again comes after one that died following its one write", async () => {
    const { bucket, push, ask, look, record } = await going(false, true);
    const put = bucket.objects.putJsonIf;
    // The function stops right after pending.json was written with the answer, before anything else.
    bucket.objects.putJsonIf = async (key, value, condition) => {
      const etag = await put(key, value, condition);
      if (key === pendingKey(RUN) && etag !== null && typeof value === "object" && value !== null && "answered" in value) throw new Error("the function stopped");
      return etag;
    };
    expect((await ask(askBody({ questions: RECOMMENDED }))).statusCode).toBe(502);
    expect(bucket.get(answerKey(RUN, ASK_ID))).toBeUndefined();
    expect(bucket.get(ledgerKey("ENG-42"))).toBeUndefined();
    expect(record()).toBeUndefined();

    bucket.objects.putJsonIf = put;
    expect(bodyOf(await ask(askBody({ questions: RECOMMENDED })))).toEqual({ ok: true });
    const kept = await look(ASK_ID);
    expect(kept).toMatchObject({ by: "Autopilot", auto: true, answer: { answers: [{ picked: ["Acme"] }, { picked: ["192", "512"] }] } });
    expect(bucket.get(answerKey(RUN, ASK_ID))).toEqual(kept);
    expect(bucket.get(ledgerKey("ENG-42")).entries).toEqual([expect.objectContaining({ kind: "answer", by: "Autopilot", auto: true })]);
    expect(record()?.answers).toEqual([{ askId: ASK_ID, turn: "questions", at: NOW, by: "Autopilot", auto: true }]);
    expect(push.sent).toHaveLength(0);
    // Made again, it changes nothing more.
    const ledger = bucket.get(ledgerKey("ENG-42"));
    expect(bodyOf(await ask(askBody({ questions: RECOMMENDED })))).toEqual({ ok: true });
    expect(bucket.get(ledgerKey("ENG-42"))).toEqual(ledger);
    expect(record()?.answers).toHaveLength(1);
  });

  it("leaves every ask for a person when the switches cannot be read or understood, and says why", async () => {
    const broken = await going(true, true);
    await broken.deps.ui.store!.put("run-auto", { v: 2, approvePlans: true, takeRecommended: "yes" });
    expect(bodyOf(await broken.ask(askBody({ questions: RECOMMENDED })))).toEqual({ ok: true });
    expect(await broken.look(ASK_ID)).toBeNull();

    const failing = await going(true, true);
    failing.deps.ui.store!.get = async () => {
      throw new Error("S3 is down");
    };
    expect(bodyOf(await failing.ask(planAsk({ verdict: "approved" })))).toEqual({ ok: true });
    expect(await failing.look(PLAN_ID)).toBeNull();
    expect(failing.push.sent).toHaveLength(1);
    expect(noted(failing.deps)).toContain(
      "POST /runs/ask | Settings, Runs' switches could not be read, so every ask and merge waits for a person: Error: S3 is down",
    );
  });
});

describe("a question left for later", () => {
  const park = (deps: Deps, askId = ASK_ID) => http(workerCall("POST", "/runs/ask/close", { askId, park: true }), deps);
  /** The ticket's notes once the run paused with Claude's question: its start, then its end. */
  const paused = () => [
    startedNote(RUN, TASK, 30),
    endedNote(
      RUN,
      {
        status: "blocked",
        summary: "Nobody answered Claude Code in the time Autopilot waits for a person, so the run paused with its questions.",
        details: ["Which name should the manifest use?"],
        paused: true,
      },
      5,
    ),
  ];
  /** The run, paused and over: the worker left its ask for later, and ECS no longer has the task going. */
  async function leftForLater() {
    const made = await asking();
    expect(bodyOf(await park(made.deps))).toEqual({ ok: true, closed: true });
    made.world.recentTasks = [listed({ lastStatus: "STOPPED" })];
    return made;
  }
  /** answerRun, as the route calls it, with the restart given. */
  const answerWith = (deps: Deps, body: unknown, restart: Restart) =>
    answerRun(
      {
        request: {} as Parameters<typeof answerRun>[0]["request"],
        params: { id: RUN },
        query: new URLSearchParams(),
        body,
        who: { v: 1, ...ADMIN, exp: NOW / 1000 + 3600, role: "admin" },
        deps,
        web: { origin: ORIGIN, adminIds: [4242] },
      },
      restart,
    );

  it("is left open by the worker as its run stops: saying so again is safe, and an answer that came first wins", async () => {
    const { deps, bucket } = await asking();
    expect(bodyOf(await park(deps, "a0000000000ff"))).toEqual({ ok: true, closed: false });
    expect(bodyOf(await park(deps))).toEqual({ ok: true, closed: true });
    const left = bucket.get(pendingKey(RUN)) as PendingAsk;
    expect(left).toMatchObject({ askId: ASK_ID, kind: "questions", ticket: "ENG-42", parkedAt: new Date(NOW).toISOString() });
    expect(bodyOf(await park(deps))).toEqual({ ok: true, closed: true });
    expect(bucket.get(pendingKey(RUN))).toEqual(left);

    // The person's answer landed first, at the deadline: the call says it, the same each time.
    const first = await asking();
    expect((await answerCall(first.deps, pick("Acme"))).statusCode).toBe(200);
    const lost = await park(first.deps);
    expect(bodyOf(lost)).toMatchObject({ ok: true, closed: false, answer: { askId: ASK_ID, by: "octo-cat", answer: { answers: [{ picked: ["Acme"] }] } } });
    expect(bodyOf(await park(first.deps))).toEqual(bodyOf(lost));
    expect(first.bucket.get(pendingKey(RUN))).toMatchObject({ answered: ASK_ID });
  });

  it("is answered once its run is over, not while the run pauses and saves Claude's work", async () => {
    const late = await asking({ waitUntil: new Date(NOW + 60_000).toISOString() });
    late.deps.now = () => NOW + 61_000;
    expect(bodyOf(await answerCall(late.deps, pick("Acme")))).toEqual({ error: "The session stopped waiting for this answer." });
    expect(bodyOf(await park(late.deps))).toEqual({ ok: true, closed: true });
    const pausing = await answerCall(late.deps, pick("Acme"));
    expect(pausing.statusCode).toBe(409);
    expect(bodyOf(pausing)).toEqual({ error: "the run is pausing: send your answer again in a minute" });
    expect(late.bucket.get(pendingKey(RUN))).toMatchObject({ askId: ASK_ID, parkedAt: expect.any(String) });
    late.world.recentTasks = [listed({ lastStatus: "STOPPED" })];
    const restart: Restart = async () => ({ statusCode: 200, headers: {}, body: "{}" });
    expect(bodyOf(await answerWith(late.deps, pick("Acme"), restart))).toEqual({ ok: true, resumes: true });
  });

  it("shows on the run's page once the run is over, until it is answered", async () => {
    const { deps, bucket } = await leftForLater();
    fakeRuns(deps, {
      streams: { [TASK]: [line({ title: "Read the ticket" }), line({ kind: "end", title: "Paused for your answers", status: "needs_input" })] },
    });
    const objects = fakeBucket(deps);
    objects.set(pendingKey(RUN), bucket.get(pendingKey(RUN)));
    const page = async () => bodyOf<RunEventsPage>(await http(asApp("GET", `/api/runs/${RUN}/events`), deps));
    const over = await page();
    expect(over.done).toBe(true);
    expect(over.pending).toMatchObject({ askId: ASK_ID, parkedAt: new Date(NOW).toISOString() });
    objects.set(pendingKey(RUN), { v: 1, withdrawn: ASK_ID, at: new Date(NOW).toISOString() });
    expect((await page()).pending).toBeNull();
  });

  it("takes the answer once the run is over, and starts the ticket's next run with it", async () => {
    const { deps, bucket } = await leftForLater();
    const restarts: unknown[][] = [];
    const restart: Restart = async (...args) => {
      restarts.push(args.slice(0, 4));
      return { statusCode: 200, headers: {}, body: JSON.stringify({ ok: true, restarted: true }) };
    };
    const answer = { askId: ASK_ID, answer: { kind: "questions", answers: [{ picked: ["Acme"], own: "Short name too" }] } };
    const response = await answerWith(deps, answer, restart);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({ ok: true, resumes: true });
    expect(restarts).toEqual([["ENG-42", "Which name should the manifest use?: Acme · Short name too", `answer-${ASK_ID}`, "octo-cat"]]);
    const kept = bucket.get(pendingKey(RUN)) as { answered: string; record: AnswerRecord; parked: PendingAsk };
    expect(kept).toMatchObject({ answered: ASK_ID, record: { by: "octo-cat", answer: answer.answer }, parked: { askId: ASK_ID, ticket: "ENG-42" } });

    // A send made again starts it again, with the answer that was taken, and takes no other.
    const again = await answerWith(deps, pick("Acme Co"), restart);
    expect(bodyOf(again)).toEqual({ ok: true, resumes: true });
    expect(restarts[1]).toEqual(restarts[0]);
    expect(bucket.get(pendingKey(RUN))).toEqual(kept);
  });

  it("closes, and does not answer, a question left for later once the ticket ran again since", async () => {
    const { deps, bucket, comments } = await leftForLater();
    const NEWER = "bbbbbbbbbbbb";
    comments.push(...paused().map((one) => one.body), startedNote(NEWER, TASK, 1).body);
    let started = 0;
    const restart: Restart = async () => ((started += 1), { statusCode: 200, headers: {}, body: "{}" });
    const refused = await answerWith(deps, pick("Acme"), restart);
    expect(refused.statusCode).toBe(409);
    expect(bodyOf(refused)).toEqual({ error: ASK_SUPERSEDED });
    expect(started).toBe(0);
    // Withdrawn: no page asks it any more.
    expect(bucket.get(pendingKey(RUN))).toEqual({ v: 1, withdrawn: ASK_ID, at: new Date(NOW).toISOString(), parkedAt: new Date(NOW).toISOString() });

    // Its own run the newest on the ticket: answered as before.
    const own = await leftForLater();
    own.comments.push(...paused().map((one) => one.body));
    expect(bodyOf(await answerWith(own.deps, pick("Acme"), restart))).toEqual({ ok: true, resumes: true });
  });

  it("closes, and does not answer, a question left for later once the ticket was started over since", async () => {
    const { deps, bucket, comments } = await leftForLater();
    comments.push(...paused().map((one) => one.body), startOverComment("octo-cat"));
    let started = 0;
    const restart: Restart = async () => ((started += 1), { statusCode: 200, headers: {}, body: "{}" });
    const refused = await answerWith(deps, pick("Acme"), restart);
    expect(refused.statusCode).toBe(409);
    expect(bodyOf(refused)).toEqual({ error: ASK_SUPERSEDED });
    expect(started).toBe(0);
    expect(bucket.get(pendingKey(RUN))).toMatchObject({ v: 1, withdrawn: ASK_ID });
  });

  it("answers a question left for later whatever another install's runs wrote on the ticket since", async () => {
    const own = await leftForLater();
    own.comments.push(...paused().map((one) => one.body));
    // Another install, with the same key, started a run on the ticket after Autopilot's record began.
    const after = new Date(Date.parse(NOTES_SINCE) + 60 * 60_000).toISOString();
    own.world.foreign = { [ISSUE_ID]: [{ id: "their-1", body: startedComment({ repo: REPO, branch: BRANCH, runId: "bbbbbbbbbbbb", taskId: TASK }), createdAt: after }] };
    const restart: Restart = async () => ({ statusCode: 200, headers: {}, body: "{}" });
    expect(bodyOf(await answerWith(own.deps, pick("Acme"), restart))).toEqual({ ok: true, resumes: true });
  });

  it("is refused as closed when the ticket's next run closed it first, at its start or between the read and the write", async () => {
    const restart: Restart = async () => ({ statusCode: 200, headers: {}, body: "{}" });
    // Closed as the next run started (launch.ts), before its start is on the ticket.
    const closed = await leftForLater();
    closed.bucket.set(pendingKey(RUN), { v: 1, withdrawn: ASK_ID, at: new Date(NOW).toISOString(), parkedAt: new Date(NOW).toISOString() });
    const refused = await answerWith(closed.deps, pick("Acme"), restart);
    expect(refused.statusCode).toBe(409);
    expect(bodyOf(refused)).toEqual({ error: ASK_SUPERSEDED });

    // Closed between this answer's read and its write: never both taken and closed.
    const race = await leftForLater();
    let started = 0;
    race.bucket.meddle = (key) => {
      if (key !== pendingKey(RUN) || started > 0) return;
      started += 1;
      const left = race.bucket.get(pendingKey(RUN)) as PendingAsk;
      race.bucket.set(pendingKey(RUN), { v: 1, withdrawn: ASK_ID, at: new Date(NOW).toISOString(), parkedAt: left.parkedAt });
    };
    const lost = await answerWith(race.deps, pick("Acme"), restart);
    expect(bodyOf(lost)).toEqual({ error: ASK_SUPERSEDED });
    expect(race.bucket.get(pendingKey(RUN))).toMatchObject({ withdrawn: ASK_ID });

    // Withdrawn by its own worker, not left for later: as before.
    const own = await leftForLater();
    own.bucket.set(pendingKey(RUN), { v: 1, withdrawn: ASK_ID, at: new Date(NOW).toISOString() });
    expect(bodyOf(await answerWith(own.deps, pick("Acme"), restart))).toEqual({ error: "the run is over" });
  });

  it("keeps the answer when the next run cannot be started, and says why", async () => {
    const { deps, bucket } = await leftForLater();
    // The route starts it as Answer on the feature's page does: here with no bucket for posts.
    deps.ui.development = { ...deps.ui.development, writes: null } as unknown as Deps["ui"]["development"];
    const refused = await answerCall(deps, pick("Acme"));
    expect(refused.statusCode).toBe(409);
    expect(bodyOf(refused)).toEqual({ error: "Autopilot has no bucket to keep track of posts yet" });
    expect(bucket.get(pendingKey(RUN))).toMatchObject({ answered: ASK_ID, record: { answer: pick("Acme").answer } });
  });

  it("keeps the question's card, with the kept answer, when its run did not start: sending it again starts the run with it", async () => {
    const { deps, bucket } = await leftForLater();
    // Paused after the answer's own pause check: the answer is kept, the restart refused.
    const refuse: Restart = async () => ({ statusCode: 409, headers: {}, body: JSON.stringify({ error: "Autopilot is paused" }) });
    const refused = await answerWith(deps, pick("Acme"), refuse);
    expect(bodyOf(refused)).toEqual({ error: "Autopilot is paused" });
    const kept = bucket.get(pendingKey(RUN)) as { record: AnswerRecord; parked: PendingAsk };
    expect(kept).toMatchObject({ answered: ASK_ID });

    fakeRuns(deps, {
      streams: { [TASK]: [line({ title: "Read the ticket" }), line({ kind: "end", title: "Paused for your answers", status: "needs_input" })] },
    });
    const objects = fakeBucket(deps);
    objects.set(pendingKey(RUN), kept);
    const page = async () => bodyOf<RunEventsPage>(await http(asApp("GET", `/api/runs/${RUN}/events`), deps));
    // The page still has the question, saying the answer is kept: one control starts the run.
    expect((await page()).pending).toEqual({ ...kept.parked, kept: kept.record });

    // Sent again: the kept answer starts the run, whatever this send carries.
    const restarts: string[] = [];
    const restart: Restart = async (_ticket, text) => (restarts.push(text), { statusCode: 200, headers: {}, body: "{}" });
    expect(bodyOf(await answerWith(deps, pick("Acme Co"), restart))).toEqual({ ok: true, resumes: true });
    expect(restarts).toEqual(["Which name should the manifest use?: Acme"]);
    // The start was accepted: the record says so, and no page offers to start it again.
    // (The page's bucket is the one the route reads from here on.)
    const marked = objects.get(pendingKey(RUN)) as Record<string, unknown>;
    expect(marked).toMatchObject({ answered: ASK_ID, record: kept.record, parked: kept.parked, started: new Date(NOW).toISOString() });
    expect((await page()).pending).toBeNull();
    // A send made again after it still starts the run with the kept answer, the same send.
    expect(bodyOf(await answerWith(deps, pick("Acme Co"), restart))).toEqual({ ok: true, resumes: true });
    expect(restarts).toEqual(["Which name should the manifest use?: Acme", "Which name should the manifest use?: Acme"]);
    objects.set(pendingKey(RUN), kept);

    // An answer taken while the run went has no card once the run is over, kept or not.
    objects.set(pendingKey(RUN), { ...kept, parked: undefined });
    expect((await page()).pending).toBeNull();
  });

  it("starts the run all the same when the mark that its start was accepted cannot be written", async () => {
    const { deps, bucket } = await leftForLater();
    const restart: Restart = async () => ({ statusCode: 200, headers: {}, body: "{}" });
    let taken = false;
    const put = bucket.objects.putJsonIf;
    bucket.objects.putJsonIf = async (key, value, condition) => {
      if (key === pendingKey(RUN) && typeof value === "object" && value !== null && "started" in value) throw new Error("S3 is down");
      const done = await put(key, value, condition);
      if (key === pendingKey(RUN)) taken = true;
      return done;
    };
    expect(bodyOf(await answerWith(deps, pick("Acme"), restart))).toEqual({ ok: true, resumes: true });
    expect(taken).toBe(true);
    expect(bucket.get(pendingKey(RUN))).not.toHaveProperty("started");
    expect(noted(deps).some((line) => line.includes("could not be marked"))).toBe(true);
  });

  it("takes nothing while Autopilot is paused, nor for a run that is over and left no ask for later", async () => {
    const { deps, bucket } = await leftForLater();
    const left = bucket.get(pendingKey(RUN));
    let started = 0;
    const restart: Restart = async () => ((started += 1), { statusCode: 200, headers: {}, body: "{}" });
    deps.ui.store = {
      get: async (name) => (name === "pause" ? { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() } : null),
      put: async () => {},
    };
    const paused = await answerWith(deps, pick("Acme"), restart);
    expect(bodyOf(paused)).toEqual({ error: "Autopilot is paused" });
    expect(bucket.get(pendingKey(RUN))).toEqual(left);

    const over = await asking();
    over.world.recentTasks = [listed({ lastStatus: "STOPPED" })];
    expect(bodyOf(await answerWith(over.deps, pick("Acme"), restart))).toEqual({ error: "the run is over" });
    expect(started).toBe(0);
  });

  it("puts a card on Home for the paused run, in place of its ticket's questions card, that opens the run's page", async () => {
    const { deps, world } = await leftForLater();
    world.board = [
      {
        id: ISSUE_ID,
        identifier: "ENG-42",
        title: "[FE-web] Replace manifest placeholders",
        url: "https://linear.app/acme/issue/ENG-42/replace-manifest-placeholders",
        updatedAt: ago(5),
        stateType: "started",
        notes: paused(),
      },
    ];
    type Home = { gates: { id: string; kind: string; ticketKey: string; action: { href: string }; runId?: string }[]; cards: Record<string, unknown> };
    const home = bodyOf<Home>(await http(asApp("GET", "/api/home"), deps));
    const mine = home.gates.filter((gate) => gate.ticketKey === "ENG-42");
    expect(mine).toEqual([
      expect.objectContaining({ id: `session:${RUN}:${ASK_ID}`, kind: "session", runId: RUN, action: { label: "Answer", href: `${ORIGIN}/run/ENG-42` } }),
    ]);
    expect(home.cards[`ENG-42:${RUN}`]).toBeUndefined();

    // Withdrawn, as when the next run picked the session up: the ticket's own card is back.
    fakeBucket(deps).set(pendingKey(RUN), { v: 1, withdrawn: ASK_ID, at: new Date(NOW).toISOString() });
    delete deps.webMemory.home;
    const after = bodyOf<Home>(await http(asApp("GET", "/api/home"), deps));
    expect(after.gates.filter((gate) => gate.ticketKey === "ENG-42").map((gate) => [gate.id, gate.kind])).toEqual([[`ENG-42:${RUN}`, "questions"]]);
  });
});

describe("long answers and messages", () => {
  /** The most a person may write, in a script of three bytes a character: the worst case for every byte limit. */
  const LONG = "語".repeat(ASK_LIMITS.own);
  const QUESTIONS_4 = [1, 2, 3, 4].map((n) => ({ question: `Which field is part ${n}?`, options: [{ label: "This one" }, { label: "That one" }] }));
  const longAnswer = (own = LONG) => ({ askId: ASK_ID, answer: { kind: "questions", answers: QUESTIONS_4.map(() => ({ picked: [], own })) } });
  const said = (deps: Deps, query: string) => http(asApp("GET", `/api/runs/${RUN}/said?${query}`), deps);

  it("take four answers of 50,000 characters each, kept whole, and read whole by the worker that waits", async () => {
    const { deps, bucket } = await asking({ questions: QUESTIONS_4 }, true);
    const body = JSON.stringify(longAnswer());
    expect(Buffer.byteLength(body)).toBeGreaterThan(600_000);
    expect(Buffer.byteLength(body)).toBeLessThan(ANSWER_BODY_BYTES);
    const response = await answerCall(deps, longAnswer());
    expect(response.statusCode).toBe(200);
    // As kept: whole, and within the 1 MB the bucket's reader takes.
    const pending = bucket.kept.get(pendingKey(RUN))!.body;
    expect(Buffer.byteLength(pending)).toBeLessThan(1_000_000);
    expect((JSON.parse(pending) as { record: AnswerRecord }).record.answer).toEqual(longAnswer().answer);
    const read = await http(workerCall("GET", `/runs/answer?ask=${ASK_ID}`), deps);
    expect((bodyOf<{ answer: AnswerRecord }>(read).answer.answer)).toEqual(longAnswer().answer);
    // The ticket's ledger holds each answer's start, marked cut; the whole is kept beside it, for later runs.
    const ledger = bucket.get(ledgerKey("ENG-42")) as { entries: { cut?: true; answer: { answers: { own: string }[] } }[] };
    expect(ledger.entries[0]!.cut).toBe(true);
    expect(ledger.entries[0]!.answer.answers.every((one) => one.own.length <= 1_000)).toBe(true);
    expect((bucket.get(wholeAnswerKey("ENG-42", ASK_ID)) as AnswerRecord).answer).toEqual(longAnswer().answer);
    // The page gets the whole on Show all.
    expect(bodyOf<SessionSaid>(await said(deps, `ask=${ASK_ID}`))).toMatchObject({ kind: "answer", record: { answer: longAnswer().answer } });
    expect((await said(deps, "ask=a0000000000ff")).statusCode).toBe(404);
    expect((await said(deps, "ask=nope")).statusCode).toBe(400);
  });

  it("refuse an answer past its limit with words that say so, and a body past the route's size", async () => {
    const { deps } = await asking({ questions: QUESTIONS_4 });
    const over = await answerCall(deps, longAnswer(`${LONG}x`));
    expect(over.statusCode).toBe(400);
    expect(bodyOf(over)).toEqual({ error: "Question 1's answer is too long: at most 50,000 characters." });
    const huge = await http(asApp("POST", `/api/runs/${RUN}/answer`, " ".repeat(ANSWER_BODY_BYTES + 1)), deps);
    expect(huge.statusCode).toBe(413);
  });

  it("keep a long message's start in the list and its whole apart, and give the worker the whole", async () => {
    const { deps, bucket } = await asking();
    expect(bodyOf(await messageCall(deps, LONG))).toEqual({ ok: true, seq: 1 });
    const listed = bucket.get(messagesKey(RUN)) as { text: string; whole?: string; chars?: number }[];
    expect(listed[0]!.text.length).toBeLessThanOrEqual(1_500);
    expect(listed[0]).toMatchObject({ whole: expect.stringMatching(/^m[0-9a-f]{16}$/), chars: ASK_LIMITS.message });
    const read = bodyOf<{ messages: SessionMessage[] }>(await http(workerCall("GET", "/runs/messages?after=0"), deps));
    expect(read.messages).toEqual([{ seq: 1, text: LONG, by: "octo-cat", at: new Date(NOW).toISOString() }]);
    expect(bodyOf<SessionSaid>(await said(deps, "message=1"))).toMatchObject({ kind: "message", message: { text: LONG } });
    expect((await said(deps, "message=2")).statusCode).toBe(404);
    // 200 such messages keep the list under the bucket reader's 1 MB.
    const one = JSON.stringify({ ...listed[0], seq: 199, note: "0123456789abcdef" });
    expect(Buffer.byteLength(one) * MAX_MESSAGES).toBeLessThan(1_000_000);
  });

  it("give the worker as many whole messages as fit one answer, and the rest on its next read", async () => {
    const { deps } = await asking();
    for (let i = 0; i < 16; i++) expect((await messageCall(deps, LONG)).statusCode).toBe(200);
    const first = bodyOf<{ messages: SessionMessage[] }>(await http(workerCall("GET", "/runs/messages?after=0"), deps)).messages;
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThan(16);
    expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(MESSAGES_READ_BYTES + 200_000);
    const rest = bodyOf<{ messages: SessionMessage[] }>(await http(workerCall("GET", `/runs/messages?after=${first.at(-1)!.seq}`), deps)).messages;
    expect(rest[0]!.seq).toBe(first.length + 1);
    expect(rest.every((message) => message.text === LONG)).toBe(true);
  });

  it("keep a list the bucket's reader takes, whatever the most messages are made of", async () => {
    const { deps, bucket } = await asking();
    // Control characters, which JSON writes as six bytes each, are dropped where a message is checked.
    expect(bodyOf(await messageCall(deps, `Hi\u0001\u0007 there\nand\ttabs`))).toEqual({ ok: true, seq: 1 });
    expect((bucket.get(messagesKey(RUN)) as SessionMessage[])[0]!.text).toBe("Hi there\nand\ttabs");
    expect((await messageCall(deps, "\u0001".repeat(10))).statusCode).toBe(400);
    // The worst the list may be handed, past the route's check: each kept apart once it would take more than its share.
    const worst = ["\u0001".repeat(1_500), "\ud800".repeat(1_500), '"'.repeat(1_500), "語".repeat(1_500), "\\".repeat(1_500), LONG];
    for (let i = 1; i < MAX_MESSAGES; i++) {
      expect(await appendMessage(bucket.objects, RUN, worst[i % worst.length]!, "a".repeat(39), () => NOW)).toEqual({ ok: true, seq: i + 1 });
    }
    expect(Buffer.byteLength(bucket.kept.get(messagesKey(RUN))!.body)).toBeLessThan(1_000_000);
    let read: SessionMessage[] = [];
    while (read.length < MAX_MESSAGES) {
      const next = await readMessages(bucket.objects, RUN, read.at(-1)?.seq ?? 0);
      expect(next.length).toBeGreaterThan(0);
      read = [...read, ...next];
    }
    expect(read.map((one) => one.seq)).toEqual(Array.from({ length: MAX_MESSAGES }, (_, i) => i + 1));
    expect(read[4]!.text).toBe("\\".repeat(1_500));
  });

  it("write no message apart once the session has all it takes", async () => {
    const { deps, bucket } = await asking();
    bucket.set(
      messagesKey(RUN),
      Array.from({ length: MAX_MESSAGES }, (_, i) => ({ seq: i + 1, text: "hi", by: "octo-cat", at: new Date(NOW).toISOString() })),
    );
    for (let i = 0; i < 3; i++) expect((await messageCall(deps, LONG)).statusCode).toBe(400);
    expect([...bucket.kept.keys()].filter((key) => key.includes("/messages/"))).toEqual([]);
  });

  it("keep a taken answer's whole before the worker's next ask is written over it", async () => {
    const { deps, bucket } = await asking({ questions: QUESTIONS_4 });
    let down = true;
    bucket.meddle = async (key) => {
      if (down && key === answerKey(RUN, ASK_ID)) throw new Error("S3 is down");
    };
    expect((await answerCall(deps, longAnswer())).statusCode).toBe(200);
    expect(bucket.kept.has(answerKey(RUN, ASK_ID))).toBe(false);
    const NEXT = "a00000000000f";
    // Its record still cannot be written: the next ask is not opened, and the worker sends it again.
    const refused = await http(workerCall("POST", "/runs/ask", askBody({ askId: NEXT })), deps);
    expect(refused.statusCode).toBe(502);
    expect(bucket.get(pendingKey(RUN))).toMatchObject({ answered: ASK_ID });
    down = false;
    expect((await http(workerCall("POST", "/runs/ask", askBody({ askId: NEXT })), deps)).statusCode).toBe(200);
    expect(bucket.get(pendingKey(RUN))).toMatchObject({ askId: NEXT });
    // Show all finds the whole, and the worker the answer.
    expect(bodyOf<SessionSaid>(await said(deps, `ask=${ASK_ID}`))).toMatchObject({ kind: "answer", record: { answer: longAnswer().answer } });
    // One already kept is never written over.
    const kept = bucket.kept.get(answerKey(RUN, ASK_ID))!;
    expect((await answerCall(deps, { askId: NEXT, answer: { kind: "questions", answers: [{ picked: ["Acme"] }] } })).statusCode).toBe(200);
    expect((await http(workerCall("POST", "/runs/ask", askBody({ askId: "a00000000000e" })), deps)).statusCode).toBe(200);
    expect(bucket.kept.get(answerKey(RUN, ASK_ID))).toBe(kept);
    expect(bucket.get(answerKey(RUN, NEXT))).toMatchObject({ askId: NEXT, answer: { answers: [{ picked: ["Acme"] }] } });
  });

  it("are held to what the waiting worker reads, as its ask says, and to today's when it says nothing", async () => {
    const reads = { own: 1_000, feedback: 1_500, answerBytes: 3_000 };
    const { deps, bucket } = await asking({ questions: QUESTIONS_4, reads });
    expect(bucket.get(pendingKey(RUN))).toMatchObject({ reads });
    const over = await answerCall(deps, longAnswer("x".repeat(1_001)));
    expect(over.statusCode).toBe(400);
    expect(bodyOf(over)).toEqual({
      error: "Question 1's answer is too long: this run can read at most 1,000 characters. Make it shorter, or send it once the run has paused with its question.",
    });
    const bytes = await answerCall(deps, longAnswer("語".repeat(1_000)));
    expect(bodyOf(bytes)).toEqual({ error: "The answer is more than this run can read. Make it shorter, or send it once the run has paused with its question." });
    expect(bucket.get(pendingKey(RUN))).toMatchObject({ askId: ASK_ID });
    expect((await answerCall(deps, longAnswer("x".repeat(500)))).statusCode).toBe(200);

    // A worker that says nothing reads by the limits of the day workers began to say it, written as numbers.
    expect(UNSAID_READS).toEqual({ own: 50_000, feedback: 50_000, answerBytes: 700_000 });
    const quiet = await asking({ questions: QUESTIONS_4 });
    expect(quiet.bucket.get(pendingKey(RUN))).not.toHaveProperty("reads");
    expect((await answerCall(quiet.deps, longAnswer())).statusCode).toBe(200);
    // Limits that are not limits are not kept.
    const odd = await asking({ reads: { own: -1, feedback: "lots", answerBytes: 1 } });
    expect(odd.bucket.get(pendingKey(RUN))).not.toHaveProperty("reads");
    expect(OWN_READS.own).toBe(ASK_LIMITS.own);
  });

  it("are held to this build's limits once the question was left for later and its run is over", async () => {
    const made = await asking({ questions: QUESTIONS_4, reads: { own: 1_000, feedback: 1_500, answerBytes: 3_000 } });
    expect(bodyOf(await http(workerCall("POST", "/runs/ask/close", { askId: ASK_ID, park: true }), made.deps))).toEqual({ ok: true, closed: true });
    made.world.recentTasks = [listed({ lastStatus: "STOPPED" })];
    const restart: Restart = async () => ({ statusCode: 200, headers: {}, body: "{}" });
    const taken = await answerRun(
      {
        request: {} as Parameters<typeof answerRun>[0]["request"],
        params: { id: RUN },
        query: new URLSearchParams(),
        body: longAnswer(),
        who: { v: 1, ...ADMIN, exp: NOW / 1000 + 3600, role: "admin" },
        deps: made.deps,
        web: { origin: ORIGIN, adminIds: [4242] },
      },
      restart,
    );
    expect(bodyOf(taken)).toEqual({ ok: true, resumes: true });
  });

  it("go into the ticket within a post's size, saying where they were shortened", () => {
    const ask = { askId: ASK_ID, kind: "questions" as const, questions: QUESTIONS_4 };
    const record = { v: 1 as const, askId: ASK_ID, answer: longAnswer().answer as AnswerRecord["answer"], by: "octo-cat", at: new Date(NOW).toISOString() };
    const pending = { ...ask, v: 1 as const, runId: RUN, askedAt: record.at, waitUntil: record.at };
    const text = parkedAnswerText({ ask: pending, record });
    expect(text.length).toBeLessThanOrEqual(THREAD_POST_MAX);
    expect(text.startsWith("Which field is part 1?: 語語語")).toBe(true);
    expect(text.endsWith("is on the run's page in Autopilot, and the run it starts is given all of it.)")).toBe(true);
    const short = { ...record, answer: { kind: "questions" as const, answers: QUESTIONS_4.map(() => ({ picked: ["This one"] })) } };
    expect(parkedAnswerText({ ask: pending, record: short })).not.toContain("Shortened");
  });
});
