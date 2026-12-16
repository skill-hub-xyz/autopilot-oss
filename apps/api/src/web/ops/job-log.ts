import { LOG_LIMITS, plainText, type LogLine, type LogMark } from "@autopilot/core";
import type { WorkflowStep } from "@autopilot/connectors/github-actions";
import { HIDDEN, KeyGuard, cleanLine, eachLine } from "./log-lines";

/**
 * A GitHub Actions job's log, split into its steps as GitHub's own page shows it.
 *
 * GitHub gives a job's log whole: one text, a time before each line. Its jobs API says when
 * each step started and ended, but to the second only, and a second often holds the end of one
 * step and the start of the next, or several quick steps. So a line goes to the step it is in
 * by time, and where a second is shared, to the next step once the line that opens it comes:
 * "##[group]Run …" for a step that runs an action or a script, "Post job cleanup." for a post
 * step, and the runner's own first words for the steps it adds. Checked against real logs of
 * app and api: GitHub-hosted and Blacksmith runners, failed steps,
 * post steps sharing a second, steps that were skipped.
 */

/** A line of GitHub's log as it was written, before it is cleaned. */
export interface RawLine {
  /** When it was written, in ms. Null when the line has no time. */
  t: number | null;
  /** The same, ISO 8601. */
  at?: string;
  mark?: LogMark;
  /** Without the time and the log command. */
  text: string;
}

const TIME = /^\uFEFF?(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) ?/;
/**
 * GitHub's log commands at a line's start. "[command]" is how the toolkit writes a command it
 * runs; "##[section]" is an older runner's, with nothing to show for it.
 */
