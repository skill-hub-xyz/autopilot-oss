import {
  COMMIT_SHA,
  GITHUB_LOGIN,
  MAX_PLAN_PARTS,
  repositories,
  TRIGGER_LABEL,
  cleanTail,
  isPlanClaims,
  redact,
  signInWithinReachLine,
  repoByKey,
  repoFullName,
  signPlanRecord,
  type ClaudeChoice,
  type PlanRecord,
  type RepoKey,
  type RunClaims,
  type RunResult,
  usageNoteLines,
  type SessionUsage,
} from "@autopilot/core";
import type { TaskState } from "@autopilot/connectors/aws";

/**
 * What Autopilot writes on the Linear ticket. The product doc gives no wording, only that
 * M0 "posts the link back to Linear" and that decisions are recorded as comments.
 *
 * Every note ends with a line that names its run. The notes are kept first in Autopilot's own
 * record of them, in its storage (own-notes.ts), and read back from there: a delivery whose run
 * is already named there has been handled, and a run it says has ended takes no more calls from
 * its worker. The same notes go to the ticket in Linear as a timeline for people, never read
 * back. Without a bucket or a volume there is no record, and Linear's notes are read instead.
 */

const RELABEL = `remove the \`${TRIGGER_LABEL}\` label and add it back`;

type RunState = "started" | "ended" | "did not start";

/** Plain words and no markdown, so the line reads back from Linear the way it was written. */
const runLine = (runId: string, state: RunState) => `Run ${runId} ${state}.`;

/**
 * True when a comment is Autopilot's note about this run, whatever it says.
 *
 * Only the note's own last line counts. What a worker reported sits inside a comment, and a
 * run that is merely named there has not been handled: a part's run has an id that can be
 * worked out ahead, so a planning agent could be talked into writing it.
 */
export function mentionsRun(comment: string, runId: string): boolean {
  return readNote(comment)?.runId === runId;
}

/**
 * Autopilot's note that a person started the ticket over from its page (features.ts): the next
 * run starts afresh on a new branch. It names no run, so no reader takes it for one.
 */
export function startOverComment(login: string): string {
  if (!GITHUB_LOGIN.test(login)) throw new Error("not a GitHub login");
  return `${NOTE_MARKER} will start this ticket over, as ${login} asked in Autopilot: the next run starts afresh on a new branch.`;
}

