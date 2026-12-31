/**
 * What a run shows on its live screen, as it happens.
 *
 * The worker prints one event per line on its standard output, as JSON. ECS hands that
 * output to CloudWatch Logs, one stream per task. The control function reads the stream back
 * and gives the web app the lines that are events, checked here: anything else the task
 * printed is left out. The web app asks again every two seconds and stops at `end`.
 *
 * The worker builds every event itself, from what Claude Code and its own steps report. It
 * never copies a line it was given, and it takes its own credentials out of every field
 * before it prints.
 *
 * Browser-safe: it imports only ask.ts, screenshots.ts, usage.ts and skill-events.ts, which are
 * browser-safe too, so the web app may use it.
 */

import { ASK_ID, LOGIN, SKILL_NAME, readAsk, type Ask } from "./ask";
import { readScreenshots, type Screenshot } from "./screenshots";
import { readSessionUsage, type SessionUsage } from "./usage";
import { fitReviewCard, readReviewCard, readSkillLine, type ReviewCard, type SkillLine } from "./skill-events";

/** The phases of a run, in order. An event's `phase` is an index into this list. */
export const PHASES = [
  "Intake",
  "Clarify",
  "Plan review",
  "Implement",
  "CI checks",
  "Code review",
  "Merge",
] as const;
export type PhaseName = (typeof PHASES)[number];

/**
 * - `read`: a file was read, or an MCP server was asked something. What came back is never shown.
 * - `search`: a search of the code or the web.
 * - `edit`: a file was changed. Its name and line counts only, never its content.
 * - `run`: a command, or one of the worker's own steps (clone, push, pull request, checks).
 * - `note`: what Claude Code said between steps.
 * - `gate`: questions for a person, or ready to merge.
 * - `review`: Codex on the plan (phase 2) or on the pull request (phase 5).
 * - `plan`: the agent's checklist, whole, each time it changes.
 * - `end`: the last event of a run.
 */