const COMMAND = /^(?:##\[(group|endgroup|command|error|warning|notice|debug|section)\]|\[(command)\])/;

/** One line of a job's log: its time and log command taken off, CR LF's CR too. */
export function parseLogLine(raw: string): RawLine {
  let text = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
  let t: number | null = null;
  let at: string | undefined;
  const time = TIME.exec(text);
  if (time) {
    const ms = Date.parse(time[1]!);
    if (Number.isFinite(ms)) {
      t = ms;
      at = new Date(ms).toISOString();
    }
    text = text.slice(time[0].length);
  } else if (text.startsWith("\uFEFF")) {
    text = text.slice(1);
  }
  let mark: LogMark | undefined;
  const command = COMMAND.exec(text);
  if (command) {
    const name = command[1] ?? command[2]!;
    text = text.slice(command[0].length);
    if (name !== "section") mark = name as LogMark;
  }
  // An endgroup only closes its fold: whatever follows it is not shown.
  if (mark === "endgroup") text = "";
  return { t, ...(at === undefined ? {} : { at }), ...(mark === undefined ? {} : { mark }), text };
}

/** Whether a step ran, and so may have lines. A skipped step, or one that never began, has none. */
export function stepRan(step: Pick<WorkflowStep, "status" | "conclusion" | "startedAt">): boolean {
  if (step.status === "in_progress") return true;
  return step.status === "completed" && step.conclusion !== "skipped" && step.startedAt !== null;
}

/** The runner's first words in the step that ends every job. */
const COMPLETE_JOB = /^(?:Evaluate and set job outputs|Evaluate and set environment url|Cleaning up orphan processes|Uploading runner diagnostic logs)/;

/** Whether a line is the first a step writes, as far as its name tells. */
function opens(name: string, line: RawLine): boolean {
  if (name.startsWith("Post ")) return line.mark === undefined && line.text === "Post job cleanup.";
  if (name === "Complete job") return line.mark === undefined && COMPLETE_JOB.test(line.text);
  return line.mark === "group" && line.text.startsWith("Run ");
}

/** A step's span: from the second it began to the end of the second GitHub says it ended. */
interface Span {
  number: number;
  name: string;
  start: number | null;
  /** The first moment after it: GitHub's time drops the fraction of its last second. */
  after: number | null;
}

const SECOND = 1_000;

/** The last lines of a step, as they come: a ring of LOG_LIMITS.stepLines at most. */
class Tail {
  private items: (RawLine & { n: number; hidden: boolean })[] = [];
  private head = 0;
  private chars = 0;

  constructor(private readonly maxChars: number) {}

  push(item: RawLine & { n: number; hidden: boolean }): void {
    this.items.push(item);
    this.chars += item.text.length;
    while (this.size > LOG_LIMITS.stepLines || (this.chars > this.maxChars && this.size > 1)) {
      this.chars -= this.items[this.head]!.text.length;
      this.head += 1;
    }
    if (this.head > 4_096 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
  }

  get size(): number {
    return this.items.length - this.head;
  }

  values() {
    return this.items.slice(this.head);
  }
}

/**
 * The most of one step's raw text that is held while the log is read. The answer keeps far
 * less (LOG_LIMITS.answerBytes for all steps), so this only bounds memory.
 */
export const STEP_HELD_CHARS = 2_000_000;

/** One step's lines, read from its job's log: its last ones, cleaned, and how many it has in all. */
export interface SplitStep {
  number: number;
  lines: LogLine[];
  total: number;
}

/**
 * Reads a job's log a line at a time and gives each line to its step. Every line is counted,
 * so each step's lines are numbered from 1 as GitHub numbers them, however long the log; only
 * each step's last lines are held. A line of a private key is known as such in order, before
 * any line is left out.
 */
export class StepSplitter {
  private readonly spans: Span[];
  private at = 0;
  private readonly counts: number[];
  private readonly tails: Tail[];
  private readonly keys = new KeyGuard();

  constructor(steps: readonly WorkflowStep[]) {
    this.spans = steps
      .filter(stepRan)
      .sort((a, b) => a.number - b.number)
      .map((step) => {
        const start = step.startedAt === null ? Number.NaN : Date.parse(step.startedAt);
        const end = step.completedAt === null ? Number.NaN : Date.parse(step.completedAt);
        return {
          number: step.number,
          name: step.name,
          start: Number.isFinite(start) ? start : null,
          after: Number.isFinite(end) ? end + SECOND : null,
        };
      });
    this.counts = this.spans.map(() => 0);
    this.tails = this.spans.map(() => new Tail(STEP_HELD_CHARS));
  }

  push(raw: string): void {
    if (this.spans.length === 0) return;
    const line = parseLogLine(raw);
    if (line.t !== null) this.follow(line.t, line);
    const n = (this.counts[this.at] = this.counts[this.at]! + 1);
    const hidden = this.keys.hides(plainText(line.text));
    this.tails[this.at]!.push({ ...line, n, hidden });
  }

  /**
   * Moves on to the step a line written at `t` is in: past every step that was surely over by
   * then, and into the next one when the line is the one that opens it and the step has begun.
   * A step that has no line yet takes the line that opens it itself.
   */
  private follow(t: number, line: RawLine): void {
    for (;;) {
      const next = this.spans[this.at + 1];
      if (!next) return;
      const now = this.spans[this.at]!;
      if (now.after !== null && t >= now.after) {
        this.at += 1;
        continue;
      }
      if (this.counts[this.at]! > 0 && next.start !== null && t >= next.start && opens(next.name, line)) this.at += 1;
      return;
    }
  }

  /** Every step that ran, by number, with its lines cleaned. */
  steps(): SplitStep[] {
    return this.spans.map((span, i) => ({
      number: span.number,
      total: this.counts[i]!,
      lines: this.tails[i]!.values().map((item) => {
        const out: LogLine = { n: item.n, text: item.hidden ? HIDDEN : cleanLine(item.text) };
        if (item.at !== undefined) out.at = item.at;
        if (item.mark !== undefined) out.mark = item.mark;
        return out;
      }),
    }));
  }
}

/** A job's log, read from its pieces and split into its steps. */
export async function splitJobLog(pieces: AsyncIterable<string>, steps: readonly WorkflowStep[]): Promise<SplitStep[]> {
  const splitter = new StepSplitter(steps);
  await eachLine(pieces, (line) => splitter.push(line));
  return splitter.steps();
}