const START_OVER = /^\*\*Autopilot\*\* will start this ticket over, as ([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?) asked in Autopilot: the next run starts afresh on a new branch\.$/;

/** Who started the ticket over, when the comment is Autopilot's note that they did. Null for any other. */
export function startedOverBy(comment: string): string | null {
  return START_OVER.exec(comment.trim())?.[1] ?? null;
}

/**
 * The notes from the ticket's newest start over on, the note itself left out: every choice about
 * its next run reads these alone (the repository check and plan, the branch, a session or saved
 * work to go on from, a pull request to add to, the history handed over). All of them when it was
 * never started over. Whether a request was handled already, and the launch's token, read all.
 *
 * A note after it about a run named before it is left out too: a run that began before the start
 * over is over for the ticket, whatever comes of it later (an ending written when its task was
 * found stopped, a result that came late), so nothing of it is taken as the new run's.
 */
export function sinceStartOver(said: readonly string[]): readonly string[] {
  return afterStartOver(said, (body) => body) ?? said;
}

/** sinceStartOver, of anything with words: null when none of them is a start over. */
export function afterStartOver<T>(items: readonly T[], bodyOf: (item: T) => string): T[] | null {
  const at = items.findLastIndex((item) => startedOverBy(bodyOf(item)) !== null);
  if (at < 0) return null;
  const earlier = new Set(items.slice(0, at).flatMap((item) => readNote(bodyOf(item))?.runId ?? []));
  return items.slice(at + 1).filter((item) => !earlier.has(readNote(bodyOf(item))?.runId ?? ""));
}

/**
 * How many times the ticket was started over: its start-over notes, every one. Each press writes
 * one, and a note is never taken out of Autopilot's record, so the count only goes up. A launch
 * reads it with the ticket, and its run carries it (its token, and launch-count.ts).
 */
export function startOversIn(said: readonly string[]): number {
  return said.filter((body) => startedOverBy(body) !== null).length;
}

/**
 * True when the ticket was started over after one of these runs was named on it, or, given `read`,
 * more times than the run's launch had read when it read the ticket: that run began before the
 * start over, and is over for the ticket (sinceStartOver), whichever note landed first.
 */
export function startedOverSince(said: readonly string[], runs: readonly string[], read?: number): boolean {
  if (read !== undefined && startOversIn(said) > read) return true;
  const at = said.findLastIndex((body) => startedOverBy(body) !== null);
  return at > 0 && said.slice(0, at).some((body) => runs.includes(readNote(body)?.runId ?? ""));
}

/** True when a comment is Autopilot's note that this run is over, whoever said so. */
export function saysEnded(comment: string, runId: string): boolean {
  const note = readNote(comment);
  return note !== null && note.runId === runId && note.state === "ended";
}

/**
 * The two endings that are not a worker's own word: its task was found stopped, and nothing
 * had been reported. That is a conclusion drawn from outside, and it can be early. A result
 * that was on its way when the task was looked at still arrives.
 */
const FOUND_STOPPED: readonly NoteKind[] = ["worker_not_started", "worker_quiet"];

const isOwnResult = (note: Note) => note.state === "ended" && !FOUND_STOPPED.includes(note.kind);

/** True when a comment is the result this run's worker reported. */
export function saysReported(comment: string, runId: string): boolean {
  const note = readNote(comment);
  return note !== null && note.runId === runId && isOwnResult(note);
}

/**
 * True when the ticket has gone on since this run was said to be over: further down,
 * another run was started or came to its end. A note that something did not start changes
 * nothing on a ticket, so it does not count.
 */
export function goneOnSince(bodies: readonly string[], runId: string): boolean {
  let over = false;
  for (const body of bodies) {
    const note = readNote(body);
    if (!note) continue;
    if (note.runId === runId) over ||= note.state === "ended";
    else if (over && note.state !== "did not start") return true;
  }
  return false;
}

/**
 * A ticket's notes in the order given, oldest first: one for each comment, and null where a
 * comment is no note of Autopilot's or does not count.
 *
 * A note is written after what it reports, by whichever request got there, so two notes
 * about one run can land the wrong way round. Two kinds do not count:
 *
 * - A note that a run started, on a ticket that already says the run is over. A run that
 *   has ended stays ended.
 * - A note that a run's task was found stopped, on a ticket that has the worker's own
 *   result for that run, before it or after it. The worker's word stands.
 */
export function readNotes(bodies: readonly string[]): (Note | null)[] {
  const notes = bodies.map((body) => readNote(body));
  const reported = new Set<string>();
  for (const note of notes) if (note && isOwnResult(note)) reported.add(note.runId);

  const over = new Set<string>();
  return notes.map((note) => {
    if (!note) return null;
    if (note.state === "ended") {
      if (FOUND_STOPPED.includes(note.kind) && reported.has(note.runId)) return null;
      over.add(note.runId);
    } else if (note.state === "started" && over.has(note.runId)) {
      return null;
    }
    return note;
  });
}

/**
 * The run that ended last on the ticket. Null when no run of the ticket has ended.
 *
 * "Ended" is said only of a run that had a task: by the worker's own result, or by whoever
 * found the task stopped without one. A request that started nothing says "did not start",
 * and does not count here.
 *
 * A run ends once, with the first note that says so. A second note about the same end, which
 * can land late, moves nothing: the answer only ever goes forward.
 */
export function lastEndedRun(bodies: readonly string[]): string | null {
  const over = new Set<string>();
  let last: string | null = null;
  for (const body of bodies) {
    const note = readNote(body);
    if (note?.state !== "ended" || over.has(note.runId)) continue;
    over.add(note.runId);
    last = note.runId;
  }
  return last;
}

/** How every comment of Autopilot's begins. The web app finds its notes by this. */
export const NOTE_MARKER = "**Autopilot**";

/**
 * The first line of a post a person makes from the web app (postComment in features.ts): its
 * kind's head, then who. Never as Autopilot's notes begin: a run that carries on reads people's
 * comments and skips its notes.
 */
export const WEB_POST_HEAD = /^\*\*(Answer|Changes requested|Try again)\*\* by ([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?) from the web app[:.]$/;

/** Autopilot's own writing on a ticket: one of its notes, or a post from the web app. */
export function autopilotWrote(body: string): boolean {
  return body.startsWith(NOTE_MARKER) || WEB_POST_HEAD.test(body.replace(/\r\n?/g, "\n").split("\n")[0]?.trim() ?? "");
}

/** What a note says happened. One for each comment this file writes. */
export type NoteKind =
  | "started"
  /** A planning run began: the title names no repository. */
  | "plan_started"
  /** A planning run ended with a plan. The comment holds it. */
  | "planned"
  /** A planning run ended without one. */
  | "no_plan"
  /** A coding run began on one part of a plan. */
  | "part_started"
  | "pr_opened"
  | "no_changes"
  | "blocked"
  | "timed_out"
  | "failed"
  /** The worker was told to stop (Stop run, or ECS) before it had a pull request. */
  | "stopped"
  /**
   * AWS stopped the worker's task before it had a pull request, and the worker said so in its
   * result. The run starts again by itself, once (restart.ts). On a self-hosted install, the
   * install stopped it as it was stopped or upgraded (Note.by): it starts again however often.
   */
  | "interrupted"
  /**
   * The pull request the run was adding to was merged or closed on GitHub, outside Autopilot,
   * while the run worked: the run was stopped, or stopped itself, and pushed nothing more. It is
   * over, not stuck and not a failure: nothing starts it again, and nobody is asked for anything.
   */
  | "pull_over"
  | "worker_not_started"
  | "worker_quiet"
  | "already_running"
  /** A second request while every pull request of the plan is waiting to be merged. */
  | "plan_waiting"
  | "could_not_start"
  | "no_repo"
  | "not_installed"
  | "busy"
  | "branch_exists"
  | "late"
  /** Did not start, for a reason this reader does not know yet. */
  | "did_not_start";

export interface Note {
  runId: string;
  state: RunState;
  kind: NoteKind;
  /** With "pr_opened": the link as written. */
  prUrl?: string;
  /** With "part_started": which part of the plan, counted from 1, and of how many. */
  part?: number;
  of?: number;
  /** With "planned": the repositories of the plan, in its order. */
  repos?: RepoKey[];
  /** With "pull_over": whether the pull request was merged or closed. */
  over?: "merged" | "closed";
  /** With "interrupted": a self-hosted install stopped the worker as it was stopped or upgraded, not AWS. */
  by?: "install";
  /** The first line without the marker and without markdown, for showing as it is. */
  headline: string;
}

/** A run's line when a self-hosted install stopped its worker as it was stopped or upgraded (restart.ts), after the marker. */
const INSTALL_CUT = /^'s worker was stopped before it finished, when Autopilot was stopped or upgraded\./;

/** What each first line begins with after the marker, and what its last line must say. */
const OPENINGS: readonly [RegExp, NoteKind, RunState][] = [
  [/^ started on this ticket\./, "started", "started"],
  // The repository check (since 2026-12-16), and the planning run it replaced, whose notes tickets keep.
  [/^ is finding which repository this ticket needs\./, "plan_started", "started"],
  [/^ started planning this ticket\./, "plan_started", "started"],
  [/^ started on part [1-9]\d? of [1-9]\d? of this ticket\./, "part_started", "started"],
  [/^ picked [1-9]\d? repositor(?:y|ies) for this ticket: /, "planned", "ended"],
  [/^ planned this ticket in [1-9]\d? parts?: /, "planned", "ended"],
  [/^ asks which repository this ticket needs\./, "no_plan", "ended"],
  [/^ could not pick the repository for this ticket\./, "no_plan", "ended"],
  [/^ could not plan this ticket\./, "no_plan", "ended"],
  [/^ opened a pull request: /, "pr_opened", "ended"],
  [/^ added to its pull request: /, "pr_opened", "ended"],
  [/^ finished without changing any files\./, "no_changes", "ended"],
  [/^ ended without pushing anything\./, "blocked", "ended"],
  // A run that stopped with Claude's questions, its work saved or its question left open (2026-12-09).
  [/^ paused for your answers\./, "blocked", "ended"],
  // What the line said before 2026-12-08. Comments on tickets keep it.
  [/^ stopped before pushing anything\./, "blocked", "ended"],
  [/^ stopped this run at its time limit\./, "timed_out", "ended"],
  [/^ could not finish this run\./, "failed", "ended"],
  [/^ stopped this run before it finished\./, "stopped", "ended"],
  [/^'s worker was stopped by AWS before it finished\./, "interrupted", "ended"],
  [INSTALL_CUT, "interrupted", "ended"],
  [/^ stopped this run: its pull request was (?:merged|closed|merged or closed) on GitHub\./, "pull_over", "ended"],
  [/^'s worker task did not start/, "worker_not_started", "ended"],
  [/^'s worker stopped without reporting a result/, "worker_quiet", "ended"],
  [/^ is already working on this ticket\./, "already_running", "did not start"],
  [/^ could not start\./, "could_not_start", "did not start"],
  [/^ did not start: every part of this ticket's plan /, "plan_waiting", "did not start"],
  [/^ did not start: the title does not say which repository/, "no_repo", "did not start"],
  [/^ did not start: its GitHub App is not installed/, "not_installed", "did not start"],
  [/^ did not start: \d+ runs are in progress/, "busy", "did not start"],
  [/^ did not start: the branch /, "branch_exists", "did not start"],
  [/^ did not start: the request reached it /, "late", "did not start"],
  [/^ did not start: /, "did_not_start", "did not start"],
];

/**
 * Reads back a comment this file wrote. Null for anything else.
 *
 * Only the first line and the last line are read. Both are always Autopilot's own: what a
 * worker reported sits between them, quoted or in a code block, and can pass for neither.
 */
export function readNote(body: string): Note | null {
  const lines = body
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const first = lines[0];
  const last = lines[lines.length - 1];
  if (first === undefined || last === undefined || lines.length < 2) return null;
  if (!first.startsWith(NOTE_MARKER)) return null;
  const end = /^Run ([0-9a-f]{8,64}) (started|ended|did not start)\.$/.exec(last);
  if (!end) return null;
  const rest = first.slice(NOTE_MARKER.length);
  const opening = OPENINGS.find(([pattern]) => pattern.test(rest));
  if (!opening || opening[2] !== end[2]) return null;

  const note: Note = {
    runId: end[1]!,
    state: opening[2],
    kind: opening[1],
    headline: rest.replace(/^'s /, "").replace(/`/g, "").replace(/\s+/g, " ").trim().slice(0, 200),
  };
  if (note.kind === "pr_opened") {
    const link = /^ (?:opened a|added to its) pull request: (https:\/\/github\.com\/[^\s]+)$/.exec(rest);
    if (link) note.prUrl = link[1];
  }
  if (note.kind === "interrupted" && INSTALL_CUT.test(rest)) note.by = "install";
  if (note.kind === "pull_over") {
    const over = /pull request was (merged|closed) on GitHub\./.exec(rest)?.[1];
    if (over === "merged" || over === "closed") note.over = over;
  }
  if (note.kind === "part_started") {
    const numbers = /^ started on part ([1-9]\d?) of ([1-9]\d?) of this ticket\.$/.exec(rest);
    if (!numbers) return null;
    note.part = Number(numbers[1]);
    note.of = Number(numbers[2]);
    if (note.part > note.of || note.of > MAX_PLAN_PARTS) return null;
  }
  if (note.kind === "planned") {
    const named =
      /^ picked ([1-9]\d?) repositor(?:y|ies) for this ticket: ([a-z][a-z0-9-]*(?:, [a-z][a-z0-9-]*)*)\.$/.exec(rest) ??
      /^ planned this ticket in ([1-9]\d?) parts?: ([a-z][a-z0-9-]*(?:, [a-z][a-z0-9-]*)*)\.$/.exec(rest);
    const repos = named?.[2]!.split(", ").map((word) => repoByKey(word)?.key);
    if (!named || !repos || repos.length !== Number(named[1])) return null;
    if (repos.some((repo) => repo === undefined) || new Set(repos).size !== repos.length) return null;
    note.repos = repos as RepoKey[];
  }
  return note;
}

const notStarted = (runId: string, ...lines: string[]) =>
  [...lines, "", runLine(runId, "did not start")].join("\n");

/** Which part of a plan a comment is about. `part` counts from 1. */
export interface PartRef {
  part: number;
  of: number;
}

export function startedComment(input: {
  repo: string;
  branch: string;
  runId: string;
  /**
   * Left out when the note is written late: the run is under way, and the note that should
   * have said so at its start did not reach the ticket.
   */
  taskId?: string;
  /** Set when the run does one part of a plan. */
  part?: PartRef;
  /** The model and effort Claude Code was started with. */
  claude?: ClaudeChoice;
  /**
   * The skill picked is an imported one: its name is the outside world's word, and the ticket's
   * note never says it, only that an imported skill was picked.
   */
  skillImported?: boolean;
  /**
   * The run whose Claude Code session it picks up: that run stopped with Claude's questions, at
   * its time limit, or because it could not finish.
   */
  resumes?: string;
  /** The open pull request the run adds to, and the commit its branch was at when the run began. */
  addsTo?: { url: string; sha: string | null };
}): string {
  return [
    input.part
      ? `**Autopilot** started on part ${input.part.part} of ${input.part.of} of this ticket.`
      : "**Autopilot** started on this ticket.",
    "",
    `- Repository: \`${input.repo}\``,
    `- Branch: \`${input.branch}\``,
    ...modelLine(input.claude, input.skillImported),
    ...(input.addsTo === undefined ? [] : [addsToLine(input.addsTo.url, input.addsTo.sha)]),
    ...(input.resumes === undefined ? [] : [`- Picks up the session of run ${input.resumes}, where it stopped`]),
    ...(input.taskId === undefined ? [] : [`- ECS task: \`${input.taskId}\``]),
    "",
    input.taskId === undefined
      ? "This note is late. The one written when the run started did not reach the ticket."
      : "The result is posted here when the run ends, within the hour.",
    "",
    runLine(input.runId, "started"),
  ].join("\n");
}

/**
 * A start note's line naming the open pull request the run adds to, and where its branch stood
 * when the run began. The tick reads it back, to stop the run once that pull request is merged
 * or closed on GitHub; the ticket's page reads it to tell whether the run pushed anything.
 */
export const ADDS_LINE = /^- Adds to: (https:\/\/github\.com\/[\w.-]{1,100}\/[\w.-]{1,100}\/pull\/[1-9]\d{0,8})(?: at `([0-9a-f]{40})`)?$/m;
const addsToLine = (url: string, sha: string | null): string => `- Adds to: ${url}${sha ? ` at \`${sha}\`` : ""}`;

/** The open pull request a run's start note says it adds to, and the commit it began from. Null when it says none. */
export function addsToIn(body: string): { url: string; sha: string | null } | null {
  const found = ADDS_LINE.exec(body);
  return found ? { url: found[1]!, sha: found[2] ?? null } : null;
}

/**
 * A run's end, when the pull request it was adding to was merged or closed on GitHub, outside
 * Autopilot: the tick stopped it (tick.ts), or its worker found so before it pushed. `by` is who
 * merged it, when GitHub says.
 */
export function pullOverComment(runId: string, pull: { url: string; state: "merged" | "closed" | null; by: string | null }): string {
  return [
    `**Autopilot** stopped this run: its pull request was ${pull.state ?? "merged or closed"} on GitHub.`,
    "",
    `- Pull request: ${pull.url}`,
    ...(pull.state === "merged" && pull.by && GITHUB_LOGIN.test(pull.by) ? [`- Merged by: \`${pull.by}\``] : []),
    "",
    pull.state === "merged"
      ? "What the pull request held is in. This run was adding more to it, and pushed nothing after the merge."
      : pull.state === "closed"
        ? "The pull request was closed without merging. This run was adding to it, and pushed nothing after it was closed."
        : "This run was adding to it, and pushed nothing after that.",
    `If more is wanted, ${RELABEL}: the next run starts from the default branch, on a new branch, with a pull request of its own.`,
    "",
    runLine(runId, "ended"),
  ].join("\n");
}

/** Who merged the pull request, as a "pull_over" note names them. Null when it does not. */
export function mergedByIn(body: string): string | null {
  return /^- Merged by: `([A-Za-z0-9-]{1,39})`$/m.exec(body)?.[1] ?? null;
}

/** A start note's line naming the model and effort. The run page reads it back (web/runs/notes.ts). */
const modelLine = (claude: ClaudeChoice | undefined, skillImported = false): string[] =>
  claude
    ? [
        `- Model: \`${claude.model}\` at \`${claude.effort}\` effort`,
        ...(claude.skill ? [skillImported ? "- Skill: an imported skill, as picked when it was sent" : `- Skill: \`${claude.skill}\`, as picked when it was sent`] : []),
      ]
    : [];

export function planStartedComment(input: {
  runId: string;
  taskId: string;
  /** The repositories the planning run reads, as owner/name. */
  repos: readonly string[];
  /** The model and effort Claude Code was started with. */
  claude?: ClaudeChoice;
}): string {
  return [
    "**Autopilot** is finding which repository this ticket needs.",
    "",
    "The title names no repository, so a quick check looks over the code first: which repositories the ticket needs, and in which order. Nothing is changed while it checks.",
    "",
    `- Repositories looked at: ${input.repos.map((repo) => `\`${repo}\``).join(", ")}`,
    ...modelLine(input.claude),
    `- ECS task: \`${input.taskId}\``,
    "",
    "What it picked is posted here, usually within a few minutes, and the coding run starts.",
    "",
    runLine(input.runId, "started"),
  ].join("\n");
}

