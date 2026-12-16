import {
  EVENT_LINE_BYTES,
  EVENT_VERSION,
  PHASES,
  fitRunEvent,
  readAsk,
  runNames,
  type ReviewCard,
  type RunEvent,
  type RunNames,
  type SkillLine,
} from "@autopilot/core";
import { cleanAsk } from "./ask-texts";
import type { RunLog } from "./log";

/** An event as a step gives it: the emitter adds the version, the count, the time and the run. */
export type EventInput = Omit<RunEvent, "v" | "seq" | "ts" | "runId" | "phase" | "doing"> & {
  /** Moves the run to this phase first. */
  phase?: number;
  /** Says what the run is doing now. Left out: what it said last. */
  doing?: string;
};

/** What the live run screen hears from a run. Tests replace it. */
export interface Events {
  /** Moves the run to a phase: an index into PHASES. A run never moves back. */
  phase(index: number): void;
  /** What the run is doing now, in plain words, for the now bar. */
  doing(text: string): void;
  emit(event: EventInput): void;
}

/** For a task that shows nothing, and for tests that do not look. */
export const NO_EVENTS: Events = { phase: () => {}, doing: () => {}, emit: () => {} };

/**
 * Prints a run's events, one JSON line each, on standard output. ECS carries that output to
 * CloudWatch Logs and the live run screen reads it from there (see events.ts in core).
 *
 * Every text is cleaned of the run's own credentials before it is printed, and cut to the
 * limits: an ask's texts too, each question, option and step, and every text of a review card
 * and a skill line (ask.ts keeps a whole ask small
 * enough for a line). A line that would still be too long loses its output, then its list of
 * files, then its note. Printing never throws: the screen may miss a line, the run goes on.
 *
 * The names of what the run works on (ticket, repository, branch) are printed whole or not at
 * all, and only on the events that give them and on the end, which repeats them: a reader that
 * finds only the end knows what ended, and a search for them does not match every line.
 */
export class RunEvents implements Events {
  private seq = 0;
  private current = 0;
  private doingNow = "";
  private names: RunNames = {};
  /**
   * The end has been printed. Nothing follows it, whatever is still under way (see runWorker):
   * the readers stop at the first end (see the events route and the run screen).
   */
  private ended = false;

  constructor(
    private readonly runId: string,
    private readonly log: RunLog,
    private readonly print: (line: string) => void = (line) => process.stdout.write(`${line}\n`),
    private readonly clock: () => number = Date.now,
  ) {}

  phase(index: number): void {
    if (Number.isInteger(index) && index > this.current && index < PHASES.length) {
      this.current = index;
    }
  }

  doing(text: string): void {
    this.doingNow = this.log.clean(text);
  }

  emit(input: EventInput): void {
    if (this.ended) return;
    try {
      const { phase, doing, ticket, repo, branch, ...rest } = input;
      if (phase !== undefined) this.phase(phase);
      if (doing !== undefined) this.doing(doing);
      const clean = (text: string | undefined) => (text === undefined ? undefined : this.log.clean(text));
      const named = runNames({ ticket: clean(ticket), repo: clean(repo), branch: clean(branch) });
      // An ask is shown whole or not at all: one that no longer reads as an ask once cleaned is not printed.
      const ask = rest.ask === undefined ? undefined : readAsk(cleanAsk(rest.ask, (text) => this.log.clean(text)));
      if (ask === null) return;
      this.names = { ...this.names, ...named };
      // The version comes first: the reader skips any line that does not start with it.
      const event = fitRunEvent({
        v: EVENT_VERSION,
        // The next number, taken below only if the line is printed: the numbers never skip.
        seq: this.seq + 1,
        ts: new Date(this.clock()).toISOString(),
        runId: this.runId,
        phase: this.current,
        ...rest,
        ...(rest.kind === "end" ? this.names : named),
        doing: this.doingNow,
        title: this.log.clean(rest.title),
        ...(rest.meta === undefined ? {} : { meta: clean(rest.meta) }),
        ...(rest.note === undefined ? {} : { note: clean(rest.note) }),
        ...(rest.code === undefined ? {} : { code: clean(rest.code) }),
        ...(rest.file === undefined ? {} : { file: clean(rest.file) }),
        ...(rest.items === undefined
          ? {}
          : { items: rest.items.map((item) => ({ ...item, text: this.log.clean(item.text) })) }),
        ...(rest.files === undefined
          ? {}
          : { files: rest.files.map((change) => ({ ...change, file: this.log.clean(change.file) })) }),
        // A page's name that cleaning changes is not shown: it would no longer read as a name.
        ...(rest.shots === undefined
          ? {}
          : { shots: rest.shots.map((shot) => ({ ...shot, page: this.log.clean(shot.page) === shot.page ? shot.page : "page" })) }),
        ...(ask === undefined ? {} : { ask }),
        ...(rest.reviewCard === undefined ? {} : { reviewCard: cleanCard(rest.reviewCard, (text) => this.log.clean(text)) }),
        ...(rest.skillLine === undefined ? {} : { skillLine: cleanLine(rest.skillLine, (text) => this.log.clean(text)) }),
      });
      let line = JSON.stringify(event);
      if (bytes(line) > EVENT_LINE_BYTES) {
        delete event.code;
        line = JSON.stringify(event);
      }
      // Without its list of files, the screen goes by the run's edits: the event still stands.
      if (bytes(line) > EVENT_LINE_BYTES) {
        delete event.files;
        line = JSON.stringify(event);
      }
      if (bytes(line) > EVENT_LINE_BYTES) {
        delete event.note;
        line = JSON.stringify(event);
      }
      if (bytes(line) > EVENT_LINE_BYTES) return;
      // Taken before printing: a line that may have been printed never shares its number.
      this.seq = event.seq;
      if (event.kind === "end") this.ended = true;
      this.print(line);
    } catch {
      // The screen misses this one. The run does not stop for it.
    }
  }
}

/**
 * A review card with every text cleaned: its findings' words came from a reviewer and its
 * reasons from the author, both models a finding could talk into printing a credential.
 */
function cleanCard(card: ReviewCard, clean: (text: string) => string): ReviewCard {
  return {
    ...card,
    by: clean(card.by),
    rubric: clean(card.rubric),
    findings: card.findings.map((finding) => ({
      ...finding,
      title: clean(finding.title),
      place: clean(finding.place),
      ...(finding.reason === undefined ? {} : { reason: clean(finding.reason) }),
    })),
  };
}

/** A skill line with every text cleaned: skill names come from the repository. */
function cleanLine(line: SkillLine, clean: (text: string) => string): SkillLine {
  const maybe = (text: string | null) => (text === null ? null : clean(text));
  return {
    ...line,
    skill: maybe(line.skill),
    fallback: maybe(line.fallback),
    rubric: clean(line.rubric),
    missed: line.missed === null ? null : { ...line.missed, skill: clean(line.missed.skill) },
    author: clean(line.author),
    planReviewer: clean(line.planReviewer),
    codeReviewer: clean(line.codeReviewer),
  };
}

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
