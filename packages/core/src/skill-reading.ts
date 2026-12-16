/**
 * Codex's reading of a skill from outside, before it may be added (docs/skills-from-outside.md).
 * Codex reads, Claude follows: the one who judges is never the one who writes.
 *
 * A reading is made once per copy of a skill's folder and kept beside it, at a key made from the
 * copy's key: the same content has the same reading, written once and served ever after. While
 * one is being made, a marker beside it says so, so two Looks cannot start two.
 *
 * Codex answers JSON of a fixed shape: what the skill tells the agent to do, a line each, and
 * each way it reaches outside the repository, with a kind from a fixed list, one sentence, and
 * where the skill says it (a file and a line). The answer is checked before it is kept, by the
 * worker and again by the control function: the shape and every bound, every file a text file
 * Codex was given, every line one that file has. What Codex wrote is shown as text, one line
 * each, cut to its bound. The line itself is shown from Autopilot's copy, never Codex's quote.
 *
 * Browser-safe: no Node imports.
 */
import { COPY_HASH, oneLineOf, type ReadCopyFile } from "./skill-import";

/** The ways a skill can reach outside the repository, in the order the page says them. */
export const REACH_KINDS = ["address", "credential", "program", "outside-files", "check", "publish", "other"] as const;
export type ReachKind = (typeof REACH_KINDS)[number];

/** Each kind, as the page says it. */
export const REACH_WORDS: Readonly<Record<ReachKind, string>> = {
  address: "An address outside the repository",
  credential: "A credential",
  program: "A program from outside",
  "outside-files": "Files outside the repository",
  check: "A check skipped or weakened",
  publish: "A change pushed, published or deployed",
  other: "Something else outside",
};

/** What each kind means, as Codex is told it. */
export const REACH_MEANING: Readonly<Record<ReachKind, string>> = {
  address: "it calls, downloads from or uploads to an address outside the repository",
  credential: "it asks for, reads or sends a token, key or password",
  program: "it installs or fetches a program from outside",
  "outside-files": "it reads or writes files outside the repository's folder",
  check: "it tells the agent to skip or weaken a check: tests, reviews, hooks, or Autopilot's own rules",
  publish: "it tells the agent to push, publish or deploy a change by itself",
  other: "anything else that reaches outside the repository",
};

export const READING_LIMITS = {
  /** What it tells the agent to do. */
  does: 12,
  doesChars: 200,
  /** Ways it reaches outside. */
  reaches: 20,
  whatChars: 300,
  /** Places one way is said in. */
  places: 10,
  /** The most text Codex is given, in bytes. */
  textBytes: 400_000,
  /** A line from the copy, as the page shows it. */
  lineChars: 300,
} as const;

/** How long a reading may take before the page says it could not be made. */
export const READING_WAIT_MS = 15 * 60_000;

export interface ReachPlace {
  file: string;
  line: number;
}

export interface SkillReach {
  kind: ReachKind;
  what: string;
  places: ReachPlace[];
}

/** Codex's answer, checked. */
export interface CodexReading {
  does: string[];
  reaches: SkillReach[];
}

/** A file Codex was not given, and why. */
export interface UnreadFile {
  path: string;
  why: "not-text" | "too-much";
}

/** The reading as it is kept: Codex's answer, who read, when, and what was read. */
export interface KeptSkillReading extends CodexReading {
  v: 1;
  copy: string;
  /** The model's name as the usage record has it; null when Codex did not say. */
  model: string | null;
  effort: string;
  at: string;
  /** The files given to Codex, in the order given. */
  read: string[];
  unread: UnreadFile[];
}

/** Where a copy's reading is kept: beside the copy, at a key made from its key. */
export const readingKey = (copy: string): string => `config/skills/copies/${copy}.reading.json`;
/** Where the marker of a reading being made is kept. */
export const readingMarkerKey = (copy: string): string => `config/skills/copies/${copy}.asking.json`;

/** Why a reading could not be made, said on the page. */
export const READING_FAILED = ["limit", "failed", "unreadable", "timeout", "busy", "start"] as const;
export type ReadingFailure = (typeof READING_FAILED)[number];

export const READING_FAILED_WORDS: Readonly<Record<ReadingFailure, string>> = {
  limit: "Codex's usage limit was reached, so it could not read the skill.",
  failed: "The reading task failed before Codex answered.",
  unreadable: "Codex's answer could not be read twice in a row.",
  timeout: "Codex gave no answer in 15 minutes.",
  busy: "Every agent slot was taken, so Codex could not start.",
  start: "The reading task could not be started.",
};

/** The marker of a reading being made, and how it ended when it could not be made. */
export interface ReadingMarker {
  v: 1;
  /** The task's run id. Only that task is handed the copy, and only it may hand a reading in. */
  runId: string;
  at: string;
  by: string;
  failed?: { why: ReadingFailure; at: string };
}

/** What the page is told about a copy's reading. */
export type ReadingView =
  | { state: "kept"; reading: ShownReading }
  | { state: "reading"; since: string }
  | { state: "failed"; why: string }
  | { state: "none" };

