import { PHASES, TRANSCRIPT_SAVED } from "@autopilot/core/screens";
import type { EventsMissing, PlanItem, RunEvent, RunSources, RunState, RunSummary, Screenshot } from "../../api/types";
import type { Tone } from "../../lib/labels";

/**
 * What the live run screen reads from a run's events. Every value here comes from an event
 * the worker printed, or from the run's notes on its ticket. Nothing is filled in.
 */

/** What a coding run said it works from (see RunSources). Null while it has said nothing. */
export function sourcesOf(events: readonly RunEvent[]): RunSources | null {
  for (let index = events.length - 1; index >= 0; index--) {
    const from = events[index]?.from;
    if (from !== undefined) return from;
  }
  return null;
}

/** The run's last checklist, and the phase it was written in. Null while it has written none. */
export function checklistOf(events: readonly RunEvent[]): { items: PlanItem[]; phase: number } | null {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event?.kind === "plan" && event.items !== undefined) return { items: event.items, phase: event.phase };
  }
  return null;
}

/** The checklist as the run's last plan event left it. Null while it has written none. */
export function planOf(events: readonly RunEvent[]): PlanItem[] | null {
  return checklistOf(events)?.items ?? null;
}

export interface FileChange {
  file: string;
  /** Lines added. Null when an edit of the file did not say. */
  add: number | null;
  del: number | null;
}

export interface Changes {
  /** In the order they were first changed. */
  files: FileChange[];
  /** The totals. Null when an edit did not say how many lines it changed. */
  add: number | null;
  del: number | null;
}

/**
 * The files the run has changed so far, each once, with the lines it added and took out.
 *
 * Once the worker has collected the change, its list is the truth: it holds every file that
 * would be pushed, a file a command wrote included, which no edit shows. Before that, and for
 * a run whose worker gave no list, the run's edits are all there is. A file edited after the
 * last collection is added; one the collection had already counted is changed beyond its count,
 * so its count is no longer known.
 */
export function changesOf(events: readonly RunEvent[]): Changes {
  const byFile = new Map<string, FileChange>();
  let from = 0;
  for (let index = events.length - 1; index >= 0; index--) {
    const files = events[index]?.files;
    if (files === undefined) continue;
    for (const change of files) byFile.set(change.file, { file: change.file, add: change.add ?? null, del: change.del ?? null });
    from = index + 1;
    break;
  }
  const collected = new Set(byFile.keys());
  for (const event of events.slice(from)) {
    if (event.kind !== "edit" || event.bad === true || event.file === undefined) continue;
    if (collected.has(event.file)) {
      byFile.set(event.file, { file: event.file, add: null, del: null });
      continue;
    }
    const known = byFile.get(event.file) ?? { file: event.file, add: 0, del: 0 };
    known.add = known.add === null || event.add === undefined ? null : known.add + event.add;
    known.del = known.del === null || event.del === undefined ? null : known.del + event.del;
    byFile.set(event.file, known);
  }
  const files = [...byFile.values()];
  const sum = (pick: (change: FileChange) => number | null) =>
    files.reduce<number | null>((total, change) => {
      const value = pick(change);
      return total === null || value === null ? null : total + value;
    }, 0);
  return { files, add: sum((change) => change.add), del: sum((change) => change.del) };
}

/** What the worker says of a command it showed as running, and only of one, once it has ended. */
const ENDED_COMMAND = /^(?:finished in |failed after )/;
/** What it says of any command that ended so. Of one it showed as running, without the command. */
const ENDED_ANY = new Set(["did not finish", "nothing found", "not allowed"]);

/**
 * The steps as the activity stream shows them. A command that takes a while is printed twice:
 * when it starts, as running, and when it ends (see the worker's ClaudeStream). The two are one
 * row: where the command started, saying how it ended, with its output when it failed. A
 * command still running shows as running.
 *
 * The two carry the same id, so commands of the same name that run at once are never joined
 * wrongly. A worker from before the ids is joined by the command's name instead.
 */
export function stepsShown(events: readonly RunEvent[]): RunEvent[] {
  const shown: RunEvent[] = [];
  const open: number[] = [];
  for (const event of events) {
    // What a Claude Code session used, as it ended: the Working from card adds these up.
    if (event.used !== undefined) continue;
    const isCommand = event.kind === "run" || event.kind === "search" || event.kind === "read";
    if (isCommand && event.meta === "running") {
      open.push(shown.length);
      shown.push(event);
      continue;
    }
    const ends =
      isCommand &&
      event.meta !== undefined &&
      (ENDED_COMMAND.test(event.meta) || (ENDED_ANY.has(event.meta) && event.code === undefined));
    const at = !ends
      ? -1
      : event.call !== undefined
        ? open.findIndex((index) => shown[index]?.call === event.call)
        : open.findIndex(
            (index) => shown[index]?.call === undefined && shown[index]?.kind === event.kind && shown[index]?.title === event.title,
          );
    if (at === -1) {
      shown.push(event);
      continue;
    }
    const index = open[at]!;
    open.splice(at, 1);
    const started = shown[index]!;
    const ended: RunEvent = { ...started, meta: event.meta ?? "", doing: event.doing };
    if (event.bad === true) ended.bad = true;
    if (event.code !== undefined) ended.code = event.code;
    shown[index] = ended;
  }
  return shown;
}