export const EVENT_KINDS = [
  "read",
  "search",
  "edit",
  "run",
  "note",
  "gate",
  "review",
  "plan",
  "end",
  // A session's question or plan for the person (`ask`), the person's answer (`answer`, with
  // `askId`), and a message the person wrote to Claude (`message`). See ask.ts.
  "ask",
  "answer",
  "message",
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export const PLAN_ITEM_STATUSES = ["todo", "active", "done"] as const;
export type PlanItemStatus = (typeof PLAN_ITEM_STATUSES)[number];

export const REVIEW_VERDICTS = ["approved", "changes", "blocked"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export const END_STATUSES = ["done", "needs_input", "failed", "cancelled"] as const;

/**
 * Which moment of a run's steps an event is, for Insights (insights-steps.ts folds a run's events
 * into who had the ball). The worker sets it on the events that start or end a stretch it cannot
 * be told from by the event's kind alone. Older workers leave it out: their events are told by
 * their titles (insights-steps.ts, PAST_TITLES).
 * - `codex_start`: Codex was asked to review the plan or the pull request. A `review` event, or a
 *   `codex_none`, ends it.
 * - `checks_start`: the run waits for the checks on its pull request; `checks_pass`, `checks_fail`
 *   and `checks_end` (no checks, could not be read, no time left) end the wait.
 * - `check_fix`: a fix of failed checks was pushed, and the run waits for the checks again.
 * - `checks_left`, `tests_left`: failed checks or tests the run did not fix.
 * - `tests_fail`, `tests_pass`: the repository's tests on the change, before the pull request.
 * - `limit_start`, `limit_end`: a wait on the Claude plan's usage limit.
 * - `pr_opened`: the run opened its pull request.
 */
export const STEP_TAGS = [
  "codex_start",
  "codex_none",
  "checks_start",
  "check_fix",
  "checks_pass",
  "checks_fail",
  "checks_end",
  "checks_left",
  "tests_fail",
  "tests_pass",
  "tests_left",
  "limit_start",
  "limit_end",
  "pr_opened",
] as const;
export type StepTag = (typeof STEP_TAGS)[number];
export type EndStatus = (typeof END_STATUSES)[number];

/**
 * Figma, in what a coding run works from:
 * - `design`: the ticket links a design, and the run can open it through its Figma server.
 * - `unreachable`: the ticket links a design, but the run has no Figma server to open it with.
 * - `none`: the ticket links no design.
 * - `not_ui`: the repository has no screens (the backend), so no design is needed.
 */
export const FIGMA_SOURCES = ["design", "unreachable", "none", "not_ui"] as const;
export type FigmaSource = (typeof FIGMA_SOURCES)[number];

/**
 * What a coding run works from, as it starts: what it was given to read besides the code.
 * The live run screen's Working from shows it.
 */
export interface RunSources {
  /**
   * Answers to Claude's earlier questions that the ticket's description holds, counted by the
   * heading the web app writes over each (see answersIn). Anyone who edits the description can
   * write that heading too, so this says what the run read, not who wrote it.
   */
  answers: number;
  /**
   * Comments on the ticket the run reads. A run reads the ticket's title and description, not
   * its comments; one that adds to its pull request also reads the changes asked for since.
   */
  comments: number;
  /** The repository's rules file, which the run is told to read first. Null: it has none. */
  rules: string | null;
  figma: FigmaSource;
}

export const EVENT_VERSION = 1;

/** The most a field may hold, in characters. */
export const EVENT_LIMITS = {
  title: 160,
  meta: 60,
  note: 1_500,
  /** The command and the last lines of its output. */
  code: 4_096,
  doing: 100,
  file: 300,
  pr: 300,
  items: 40,
  item: 160,
  /** The files of a collected change: as many as a change may touch (MAX_CHANGED_FILES). */
  files: 60,
} as const;

/** The most one printed line may take, in bytes. */
export const EVENT_LINE_BYTES = 16_384;

/** A run's id: 12 hex digits, as everywhere else. */
const RUN_ID = /^[0-9a-f]{12}$/;
/** Where a pull request lives. Nothing else is ever offered as a link. */
const PULL_URL = /^https:\/\/github\.com\/[\w.-]{1,100}\/[\w.-]{1,100}\/pull\/\d{1,9}$/;
/** A Linear ticket's key. */
const TICKET_KEY = /^[A-Z][A-Z0-9]{0,9}-\d{1,6}$/;
/** A repository on GitHub, as owner/name. */
const REPO_NAME = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
/** A branch, in characters that are safe to show anywhere. Autopilot's own branches fit. */
const BRANCH_NAME = /^[\w./-]{1,200}$/;
/** A command's id within a run: see RunEvent.call. */
const CALL_ID = /^c[0-9]{1,9}$/;
/** A rules file's path in the repository: up to three plain segments, such as "CLAUDE.md". */
const isRulesFile = (value: string) => {
  const segments = value.split("/");
  return segments.length <= 3 && segments.every((part) => /^[\w.-]{1,60}$/.test(part) && part !== "." && part !== "..");
};

export interface PlanItem {
  text: string;
  status: PlanItemStatus;
}

/** A file of the change a run collected, with the lines git counts it adds and removes. */
export interface ChangedFile {
  /** The path, relative to the repository. */
  file: string;
  /** Left out for a file git does not count in lines, such as an image. */
  add?: number;
  del?: number;
}

export interface RunEvent {
  v: typeof EVENT_VERSION;
  /** Counts from 1 within a task. A gap means a line was lost on the way. */
  seq: number;
  /** ISO 8601 */
  ts: string;
  runId: string;
  /** An index into PHASES. */
  phase: number;
  kind: EventKind;
  title: string;
  /** A few words beside the title: "failed", "+12 −3", "3.2 s". */
  meta?: string;
  note?: string;
  /** The command and the last lines of its output, credentials removed. */
  code?: string;
  /** For `edit`: the path, relative to the repository. */
  file?: string;
  add?: number;
  del?: number;
  /** Something went wrong: a failed command, a refused review. */
  bad?: boolean;
  /** What the run is doing now, in plain words. The now bar shows the latest. May be empty. */
  doing: string;
  /** For `plan`: the whole checklist. */
  items?: PlanItem[];
  /** For `review`. */
  verdict?: ReviewVerdict;
  /** For `review`: which round, from 1. */
  round?: number;
  /** For `end`. */
  status?: EndStatus;
  /** For `end`: the pull request the run opened or added to. */
  pr?: string;
  /**
   * For an `end` that is done: whether a stop or the run's time limit came after its pull request
   * opened, before it finished the phase it was in (the wait for the checks, Codex's review). The
   * pull request stands. A stop that comes once the run's last step is over cuts nothing short.
   * Older workers leave it out.
   */
  cutShort?: boolean;
  /**
   * A command shown while it runs is printed twice, when it starts and when it ends. Both carry
   * this id, the same within the run, so the screen joins them even when two commands of the
   * same name run at once.
   */
  call?: string;
  /**
   * A command the worker ran itself, not Claude Code: Autopilot's own run of the repository's
   * tests (the worker's steps/tests.ts). No command in Claude Code's transcript is this one,
   * however alike they read.
   */
  worker?: boolean;
  /** For `end` of a draft task: true when the ticket draft is ready to read. */
  draft?: boolean;
  /** An `ask` event's question or plan. */
  ask?: Ask;
  /** The ask an `answer` event answers. */
  askId?: string;
  /** Who answered, or wrote the message: a GitHub login. */
  by?: string;
  /**
   * On an `answer` event: Autopilot gave the answer by itself, by a switch in Settings, Runs, and
   * no person did (`by` is ask.ts's AUTO_BY). Never shown or counted as a person's. Left out of a
   * person's, and by a worker from before the switches.
   */
  auto?: true;
  /**
   * On an `answer` or `message` whose words were longer than the note shows: how many characters
   * the person wrote in all. The note is their start; the page offers the whole from the bucket.
   */
  whole?: number;
  /** On a `message` event: the message's number in the session (SessionMessage.seq), by which a page asks for its whole. */
  msg?: number;
  /** The skill Claude Code is using, on the event that says so. */
  skill?: string;
  /**
   * What the run works on, for the screens that list runs: the ticket's key, such as "ENG-616".
   * A run's first event and its end carry the names. Older runs name nothing: a reader must do
   * without them.
   */
  ticket?: string;
  /** The repository, as owner/name. A planning run, which reads several, names none. */
  repo?: string;
  /** The branch the run works on. A planning run has none. */
  branch?: string;
  /** What a coding run works from: on the event that says it cloned the repository. */
  from?: RunSources;
  /**
   * On the event that collects the run's change: every file it touches, as it would be pushed,
   * whatever changed them (Claude Code's edits, or a command it ran). The run's edits alone
   * miss a file written by a command.
   */
  files?: ChangedFile[];
  /**
   * On the event that says the run's screenshots were saved: each picture it uploaded, by its
   * number, with its page and width. The live run page shows them (see screenshots.ts).
   */
  shots?: Screenshot[];
  /**
   * On the event a Claude Code session's end gives: what it used (core's usage.ts). The run's
   * page adds these up while the run goes. The stream does not show the event.
   */
  used?: SessionUsage;
  /**
   * On the `run` event that says which skill the run uses (phase 0): the skill, whose it is, and
   * who holds each role (skill-events.ts). The run page's line on the skill shows it.
   */
  skillLine?: SkillLine;
  /**
   * On a `review` event: the review, by role, reviewer and rubric, with its findings. On the
   * `note` event that settles a code review: every finding with what became of it (`settled`).
   */
  reviewCard?: ReviewCard;
  /** Which moment of the run's steps this is, for Insights: see STEP_TAGS. */
  step?: StepTag;
}

/** What a run works on, as its events name it. */
export type RunNames = Pick<RunEvent, "ticket" | "repo" | "branch">;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const among = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (list as readonly string[]).includes(value);

const counted = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;

/** A string of at most `max` characters, or nothing at all. False when it is something else. */
function text(value: unknown, max: number): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.length <= max);
}