/**
 * The plan, twice: in words for people, and as the record Autopilot itself reads back. The
 * words are cleaned like any worker text. The record is not: it is one signed word, and a
 * coding run gets its part of the plan from there, exactly as the planning run wrote it.
 */
export function planComment(
  record: PlanRecord,
  key: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  const { parts, outside, summary } = record.plan;
  const lines = [planHead(record)];
  if (summary) lines.push("", ...quoted(plain(summary, 1_500, secrets)));
  parts.forEach((part, index) => {
    const target = repoByKey(part.repo);
    lines.push(
      "",
      `**Part ${index + 1} of ${parts.length}: \`${target ? repoFullName(target) : part.repo}\`**`,
      "",
      ...quoted(plain(part.task, 2_400, secrets)),
    );
    // What the ticket leaves open here: the part's coding run asks the person, with choices.
    if ((part.askAbout ?? []).length > 0) {
      lines.push(
        "",
        "Its coding run asks you about:",
        "",
        ...(part.askAbout ?? []).map((item) => `> - ${plain(item, 300, secrets).replace(/\n+/g, " ")}`),
      );
    }
  });
  if (outside.length > 0) {
    lines.push(
      "",
      "The ticket also needs the following. Autopilot does not do it:",
      "",
      ...outside.map((item) => `> - ${plain(item, 300, secrets).replace(/\n+/g, " ")}`),
    );
  }
  lines.push(
    "",
    planStartsLine(record),
    "",
    "Autopilot's own copy of this choice. Leave it as it is:",
    "",
    "```",
    ...wrapped(signPlanRecord(record, key), 96),
    "```",
    "",
    runLine(record.runId, "ended"),
  );
  return lines.join("\n");
}

