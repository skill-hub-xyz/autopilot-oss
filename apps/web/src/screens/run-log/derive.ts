import { plainText } from "@autopilot/core/screens";
import type { LogJob, LogLine, LogStep, RunLog } from "../../api/types";
import type { TextMark } from "../../components/LogText";
import { pathTo } from "../../lib/router";
import { PATHS } from "../../routes";
import { formatDuration } from "../runners/sources";

/**
 * What the run log page works out from a run's log, before anything is drawn: the folds of a
 * step, a search's hits, the line a link names, and how long things took.
 */

/** One line of a step as the page shows it. A fold's last line ("endgroup") is not shown. */
export interface LogRow {
  /** Where the line is among its step's lines. */
  index: number;
  line: LogLine;
  /** The line opens a fold: its text is the fold's title. */
  opens: boolean;
  /** The fold the line is in, by its first line's index. Null: in none. */
  fold: number | null;
}

export interface Fold {
  /** How many lines are in it, its title not counted. */
  size: number;
  /** An error is among its lines: it is open from the start. */
  error: boolean;
}

export interface StepRows {
  rows: LogRow[];
  /** By the index of each fold's first line. */
  folds: Map<number, Fold>;
  /** By line index: the fold the line is in, by its first line's index. */
  foldOf: (number | null)[];
}

/**
 * A step's lines as rows, with its folds: a "group" line opens one and an "endgroup" line
 * closes it. A group in a group ends the first, as GitHub's own page shows them.
 */
export function rowsOf(lines: readonly LogLine[]): StepRows {
  const rows: LogRow[] = [];
  const folds = new Map<number, Fold>();
  const foldOf: (number | null)[] = [];
  let open: { start: number; fold: Fold } | null = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.mark === "endgroup") {
      open = null;
      foldOf.push(null);
      continue;
    }
    if (line.mark === "group") {
      const fold: Fold = { size: 0, error: false };
      folds.set(index, fold);
      open = { start: index, fold };
      foldOf.push(null);
      rows.push({ index, line, opens: true, fold: null });
      continue;
    }
    if (open !== null) {
      open.fold.size += 1;
      if (line.mark === "error") open.fold.error = true;
    }
    const fold = open === null ? null : open.start;
    foldOf.push(fold);
    rows.push({ index, line, opens: false, fold });
  }
  return { rows, folds, foldOf };
}

/** The rows to draw: those of closed folds are left out. */
export function shownRows(rows: readonly LogRow[], isOpen: (fold: number) => boolean): LogRow[] {
  return rows.filter((row) => row.fold === null || isOpen(row.fold));
}

/** Rows in parts of `size`, so that a long step is drawn a part at a time. */
export function chunksOf<T>(rows: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let at = 0; at < rows.length; at += size) chunks.push(rows.slice(at, at + size));
  return chunks;
}

/** A search's find: where in which line, in characters of its plain text. */
export interface Hit {
  step: number;
  index: number;
  start: number;
  end: number;
}

const plainCache = new WeakMap<LogLine, string>();

/** A line's words without their colour codes, as a search reads them. */
export function plainOf(line: LogLine): string {
  let plain = plainCache.get(line);
  if (plain === undefined) {
    plain = plainText(line.text);
    plainCache.set(line, plain);
  }
  return plain;
}

/** Every place the words are found in the job's lines, in order, case aside. */
export function hitsOf(steps: readonly LogStep[], query: string): Hit[] {
  const wanted = query.trim();
  if (wanted === "") return [];
  const pattern = new RegExp(wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
  const hits: Hit[] = [];
  for (const step of steps) {
    step.lines.forEach((line, index) => {
      if (line.mark === "endgroup") return;
      for (const match of plainOf(line).matchAll(pattern)) {
        const start = match.index ?? 0;
        hits.push({ step: step.number, index, start, end: start + match[0].length });
      }
    });
  }
  return hits;
}

/** A line, or the fold that starts at it, by its step's number and its index there. */
export const lineKey = (step: number, index: number) => `${step}:${index}`;

/** The hits as marks, by line. The one the search is on is marked as such. */
export function marksOf(hits: readonly Hit[], current: number): Map<string, TextMark[]> {
  const marks = new Map<string, TextMark[]>();
  hits.forEach((hit, at) => {
    const key = lineKey(hit.step, hit.index);
    const list = marks.get(key) ?? [];
    list.push({ start: hit.start, end: hit.end, current: at === current });
    marks.set(key, list);
  });
  return marks;
}

/** A line a link names: its step's number and its own, as GitHub numbers them. */
export interface LineTarget {
  step: number;
  n: number;
}

/** The line an address's fragment names, as `#step:4:12`. */
export function targetIn(hash: string): LineTarget | null {
  const match = /^#step:(\d{1,4}):(\d{1,7})$/.exec(hash);
  if (match === null) return null;
  return { step: Number(match[1]), n: Number(match[2]) };
}

/** The id of a line on the page, and the fragment of a link to it. */
export const lineAnchor = (step: number, n: number) => `step:${step}:${n}`;

/** "14:03:07": when a line was written, in the person's own time. Empty when the log does not say. */
export function clockOf(iso: string | undefined): string {
  if (iso === undefined) return "";
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  return [at.getHours(), at.getMinutes(), at.getSeconds()].map((part) => String(part).padStart(2, "0")).join(":");
}

/**
 * How long something took: from its start to its end, or to `now` while it goes. Null when
 * either end is not known.
 */
export function tookText(startedAt: string | null, completedAt: string | null, now: number | null): string | null {
  if (startedAt === null) return null;
  const start = Date.parse(startedAt);
  const end = completedAt !== null ? Date.parse(completedAt) : now;
  if (end === null || Number.isNaN(start) || Number.isNaN(end)) return null;
  return formatDuration((end - start) / 1000);
}

/**
 * The steps open when a job is first shown: the failed ones, so that what went wrong is in
 * view. Without a failure, a job still being written shows its running step.
 */
export function firstOpen(job: LogJob): Set<number> {
  const failed = job.steps.filter((step) => step.status === "failed" && step.lines.length > 0);
  if (failed.length > 0) return new Set(failed.map((step) => step.number));
  if (job.log !== "read") return new Set();
  return new Set(job.steps.filter((step) => step.status === "running").map((step) => step.number));
}

/** The job whose steps the page shows: the one asked for, else the one the server picked. */
export function jobOf(log: RunLog, wanted: string | null): LogJob | null {
  const id = wanted ?? log.job;
  return log.jobs.find((job) => job.id === id) ?? log.jobs.find((job) => job.id === log.job) ?? log.jobs[0] ?? null;
}

/** How many lines a job's steps hold: what changes when a live job writes more. */
export const linesIn = (job: LogJob) => job.steps.reduce((total, step) => total + step.lines.length, 0);

/** The address of a job of the run, keeping the rest of the query, such as a sample's case. */
export function jobAddress(runId: string, job: string, hash = ""): string {
  const query = new URLSearchParams(window.location.search);
  query.set("job", job);
  return `${pathTo(PATHS.runLog, { id: runId })}?${query.toString()}${hash}`;
}