/**
 * The names a value gives that are well formed. A bad one is left out, never the whole event:
 * an end must reach the screen whatever it names.
 */
export function runNames(value: { ticket?: unknown; repo?: unknown; branch?: unknown }): RunNames {
  const names: RunNames = {};
  if (typeof value.ticket === "string" && TICKET_KEY.test(value.ticket)) names.ticket = value.ticket;
  if (typeof value.repo === "string" && REPO_NAME.test(value.repo)) names.repo = value.repo;
  if (typeof value.branch === "string" && BRANCH_NAME.test(value.branch)) names.branch = value.branch;
  return names;
}

/**
 * What a run works from, when the value is well formed. Otherwise nothing: the event stands
 * without it, as the screen can do without. The counts have no ceiling but a safe integer's:
 * the description they are counted in is anyone's to fill, and an account the worker gave is
 * never refused for being large.
 */
export function runSources(value: unknown): RunSources | undefined {
  if (!isRecord(value)) return undefined;
  const { answers, comments, rules, figma } = value;
  if (!counted(answers, Number.MAX_SAFE_INTEGER) || !counted(comments, Number.MAX_SAFE_INTEGER)) return undefined;
  if (rules !== null && (typeof rules !== "string" || !isRulesFile(rules))) return undefined;
  if (!among(FIGMA_SOURCES, figma)) return undefined;
  return { answers, comments, rules, figma };
}