/**
 * How much of the run's steps the screen has:
 * - `loading`: no page of them has come yet.
 * - `unavailable`: there is no record of them to read, or none could be had. The screen says
 *   so, and claims nothing about what the run did or did not do.
 * - `read`: the server read them to the end of the stream as it stands, so an empty list is a
 *   real empty. Only `done` makes that the run's last word.
 */
export type StepsRead = "loading" | "unavailable" | "read";

export function stepsRead(events: { at: number | null; error: string | null; missing: EventsMissing | null }): StepsRead {
  if (events.missing === "no_log" || events.missing === "not_set_up") return "unavailable";
  if (events.at === null) return events.error === null ? "loading" : "unavailable";
  return "read";
}

/**
 * The run's phase: its last event's. With none, the phase its row gives, when that is past
 * the first (a row whose events were not read says 0), or the first for a run under way that
 * has printed nothing yet. Null when it is not known: never Intake for want of a word.
 */
export function phaseOf(events: readonly RunEvent[], run: RunSummary, steps: StepsRead, state: RunState): number | null {
  const last = events[events.length - 1];
  if (last !== undefined) return last.phase;
  if (run.phase > 0) return run.phase;
  return steps === "read" && isLive(state) ? 0 : null;
}

/** What the run says it is doing: its last event's words, or its row's. May be empty. */
export function doingOf(events: readonly RunEvent[], run: RunSummary): string {
  const last = events[events.length - 1];
  return last === undefined ? run.doing : last.doing;
}

/** The run's end event, once it has printed one. */
export function endOf(events: readonly RunEvent[]): RunEvent | null {
  return events.find((event) => event.kind === "end") ?? null;
}

/** The screenshots the run saved, from the event that says so: none until it comes. */
export function shotsOf(events: readonly RunEvent[]): Screenshot[] {
  for (let index = events.length - 1; index >= 0; index--) {
    const shots = events[index]!.shots;
    if (shots !== undefined) return shots;
  }
  return [];
}

/**
 * How many links the page asks for: up to the last picture's number. A picture whose upload
 * failed leaves its number unused, and the links are by number (`urls[n - 1]`).
 */
export function linksFor(shots: readonly Screenshot[]): number {
  return shots.reduce((most, shot) => Math.max(most, shot.n), 0);
}

/** Whether the run says its transcript was saved. Only then is there one to download. */
export function transcriptSaved(events: readonly RunEvent[]): boolean {
  return events.some((event) => event.kind === "run" && event.title === TRANSCRIPT_SAVED);
}

/** How a run stands: its end event's word first, then its row's. */
export function stateOf(events: readonly RunEvent[], run: RunSummary): RunState {
  return endOf(events)?.status ?? run.state;
}

export const isLive = (state: RunState) => state === "starting" || state === "running";

/** The run has ended: neither under way nor of a state that is not known. */
export const isOver = (state: RunState) => !isLive(state) && state !== "unknown";

/** "0:07", "12:34", "1:02:03". */
export function clockText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = String(seconds % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

/** How long after `from` a time was, on the run's clock. A time that cannot be read gives "". */
export function sinceText(from: string, at: string): string {
  const start = Date.parse(from);
  const then = Date.parse(at);
  return Number.isNaN(start) || Number.isNaN(then) ? "" : clockText(then - start);
}

/**
 * The run's clock: from its start to its end. A run with no end yet is timed to `now`, while
 * it goes; given null, an end that is not known gives null.
 */
export function elapsedMs(run: RunSummary, events: readonly RunEvent[], now: number | null): number | null {
  const start = Date.parse(run.startedAt);
  if (Number.isNaN(start)) return null;
  const endAt = endOf(events)?.ts ?? run.endedAt;
  const end = endAt === null ? now : Date.parse(endAt);
  return end === null || Number.isNaN(end) ? null : Math.max(0, end - start);
}

export interface StateWords {
  label: string;
  tone: Tone;
  pulse: boolean;
}

const STILL: Record<Exclude<RunState, "starting" | "running">, StateWords> = {
  unknown: { label: "State unknown", tone: "neutral", pulse: false },
  done: { label: "Done", tone: "success", pulse: false },
  needs_input: { label: "Needs input", tone: "attention", pulse: false },
  failed: { label: "Failed", tone: "error", pulse: false },
  cancelled: { label: "Cancelled", tone: "archived", pulse: false },
};

/**
 * The run's state in words, with its colour. A run that works also says its phase, when it is
 * known. A session that waits on the person's answer needs them: the amber of needs input.
 */
export function stateWords(state: RunState, phase: number | null, stopping: boolean, waiting = false): StateWords {
  if (stopping && isLive(state)) return { label: "Stopping", tone: "neutral", pulse: true };
  if (waiting && isLive(state)) return { label: "Needs you", tone: "attention", pulse: false };
  if (state === "starting") return { label: "Starting", tone: "primary", pulse: true };
  if (state === "running") {
    if (phase === null) return { label: "Working", tone: "primary", pulse: true };
    const name = PHASES[Math.min(Math.max(0, Math.trunc(phase)), PHASES.length - 1)];
    return { label: `Working · ${name}`, tone: "primary", pulse: true };
  }
  // A newer server may send a state this screen does not know: it is shown as it came.
  return (STILL as Record<string, StateWords | undefined>)[state] ?? { label: state, tone: "neutral", pulse: false };
}
