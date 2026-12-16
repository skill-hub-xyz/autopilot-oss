import {
  GITHUB_LOGIN,
  repositories,
  isClaudeEffort,
  isClaudeModel,
  readSignInWithinReach,
  readUsageNote,
  repoFullName,
  usageTotal,
  type ClaudeChoice,
  type EndStatus,
  type PullOver,
  type RepoKey,
  type UsageTotal,
} from "@autopilot/core";
import type { BoardNote } from "@autopilot/connectors/linear";
import { addsToIn, mergedByIn, readNotes, type NoteKind } from "../../messages";

/**
 * A ticket's runs, read back from Autopilot's notes on it. Autopilot keeps no records of its
 * own: each run's notes say when it started, on which repository, branch and ECS task, and
 * how it ended (see messages.ts).
 *
 * Stop run writes one comment more, the stop note below. It is not one of messages.ts's
 * notes on purpose: it has no "Run <id> ended." line, so the run's worker may still report
 * its result, and that result is the run's ending.
 */

export interface RunRecord {
  runId: string;
  /** ISO 8601: the first note about the run. */
  firstAt: string;
  startedAt: string | null;
  endedAt: string | null;
  /** A planning run: it reads the code and plans the ticket. */
  planning: boolean;
  repo: RepoKey | null;
  branch: string | null;
  taskId: string | null;
  /** What the note that ended it says. Null while nothing has. */
  ending: NoteKind | null;
  pullUrl: string | null;
  /** Who stopped it from the web app, by GitHub login: "" when the note does not say. */
  stoppedBy: string | null;
  /** The model and effort its start note names. Null when it names none Autopilot offers. */
  claude: ClaudeChoice | null;
  /** The open pull request it adds to, and the commit its branch was at, as its start note says. Null when it says none. */
  addsTo: { url: string; sha: string | null } | null;
  /** It stopped because that pull request was merged or closed on GitHub ("pull_over"). Null otherwise. */
  pullOver: PullOver | null;
  /** What its Claude Code used, as the note that ended it records (core's usage.ts). Null when it records nothing. */
  usage: UsageTotal | null;
  /** Why Claude's sign-in was within reach of its commands, as the note that ended it says. Null when it says nothing. */
  signInWithinReach: string | null;
}

/** The line of a run's start note that names its ECS task. */
export const TASK_LINE = /^- ECS task: `([0-9a-f]{32})`$/m;
/** The lines of a coding run's start note that name its repository and its branch. */
export const REPO_LINE = /^- Repository: `([\w.-]{1,100}\/[\w.-]{1,100})`$/m;
export const BRANCH_LINE = /^- Branch: `([^`\s]{1,200})`$/m;
const MODEL_LINE = /^- Model: `([\w.-]{1,60})` at `([a-z]{1,10})` effort$/m;

/** The model and effort a start note names (messages.ts), when they are ones a person may pick. */
function claudeOf(body: string): ClaudeChoice | null {
  const [, model, effort] = MODEL_LINE.exec(body) ?? [];
  return isClaudeModel(model) && isClaudeEffort(effort) ? { model, effort } : null;
}

/** A ticket's runs, oldest first. A request that started nothing is not a run. */
export function runRecords(notes: readonly BoardNote[]): RunRecord[] {
  const read = readNotes(notes.map((note) => note.body));
  const records = new Map<string, RunRecord>();
  const recordFor = (runId: string, at: string): RunRecord => {
    let record = records.get(runId);
    if (!record) {
      record = {
        runId,
        firstAt: at,
        startedAt: null,
        endedAt: null,
        planning: false,
        repo: null,
        branch: null,
        taskId: null,
        ending: null,
        pullUrl: null,
        stoppedBy: null,
        claude: null,
        addsTo: null,
        pullOver: null,
        usage: null,
        signInWithinReach: null,
      };
      records.set(runId, record);
    }
    return record;
  };
  notes.forEach((comment, index) => {
    const note = read[index];
    if (!note) {
      const stop = readStopNote(comment.body);
      // Who stopped it, or "" when the note does not say in a way that can be read.
      if (stop && records.has(stop.runId)) recordFor(stop.runId, comment.createdAt).stoppedBy ??= stop.by ?? "";
      return;
    }
    if (note.state === "did not start") return;
    const record = recordFor(note.runId, comment.createdAt);
    if (note.state === "started") {
      record.startedAt ??= comment.createdAt;
      record.planning ||= note.kind === "plan_started";
      record.taskId ??= TASK_LINE.exec(comment.body)?.[1] ?? null;
      record.branch ??= BRANCH_LINE.exec(comment.body)?.[1] ?? null;
      record.claude ??= claudeOf(comment.body);
      record.addsTo ??= addsToIn(comment.body);
      const named = REPO_LINE.exec(comment.body)?.[1];
      record.repo ??= repositories().find((target) => repoFullName(target) === named)?.key ?? null;
    } else {
      // A run ends once, with the first note that says so.
      if (record.ending === null) {
        record.ending = note.kind;
        record.endedAt = comment.createdAt;
        if (note.kind === "pull_over") record.pullOver = { state: note.over ?? null, by: mergedByIn(comment.body) };
        record.usage = usageTotal(readUsageNote(comment.body));
        record.signInWithinReach = readSignInWithinReach(comment.body);
      }
      record.planning ||= note.kind === "planned" || note.kind === "no_plan";
      record.pullUrl ??= note.prUrl ?? null;
    }
  });
  return [...records.values()];
}

const DONE: readonly NoteKind[] = ["pr_opened", "no_changes", "planned"];
const NEEDS_INPUT: readonly NoteKind[] = ["blocked", "no_plan"];

/**
 * How a run ended, from its notes. Null while it has not. What was done stands: a stop that
 * came after the pull request was open changes nothing, as on the worker's own screen.
 */
export function endingOf(record: RunRecord): EndStatus | null {
  if (record.ending === null) return null;
  if (DONE.includes(record.ending)) return "done";
  // Its pull request was merged or closed on GitHub: the run was stopped for it, which is no failure.
  if (record.stoppedBy !== null || record.ending === "stopped" || record.ending === "pull_over") return "cancelled";
  return NEEDS_INPUT.includes(record.ending) ? "needs_input" : "failed";
}

const STOP_LINE = /^\*\*Autopilot\*\* stopped run ([0-9a-f]{12}) from the web app\.$/;
const STOPPED_BY = /^Stopped by ([A-Za-z0-9-]{1,39})\./;

/** What Stop run writes on the ticket. */
export function stopNote(runId: string, login: string): string {
  if (!GITHUB_LOGIN.test(login)) throw new Error("Not a GitHub login");
  return [
    `**Autopilot** stopped run ${runId} from the web app.`,
    "",
    `Stopped by ${login}. The worker is given a moment to report what it had done; that report follows here.`,
  ].join("\n");
}

/** The run a stop note is about, and who stopped it. Null for any other comment. */
export function readStopNote(body: string): { runId: string; by: string | null } | null {
  const lines = body
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const run = STOP_LINE.exec(lines[0] ?? "");
  if (!run) return null;
  return { runId: run[1]!, by: STOPPED_BY.exec(lines[1] ?? "")?.[1] ?? null };
}