/**
 * The files of a collected change, when the list is well formed. Otherwise nothing: the event
 * stands without it, and the screen goes by the run's edits as before.
 */
export function changedFiles(value: unknown): ChangedFile[] | undefined {
  if (!Array.isArray(value) || value.length > EVENT_LIMITS.files) return undefined;
  const files: ChangedFile[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return undefined;
    const { file, add, del } = entry;
    if (typeof file !== "string" || file === "" || file.length > EVENT_LIMITS.file) return undefined;
    if (add !== undefined && !counted(add, 10_000_000)) return undefined;
    if (del !== undefined && !counted(del, 10_000_000)) return undefined;
    files.push({ file, ...(add === undefined ? {} : { add }), ...(del === undefined ? {} : { del }) });
  }
  return files;
}

/**
 * The event a value is, checked field by field, or null when it is not one. Fields this
 * version does not know are dropped, not refused, so a newer worker does not blank the screen.
 * A name that is not well formed is dropped too: see runNames.
 */
export function readRunEvent(value: unknown): RunEvent | null {
  if (!isRecord(value) || value.v !== EVENT_VERSION) return null;
  const { seq, ts, runId, phase, kind, title, doing } = value;
  if (!counted(seq, Number.MAX_SAFE_INTEGER) || seq < 1) return null;
  if (typeof ts !== "string" || ts.length > 40 || Number.isNaN(Date.parse(ts))) return null;
  if (typeof runId !== "string" || !RUN_ID.test(runId)) return null;
  if (!counted(phase, PHASES.length - 1)) return null;
  if (!among(EVENT_KINDS, kind)) return null;
  if (typeof title !== "string" || title.length > EVENT_LIMITS.title) return null;
  if (typeof doing !== "string" || doing.length > EVENT_LIMITS.doing) return null;

  const { meta, note, code, file, add, del, bad, items, verdict, round, status, pr, draft } = value;
  if (!text(meta, EVENT_LIMITS.meta) || !text(note, EVENT_LIMITS.note)) return null;
  if (!text(code, EVENT_LIMITS.code) || !text(file, EVENT_LIMITS.file)) return null;
  if (add !== undefined && !counted(add, 10_000_000)) return null;
  if (del !== undefined && !counted(del, 10_000_000)) return null;
  if (bad !== undefined && typeof bad !== "boolean") return null;
  if (draft !== undefined && typeof draft !== "boolean") return null;
  if (round !== undefined && (!counted(round, 99) || round < 1)) return null;
  if (verdict !== undefined && !among(REVIEW_VERDICTS, verdict)) return null;
  if (status !== undefined && !among(END_STATUSES, status)) return null;
  if (pr !== undefined && (typeof pr !== "string" || pr.length > EVENT_LIMITS.pr || !PULL_URL.test(pr))) {
    return null;
  }
  let plan: PlanItem[] | undefined;
  if (items !== undefined) {
    if (!Array.isArray(items) || items.length > EVENT_LIMITS.items) return null;
    plan = [];
    for (const item of items) {
      if (!isRecord(item) || !among(PLAN_ITEM_STATUSES, item.status)) return null;
      if (typeof item.text !== "string" || item.text.length > EVENT_LIMITS.item) return null;
      plan.push({ text: item.text, status: item.status });
    }
  }
  // What each kind must carry.
  if (kind === "plan" && plan === undefined) return null;
  if (kind === "review" && verdict === undefined) return null;
  if (kind === "end" && status === undefined) return null;

  const event: RunEvent = { v: EVENT_VERSION, seq, ts, runId, phase, kind, title, doing };
  if (meta !== undefined) event.meta = meta;
  if (note !== undefined) event.note = note;
  if (code !== undefined) event.code = code;
  if (file !== undefined) event.file = file;
  if (add !== undefined) event.add = add;
  if (del !== undefined) event.del = del;
  if (bad !== undefined) event.bad = bad;
  if (plan !== undefined) event.items = plan;
  if (verdict !== undefined) event.verdict = verdict;
  if (round !== undefined) event.round = round;
  if (status !== undefined) event.status = status;
  if (pr !== undefined) event.pr = pr;
  if (draft !== undefined) event.draft = draft;
  Object.assign(event, runNames(value));
  const from = runSources(value.from);
  if (from !== undefined) event.from = from;
  const files = changedFiles(value.files);
  if (files !== undefined) event.files = files;
  const shots = readScreenshots(value.shots);
  if (shots !== undefined) event.shots = shots;
  const used = readSessionUsage(value.used);
  if (used !== null) event.used = used;
  const skillLine = readSkillLine(value.skillLine);
  if (skillLine !== undefined) event.skillLine = skillLine;
  const reviewCard = readReviewCard(value.reviewCard);
  if (reviewCard !== undefined) event.reviewCard = reviewCard;
  // Each is only shown: one that is not well formed is dropped, and the event stands.
  if (kind === "end" && typeof value.cutShort === "boolean") event.cutShort = value.cutShort;
  if (typeof value.call === "string" && CALL_ID.test(value.call)) event.call = value.call;
  if (value.worker === true) event.worker = true;
  if (among(STEP_TAGS, value.step)) event.step = value.step;
  if (kind === "ask") {
    const ask = readAsk(value.ask);
    if (ask === null) return null;
    event.ask = ask;
  }
  if (kind === "answer") {
    if (typeof value.askId !== "string" || !ASK_ID.test(value.askId)) return null;
    event.askId = value.askId;
  }
  // A person's words: who said them, and what they said, or the event is not one.
  if (kind === "answer" || kind === "message") {
    if (typeof value.by !== "string" || !LOGIN.test(value.by)) return null;
    if (note === undefined || note.trim() === "") return null;
    if (counted(value.whole, 10_000_000) && value.whole > 0) event.whole = value.whole;
    if (kind === "message" && counted(value.msg, 999_999_999) && value.msg > 0) event.msg = value.msg;
    if (kind === "answer" && value.auto === true) event.auto = true;
  }
  if (typeof value.by === "string" && LOGIN.test(value.by)) event.by = value.by;
  if (typeof value.skill === "string" && SKILL_NAME.test(value.skill)) event.skill = value.skill;
  return event;
}