/**
 * A plan's note as Linear is given it when it will not take the whole: what was picked, and where
 * the plan is. Autopilot's own record of its notes keeps the whole, and the plan goes ahead
 * (own-notes.ts). `reason` is where Linear's reason goes.
 */
export function planShortComment(record: PlanRecord, reason: string): string {
  return [
    planHead(record),
    "",
    ...quoted(`The plan was made, but Linear did not take the comment that holds it: the plan is in Autopilot, on the ticket's page.\n\n${reason}`),
    "",
    planStartsLine(record),
    "",
    runLine(record.runId, "ended"),
  ].join("\n");
}

function planHead(record: PlanRecord): string {
  const { parts } = record.plan;
  return `**Autopilot** picked ${parts.length} ${parts.length > 1 ? "repositories" : "repository"} for this ticket: ${parts.map((part) => part.repo).join(", ")}.`;
}

function planStartsLine(record: PlanRecord): string {
  return record.plan.parts.length > 1
    ? "Part 1's coding run starts now. Each part gets a pull request of its own, built on the parts before it. Merge them in this order."
    : "The coding run starts now. Its pull request is posted here.";
}

/**
 * A run's end note with what its Claude Code used (core's usage.ts): Autopilot's own lines, never
 * quoted, put before the note's last line, which stays the run's own. As it was for none.
 */