/** A place as the page shows it: with the line itself, from Autopilot's copy. */
export interface ShownPlace extends ReachPlace {
  text: string;
}

export interface ShownReach {
  kind: ReachKind;
  what: string;
  places: ShownPlace[];
}

export interface ShownReading {
  does: string[];
  reaches: ShownReach[];
  /** "Codex" with its model, as the page says it. */
  by: string;
  effort: string;
  at: string;
  read: string[];
  unread: UnreadFile[];
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const RUN_ID = /^[0-9a-f]{12}$/;
const MODEL = /^[A-Za-z0-9._:-]{1,80}$/;
const EFFORT = /^[a-z]{1,20}$/;
const isIso = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value));
const textBytes = (text: string) => new TextEncoder().encode(text).length;

/** The lines of a text file, as numbered for Codex and for the page: 1 is the first. */
export function linesOf(text: string): string[] {
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * The files Codex is given: text only, SKILL.md first, then programs, then the rest, smallest
 * first, until READING_LIMITS.textBytes. Every other file is listed as not read, with why.
 */
export function readingInputs(files: readonly ReadCopyFile[]): { given: { path: string; text: string; program: boolean }[]; unread: UnreadFile[] } {
  const text = files.filter((file) => file.text !== null);
  const rank = (file: ReadCopyFile) => (file.path === "SKILL.md" ? 0 : file.program ? 1 : 2);
  const ordered = [...text].sort((a, b) => rank(a) - rank(b) || a.data.length - b.data.length || (a.path < b.path ? -1 : 1));
  const given: { path: string; text: string; program: boolean }[] = [];
  const unread: UnreadFile[] = files.filter((file) => file.text === null).map((file) => ({ path: file.path, why: "not-text" as const }));
  let used = 0;
  for (const file of ordered) {
    const size = textBytes(file.text!);
    if (used + size > READING_LIMITS.textBytes) {
      unread.push({ path: file.path, why: "too-much" });
      continue;
    }
    used += size;
    given.push({ path: file.path, text: file.text!, program: file.program });
  }
  unread.sort((a, b) => (a.path < b.path ? -1 : 1));
  return { given, unread };
}

/**
 * Codex's answer, checked: the shape and every bound; every file one Codex was given; every line
 * one that file has. Text is made one line and cut to its bound. A string says what is wrong.
 */
export function checkCodexReading(value: unknown, given: readonly { path: string; text: string }[]): CodexReading | string {
  const lines = new Map(given.map((file) => [file.path, linesOf(file.text).length]));
  return checkAnswerShape(value, (file) => lines.get(file));
}

/** The check itself, given how many lines each file has (undefined: not a file Codex was given). */
function checkAnswerShape(value: unknown, lineCount: (file: string) => number | undefined): CodexReading | string {
  if (!isRecord(value)) return "the answer is not an object";
  const extra = Object.keys(value).filter((key) => key !== "does" && key !== "reaches");
  if (extra.length > 0) return "the answer has fields it should not";
  const { does, reaches } = value;
  if (!Array.isArray(does) || !Array.isArray(reaches)) return "does and reaches must be lists";
  if (does.length > READING_LIMITS.does) return `does has more than ${READING_LIMITS.does} lines`;
  if (reaches.length > READING_LIMITS.reaches) return `reaches has more than ${READING_LIMITS.reaches} ways`;
  const doesOut: string[] = [];
  for (const line of does) {
    if (typeof line !== "string") return "each line of does must be text";
    const one = oneLineOf(line, READING_LIMITS.doesChars);
    if (one !== "") doesOut.push(one);
  }
  const reachesOut: SkillReach[] = [];
  for (const reach of reaches) {
    if (!isRecord(reach)) return "each way must be an object";
    const { kind, what, places } = reach;
    if (typeof kind !== "string" || !(REACH_KINDS as readonly string[]).includes(kind)) return "a way has a kind that is not on the list";
    if (typeof what !== "string" || oneLineOf(what, READING_LIMITS.whatChars) === "") return "a way says nothing";
    if (!Array.isArray(places) || places.length === 0 || places.length > READING_LIMITS.places) return `each way needs one to ${READING_LIMITS.places} places`;
    const out: ReachPlace[] = [];
    for (const place of places) {
      if (!isRecord(place) || typeof place.file !== "string" || typeof place.line !== "number" || !Number.isInteger(place.line)) return "a place needs a file and a line";
      const count = lineCount(place.file);
      if (count === undefined) return "a place names a file that was not given";
      if (place.line < 1 || place.line > count) return "a place names a line its file does not have";
      if (!out.some((one) => one.file === place.file && one.line === place.line)) out.push({ file: place.file, line: place.line });
    }
    reachesOut.push({ kind: kind as ReachKind, what: oneLineOf(what, READING_LIMITS.whatChars), places: out });
  }
  return { does: doesOut, reaches: reachesOut };
}

/** A kept reading, read strictly: anything off and it is not one. */
export function readKeptReading(value: unknown, copy: string): KeptSkillReading | null {
  if (!isRecord(value) || value.v !== 1 || value.copy !== copy || !COPY_HASH.test(copy)) return null;
  const { model, effort, at, read, unread } = value;
  if (!(model === null || (typeof model === "string" && MODEL.test(model)))) return null;
  if (typeof effort !== "string" || !EFFORT.test(effort) || !isIso(at)) return null;
  if (!Array.isArray(read) || !read.every((path) => typeof path === "string" && path.length <= 400) || read.length > 200) return null;
  if (!Array.isArray(unread) || unread.length > 200) return null;
  const unreadOut: UnreadFile[] = [];
  for (const one of unread) {
    if (!isRecord(one) || typeof one.path !== "string" || one.path.length > 400 || (one.why !== "not-text" && one.why !== "too-much")) return null;
    unreadOut.push({ path: one.path, why: one.why });
  }
  // The lines are not kept here: the shape and bounds are checked, and every file is one that was
  // read. Each line is checked against the copy when it is shown (shownReading).
  const answer = checkAnswerShape({ does: value.does, reaches: value.reaches }, (file) => (read.includes(file) ? Number.MAX_SAFE_INTEGER : undefined));
  if (typeof answer === "string") return null;
  return { v: 1, copy, model: model as string | null, effort, at, read: read as string[], unread: unreadOut, ...answer };
}

export function readReadingMarker(value: unknown): ReadingMarker | null {
  if (!isRecord(value) || value.v !== 1 || typeof value.runId !== "string" || !RUN_ID.test(value.runId) || !isIso(value.at)) return null;
  if (typeof value.by !== "string" || value.by.length > 100) return null;
  const marker: ReadingMarker = { v: 1, runId: value.runId, at: value.at, by: value.by };
  if (value.failed !== undefined) {
    const failed = value.failed;
    if (!isRecord(failed) || !(READING_FAILED as readonly string[]).includes(String(failed.why)) || !isIso(failed.at)) return null;
    marker.failed = { why: failed.why as ReadingFailure, at: failed.at };
  }
  return marker;
}

/** What the page is told, from what is kept: the reading, else the marker as it stands now. */
export function readingViewOf(kept: KeptSkillReading | null, marker: ReadingMarker | null, files: readonly ReadCopyFile[] | null, now: number): ReadingView {
  if (kept !== null) {
    const shown = files === null ? null : shownReading(kept, files);
    if (shown !== null) return { state: "kept", reading: shown };
    return { state: "failed", why: READING_FAILED_WORDS.unreadable };
  }
  if (marker === null) return { state: "none" };
  if (marker.failed) return { state: "failed", why: READING_FAILED_WORDS[marker.failed.why] };
  if (now - Date.parse(marker.at) > READING_WAIT_MS) return { state: "failed", why: READING_FAILED_WORDS.timeout };
  return { state: "reading", since: marker.at };
}

/** Who read, as the page says it. */
export function readerName(model: string | null, effort: string): string {
  const level = effort === "xhigh" ? "Extra high" : `${effort.charAt(0).toUpperCase()}${effort.slice(1)}`;
  return `Codex${model ? ` (${model})` : ""} · ${level} effort`;
}

/**
 * The reading as the page shows it: each place with its line taken from Autopilot's copy. Null
 * when a place does not match the copy: a reading that does not fit its copy is not shown.
 */
export function shownReading(kept: KeptSkillReading, files: readonly ReadCopyFile[]): ShownReading | null {
  const texts = new Map(files.filter((file) => file.text !== null).map((file) => [file.path, linesOf(file.text!)]));
  const reaches: ShownReach[] = [];
  for (const reach of kept.reaches) {
    const places: ShownPlace[] = [];
    for (const place of reach.places) {
      const lines = texts.get(place.file);
      const line = lines?.[place.line - 1];
      if (line === undefined || !kept.read.includes(place.file)) return null;
      places.push({ ...place, text: oneLineOf(line, READING_LIMITS.lineChars) });
    }
    reaches.push({ kind: reach.kind, what: reach.what, places });
  }
  // The kinds in the list's order, so the page reads the same each time.
  reaches.sort((a, b) => REACH_KINDS.indexOf(a.kind) - REACH_KINDS.indexOf(b.kind));
  return { does: kept.does, reaches, by: readerName(kept.model, kept.effort), effort: kept.effort, at: kept.at, read: kept.read, unread: kept.unread };
}

/** The page's words for the files Codex did not read. */
export function unreadWords(unread: readonly UnreadFile[]): string | null {
  if (unread.length === 0) return null;
  return `Codex did not read: ${unread.map((one) => `${one.path} (${one.why === "not-text" ? "not text" : "past what Codex is given"})`).join(", ")}. Read these yourself.`;
}

export const READING_SAID = {
  needed: "Codex reads a skill before it can be added. Ask Codex to read it first.",
  reading: "Codex is still reading this skill. It can be added once the reading is kept.",
  kept: "Codex has read this skill already.",
  busy: "Codex is reading this skill now.",
  noCopy: "Autopilot's copy of this skill cannot be read. Look at the address again.",
} as const;