/** The event one printed line holds, or null when the line is not an event. */
export function parseRunEventLine(line: string): RunEvent | null {
  // A cheap test first: most of what a task prints is not an event.
  if (!line.startsWith('{"v":') || line.length > EVENT_LINE_BYTES) return null;
  if (new TextEncoder().encode(line).length > EVENT_LINE_BYTES) return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  return readRunEvent(value);
}

const cut = (value: string, max: number) =>
  value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`;

/** The end of a text: a command's output matters most where it stops. */
const cutStart = (value: string, max: number) =>
  value.length <= max ? value : `…${value.slice(value.length - max + 1)}`;

/**
 * An event cut down to the limits, for the worker to print. A field that is too long loses its
 * end, but for `code`, which loses its start. The plan keeps its first items.
 */
export function fitRunEvent(event: RunEvent): RunEvent {
  const fitted: RunEvent = {
    ...event,
    title: cut(event.title, EVENT_LIMITS.title),
    doing: cut(event.doing, EVENT_LIMITS.doing),
  };
  if (event.meta !== undefined) fitted.meta = cut(event.meta, EVENT_LIMITS.meta);
  if (event.note !== undefined) fitted.note = cut(event.note, EVENT_LIMITS.note);
  if (event.code !== undefined) fitted.code = cutStart(event.code, EVENT_LIMITS.code);
  if (event.file !== undefined) fitted.file = cutStart(event.file, EVENT_LIMITS.file);
  if (event.items !== undefined) {
    fitted.items = event.items
      .slice(0, EVENT_LIMITS.items)
      .map((item) => ({ text: cut(item.text, EVENT_LIMITS.item), status: item.status }));
  }
  // The list says every file of the change, each by its whole path, or it is left out: a part of
  // it would mislead, and two long paths cut to the same end would read as one file.
  if (event.files !== undefined) {
    const fits = event.files.length <= EVENT_LIMITS.files && event.files.every((change) => change.file.length <= EVENT_LIMITS.file);
    if (!fits) delete fitted.files;
  }
  // The same for the screenshots: the list as it was saved, or none.
  if (event.shots !== undefined && readScreenshots(event.shots) === undefined) delete fitted.shots;
  if (event.reviewCard !== undefined) fitted.reviewCard = fitReviewCard(event.reviewCard);
  return fitted;
}