export function withUsage(comment: string, sessions: readonly SessionUsage[]): string {
  const lines = usageNoteLines(sessions);
  if (lines.length === 0) return comment;
  const all = comment.split("\n");
  const end = all.pop() ?? "";
  return [...all, ...lines, "", end].join("\n");
}

/**
 * The line that says Claude's sign-in was within reach of the run's commands, because the relay
 * that keeps it with the worker did not work (RunResult.claudeRelay), before the comment's last
 * line. Nothing when the relay was used, or the run did not say.
 */
export function withSignInWithinReach(comment: string, relay: RunResult["claudeRelay"], secrets: readonly (string | undefined)[]): string {
  if (relay === undefined || relay.used) return comment;
  const why = redact(relay.why ?? "", secrets.filter((one): one is string => typeof one === "string")).replace(/\s+/g, " ").trim() || "the worker did not say why";
  const all = comment.split("\n");
  const end = all.pop() ?? "";
  return [...all, signInWithinReachLine(why), "", end].join("\n");
}

/**
 * Says which part of a plan a comment about a run that did not start is about. The line goes
 * before the comment's last line, which stays the run's own.
 */
export function forPart(comment: string, part: PartRef & { repo: string }): string {
  const lines = comment.split("\n");
  const end = lines.pop() ?? "";
  return [
    ...lines,
    `This was to be part ${part.part} of ${part.of} of the plan, in \`${part.repo}\`. ${
      part.part === 1
        ? "Nothing of the plan is done yet, so when the label is added again, the ticket is planned again."
        : "When the label is added again, the plan carries on from this part."
    }`,
    "",
    end,
  ].join("\n");
}

/**
 * Every part of the plan has its pull request and they wait to be merged, so there is
 * nothing to carry on with. Closing them is how a person throws the plan away.
 */
export function planWaitingComment(runId: string): string {
  return notStarted(
    runId,
    "**Autopilot** did not start: every part of this ticket's plan has its pull request, and they are waiting to be merged.",
    "",
    `To start over instead, close those pull requests and delete their branches, then ${RELABEL}.`,
  );
}

/** The label was taken off while a plan was under way. That is a person saying stop. */
export function labelGoneComment(runId: string): string {
  return notStarted(
    runId,
    `**Autopilot** did not start: the ticket no longer carries the \`${TRIGGER_LABEL}\` label.`,
  );
}

export function noRepoComment(runId: string): string {
  const prefixes = repositories().flatMap((r) => (r.prefix ? [`\`${r.prefix}\``] : [])).join(", ");
  return notStarted(
    runId,
    "**Autopilot** did not start: the title does not say which repository this is for.",
    "",
    prefixes === ""
      ? `Add the repositories Autopilot works on in its Settings, then ${RELABEL}.`
      : `Start the title with one of ${prefixes}, then ${RELABEL}.`,
  );
}

export function notInstalledComment(runId: string, repo: string): string {
  return notStarted(
    runId,
    `**Autopilot** did not start: its GitHub App is not installed on \`${repo}\`.`,
  );
}

export function busyComment(runId: string, running: number, limit: number): string {
  return notStarted(
    runId,
    `**Autopilot** did not start: ${running} runs are in progress and the limit is ${limit}.`,
    "",
    `When one has finished, ${RELABEL}.`,
  );
}

export function alreadyRunningComment(runId: string): string {
  return notStarted(
    runId,
    "**Autopilot** is already working on this ticket. It did not start a second run.",
  );
}

export function branchExistsComment(runId: string, branch: string): string {
  return notStarted(
    runId,
    `**Autopilot** did not start: the branch \`${branch}\` already exists, with an open pull request Autopilot cannot add to.`,
    "",
    `Close that pull request, then ${RELABEL}: the next run starts on a new branch.`,
  );
}

export function pausedComment(runId: string): string {
  return notStarted(
    runId,
    "**Autopilot** did not start: it is paused in the web app.",
    "",
    `When it is resumed, ${RELABEL}.`,
  );
}

/**
 * A run whose person has no Claude token of their own, and the shared one is not theirs (Team,
 * step 3), when it could not be held to start by itself: said with the run's line.
 */
export function needsTokenComment(runId: string, login: string | null): string {
  return notStarted(
    runId,
    `**Autopilot** did not start: runs on tickets assigned to ${login ?? "this person"} use their own Claude plan, and they have not added their Claude token yet.`,
    "",
    `Once they add it in Autopilot's Settings, Your account, ${RELABEL}.`,
  );
}

export function holdUnknownComment(runId: string): string {
  return notStarted(
    runId,
    "**Autopilot** did not start: it could not read whether this ticket waits for others sent with it, and it does not start without knowing.",
    "",
    `To try again, ${RELABEL}.`,
  );
}

export function pauseUnknownComment(runId: string): string {
  return notStarted(
    runId,
    "**Autopilot** did not start: it could not read whether it is paused, and it does not start without knowing.",
    "",
    `To try again, ${RELABEL}.`,
  );
}

export function lateComment(runId: string, minutes: number): string {
  return notStarted(
    runId,
    `**Autopilot** did not start: the request reached it ${minutes} minutes late.`,
    "",
    `To start it now, ${RELABEL}.`,
  );
}

export function couldNotStartComment(runId: string, reason: string): string {
  return notStarted(
    runId,
    "**Autopilot** could not start.",
    "",
    ...fenced(reason, 400),
    "",
    `To try again, ${RELABEL}.`,
  );
}

/** ECS could not start the task at all: no image, an empty secret, no capacity. */
export function workerDidNotStartComment(runId: string, state: TaskState): string {
  return [
    "**Autopilot**'s worker task did not start, so this run is over.",
    "",
    ...fenced(whatEcsSays(state), 800),
    "",
    `To try again, ${RELABEL}.`,
    "",
    runLine(runId, "ended"),
  ].join("\n");
}

/**
 * What comes of a run that AWS stopped, or whose worker died, before it had a pull request:
 * it starts again by itself, unless it was itself started again so (see restart.ts).
 */
export type Again = "again" | "once_already" | "no";

/** Said on the ticket when the run starts again by itself. */
export const STARTS_AGAIN = "Autopilot starts this ticket again by itself, once.";

/** The line that says what comes next, after a run that stopped halfway. */
export function againLine(again: Again): string {
  switch (again) {
    case "again":
      return STARTS_AGAIN;
    case "once_already":
      return `This run was itself started again after a stop, so it is not started a third time. To try again, ${RELABEL}.`;
    case "no":
      return `To try again, ${RELABEL}.`;
  }
}

/** True when a note says its run starts again by itself. Only Autopilot's own lines count: what a worker wrote is quoted. */
export const saysStartsAgain = (comment: string): boolean => comment.split("\n").includes(STARTS_AGAIN);

/**
 * The task ran and stopped, and the worker never reported. `byAws`: ECS says AWS stopped it,
 * not a person and not the worker itself; "install": a self-hosted install stopped it as it was
 * itself stopped or upgraded.
 */
export function workerWentQuietComment(runId: string, state: TaskState, again: Again = "no", byAws: boolean | "install" = false): string {
  return [
    byAws === "install"
      ? "**Autopilot**'s worker stopped without reporting a result: Autopilot was stopped or upgraded, so this run is over."
      : byAws
        ? "**Autopilot**'s worker stopped without reporting a result: AWS stopped its task, so this run is over."
        : "**Autopilot**'s worker stopped without reporting a result, so this run is over.",
    "",
    ...fenced(whatEcsSays(state), 800),
    "",
    `It has most likely pushed nothing. ${againLine(again)}`,
    "",
    runLine(runId, "ended"),
  ].join("\n");
}

function whatEcsSays(state: TaskState): string {
  const lines: string[] = [];
  if (state.stopCode) lines.push(`stop code: ${state.stopCode}`);
  if (state.exitCode !== undefined) lines.push(`exit code: ${exitCodeMeaning(state.exitCode)}`);
  if (state.stoppedReason) lines.push(`reason: ${state.stoppedReason}`);
  if (state.containerReason) lines.push(`container: ${state.containerReason}`);
  return lines.length > 0 ? lines.join("\n") : "ECS gave no reason";
}

function exitCodeMeaning(code: number): string {
  if (code === 137) return "137 (killed, most often for using too much memory)";
  if (code === 124) return "124 (the worker's 175-minute limit)";
  return String(code);
}

/**
 * What to do when a ticket could not be planned: it has questions, or nothing in the
 * repositories has to change. An answer written as a comment would never be read, so the
 * note says where it has to go.
 */
export const answerInTicketLine = `Autopilot reads a ticket's title and description, not its comments. Put what is missing into the description, then ${RELABEL}.`;

/** What to do when the repository check could not tell the repository: pick it, with its choices, in Autopilot. */
export const pickRepoLine = "Pick the repository on the ticket's page in Autopilot. The check starts again with your answer.";

/** A run its worker was told to stop before it had a pull request. */
export const isCut = (result: RunResult): boolean =>
  result.stopped === true && (result.status === "blocked" || result.status === "timed_out" || result.status === "failed");

/** The line of a run's end that says where Claude's work was saved: on the branch, at a commit. */
export const SAVED_LINE = /^Claude's work so far is saved on `([^`\s]{1,255})` at `([0-9a-f]{40}|[0-9a-f]{64})`\.$/;
export const savedLine = (branch: string, commit: string): string => `Claude's work so far is saved on \`${branch}\` at \`${commit}\`.`;

/**
 * Autopilot's own line under a run that stopped at its time limit or could not finish, once its
 * worker kept Claude's session: the ticket's next run picks it up (resumableRun in resume.ts).
 */
export const KEPT_LINE = "Claude's session is kept: the ticket's next run carries on where it stopped.";

/**
 * The same, when the bucket could not keep the session and only the run's last save on the shared
 * disk holds it (RunResult.sharedKept): the next run goes on from there (pickUpFor in resume.ts).
 */
export const SHARED_KEPT_LINE = "Claude's session is kept on the shared disk: the ticket's next run carries on where it stopped.";

/**
 * The run's own account under a note of Autopilot's: the quoted lines, without their quote
 * marks, at most `most` characters. Empty when it has none.
 */
export function accountOf(body: string, most: number): string {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const quoted: string[] = [];
  for (const line of lines.slice(1)) {
    const match = /^\s*>\s?(.*)$/.exec(line);
    if (match) quoted.push(match[1]!);
    else if (quoted.length > 0) break;
  }
  const text = quoted.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return text.length > most ? `${text.slice(0, most - 1).trimEnd()}…` : text;
}

/** Whether a run's note has Autopilot's line of its own that the session is kept, in the bucket or on the shared disk, never quoted. */
export const saysKept = (body: string): boolean =>
  body
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .some((line) => line.trim() === KEPT_LINE || line.trim() === SHARED_KEPT_LINE);

/**
 * A run's last word. `after` is one more line of Autopilot's own, put after the worker's
 * account: what happens to the rest of a plan, or what a person does next. `kept`: the run
 * stopped at its time limit or could not finish, and the bucket keeps Claude's session; "shared":
 * only its last save on the shared disk does.
 */
export function resultComment(
  claims: RunClaims,
  result: RunResult,
  secrets: readonly (string | undefined)[] = [],
  after?: string,
  byAws: boolean | "install" = false,
  kept: boolean | "shared" = false,
): string {
  const lines: string[] = [];
  // A run its worker was told to stop says so, unless it got as far as a pull request: then
  // the pull request leads, and the stop is said under it. `byAws`: ECS says AWS stopped the
  // task, not a person; "install": a self-hosted install stopped it as it was stopped or upgraded.
  const cut = isCut(result);
  if (cut && byAws === "install") lines.push("**Autopilot**'s worker was stopped before it finished, when Autopilot was stopped or upgraded.");
  else if (cut && byAws) lines.push("**Autopilot**'s worker was stopped by AWS before it finished.");
  else if (cut) lines.push("**Autopilot** stopped this run before it finished. Its worker was told to stop.");
  else switch (result.status) {
    case "pr_opened":
      // A run that continued the ticket's open pull request added a commit to it. One whose
      // branch was gone by the time it started opened a pull request of its own.
      lines.push(
        !isPlanClaims(claims) && claims.continues !== undefined && result.prNumber === claims.continues
          ? `**Autopilot** added to its pull request: ${result.prUrl}`
          : `**Autopilot** opened a pull request: ${result.prUrl}`,
      );
      if (result.stopped === true) lines.push("", "The run was stopped after it opened the pull request. The pull request stands.");
      break;
    case "no_changes":
      lines.push("**Autopilot** finished without changing any files.");
      break;
    case "planned":
      // A plan has a comment of its own: see planComment. This line is never written.
      throw new Error("A plan is not posted as a result");
    case "blocked":
      if (isPlanClaims(claims)) {
        lines.push(
          (result.candidates ?? []).length > 0
            ? "**Autopilot** asks which repository this ticket needs."
            : "**Autopilot** could not pick the repository for this ticket.",
        );
      }
      else if (result.paused === true || result.saved !== undefined) {
        lines.push(
          result.paused === true
            ? "**Autopilot** paused for your answers. Its question stays open in Autopilot, and the next run starts once it is answered."
            : "**Autopilot** paused for your answers.",
        );
        // Autopilot's own line, never quoted: the next run reads it (savedOn in resume.ts).
        if (result.saved !== undefined && COMMIT_SHA.test(result.saved)) lines.push("", savedLine(claims.branch, result.saved));
      } else lines.push("**Autopilot** ended without pushing anything. It needs your input.");
      break;
    case "timed_out":
      lines.push(
        result.saved !== undefined
          ? "**Autopilot** stopped this run at its time limit."
          : "**Autopilot** stopped this run at its time limit. Nothing was pushed.",
      );
      break;
    case "failed":
      lines.push("**Autopilot** could not finish this run.");
      break;
  }
  // Out of time, or Claude Code ended early: what of Claude's work was kept. Autopilot's own
  // lines, never quoted: the next run reads them (savedOn and resumableRun in resume.ts).
  if (!cut && !isPlanClaims(claims) && (result.status === "timed_out" || result.status === "failed")) {
    if (result.saved !== undefined && COMMIT_SHA.test(result.saved)) lines.push("", savedLine(claims.branch, result.saved));
  }
  // Since 2026-12-11 a run that ended any other way keeps its session too: the ticket's next run
  // goes on from it (resumableRun in resume.ts).
  if (kept && !cut && !isPlanClaims(claims)) lines.push("", kept === "shared" ? SHARED_KEPT_LINE : KEPT_LINE);

  // What follows is the worker's own account. It is quoted, so nothing in it can pass for
  // a line of Autopilot's.
  const account = [
    plain(result.summary, 3000, secrets),
    ...(result.details ?? [])
      .slice(0, 20)
      .map((detail) => `- ${plain(detail, 500, secrets).replace(/\n+/g, " ")}`),
  ].join("\n");
  lines.push("", ...account.split("\n").map((line) => (line ? `> ${line}` : ">")));

  if (result.logTail && !cut && (result.status === "failed" || result.status === "timed_out")) {
    lines.push("", "Last output:", ...fenced(result.logTail, 3000, secrets));
  }
  if (after) lines.push("", after);
  lines.push("", runLine(claims.runId, "ended"));
  return lines.join("\n");
}

/**
 * What a part's result means for the rest of its plan, in one line. Empty for a plan of one
 * part that got its pull request: there is nothing to add.
 */
export function restOfPlanLine(part: PartRef, done: boolean): string {
  const last = part.part >= part.of;
  if (done) {
    if (!last) return `Part ${part.part + 1} of ${part.of} starts now.`;
    return part.of > 1
      ? "That was the last part. Merge the pull requests in the plan's order, part 1 first."
      : "";
  }
  // A plan of one part reads like a run without a plan: there is no rest to speak of.
  if (part.of === 1) return "";
  const later = last
    ? ""
    : part.of - part.part === 1
      ? `, so part ${part.of} was not started`
      : `, so parts ${part.part + 1} to ${part.of} were not started`;
  // Only a plan with a part done is carried on. See what the start job does with a plan.
  const again =
    part.part === 1
      ? `To try again, ${RELABEL}. Nothing of the plan is done yet, so the ticket is planned again.`
      : `To carry on from part ${part.part}, ${RELABEL}.`;
  return `Part ${part.part} of ${part.of} did not get its pull request${later}. ${again}`;
}

const quoted = (text: string) => text.split("\n").map((line) => (line ? `> ${line}` : ">"));

/** A long word in pieces of a fixed length, one to a line. */
function wrapped(word: string, width: number): string[] {
  const lines: string[] = [];
  for (let at = 0; at < word.length; at += width) lines.push(word.slice(at, at + width));
  return lines;
}

/** A zero-width space. Put inside a piece of markdown, it stops it from being markdown. */
const BREAK = "\u200b";

/**
 * Worker text comes from ticket and repository content, so it is treated as untrusted.
 * Credentials are removed and the length is capped. Then the pieces that could act on a
 * reader are broken: "@" cannot notify anyone, a link cannot hide where it goes, an image
 * cannot be fetched, and an address is shown but not made into a link.
 */
function plain(text: string, maxChars: number, secrets: readonly (string | undefined)[]): string {
  return cleanTail(text, maxChars, secrets)
    .replace(/\r\n?|[\u2028\u2029\v\f]/g, "\n")
    .replace(/```/g, "'''")
    .replace(/@/g, `@${BREAK}`)
    .replace(/\](?=[([:])/g, `]${BREAK}`)
    .replace(/:\/\//g, `:${BREAK}//`)
    .replace(/<(?=[A-Za-z!/])/g, `<${BREAK}`)
    .trim();
}

/** Text shown as it is, in a code block. Nothing inside a code block is a link or a mention. */
function fenced(
  text: string,
  maxChars: number,
  secrets: readonly (string | undefined)[] = [],
): string[] {
  return ["```", cleanTail(text, maxChars, secrets).replace(/```/g, "'''").trim(), "```"];
}
