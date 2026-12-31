/**
 * A newer version of a skill from outside (docs/skills-from-outside.md, step 4): how Autopilot
 * learns that the source has one, how two versions of a skill's folder are compared, what Codex
 * says changed in what the skill tells the agent, and the words the pages use.
 *
 * Nothing moves by itself. The tick only learns that a newer commit exists; a person opens its
 * page, which reads and keeps the new copy, and a person moves to it.
 *
 * Everything a skill holds is the outside world's: compared and shown as text, never followed.
 *
 * Browser-safe: no Node imports.
 */
import { COPY_HASH, MAX_IMPORTED_RECORDS, oneLineOf, type ImportedSkillRecord, type ReadCopyFile, type SkillLicence, type SkillSource } from "./skill-import";
import { READING_FAILED_WORDS, readReadingMarker, type ReadingMarker, type ReadingView } from "./skill-reading";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isIso = (value: unknown): value is string => typeof value === "string" && value.length <= 40 && !Number.isNaN(Date.parse(value));
const COMMIT = /^[0-9a-f]{40}$/;
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const DAY_MS = 24 * 60 * 60_000;

/* ------------------------------------------------------------------ comparing lines */

/** One line of a comparison, with its number in the old and the new version; or a gap between two changes. */
export type DiffLine = { kind: "same" | "add" | "del"; old: number | null; new: number | null; text: string } | { kind: "gap" };

export const DIFF_LIMITS = {
  /** The most lines either side may have to be compared line by line. */
  lines: 5_000,
  /** The most lines added and removed together: past it, the two are too different to compare in a bounded time. */
  edits: 1_500,
  /** Unchanged lines shown around each change. */
  context: 3,
} as const;

/** The lines of a text, as numbered on the page: 1 is the first; a last newline makes no line. */
export function textLines(text: string): string[] {
  const lines = text.split(/\r\n|\n|\r/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 1 && lines[0] === "") return [];
  return lines;
}

type Edit = { kind: "same" | "add" | "del"; a: number; b: number };

/**
 * What a comparison may still do, shared by every file of one comparison of two copies: each
 * step of the search, each line walked along a diagonal, and each number kept for the way back
 * counts one. Spent, the files not yet compared are left out (FileChange.left).
 */
export interface ComparisonWork {
  left: number;
}

/**
 * The most work one comparison of two copies does, all files together. One file at the line and
 * edit limits needs about a third of it, so SKILL.md (compared first) is always compared; two
 * copies of many files each too different to compare spend it after a few, and the rest are left
 * out, so one page's answer stays a fraction of a second of work.
 */
export const COMPARISON_WORK = 25_000_000;

/**
 * The shortest list of lines added and removed that makes `a` into `b` (Myers' comparison), or
 * null when it needs more than `maxEdits`: the work is bounded by (lines on both sides) × maxEdits.
 * "spent" when `work` ran out first. Each step keeps only the part of the search the way back reads.
 */
function shortestEdits(a: readonly string[], b: readonly string[], maxEdits: number, work: ComparisonWork): Edit[] | null | "spent" {
  const n = a.length;
  const m = b.length;
  const limit = Math.min(maxEdits, n + m);
  const offset = limit + 1;
  const v = new Int32Array(2 * limit + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= limit; d++) {
    // The diagonals step d reads, -d-1 to d+1: trace[d][i] is v[offset - d - 1 + i].
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    work.left -= 2 * d + 3;
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!) ? v[offset + k + 1]! : v[offset + k - 1]! + 1;
      let y = x - k;
      const from = x;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      work.left -= 1 + x - from;
      if (x >= n && y >= m) return backtrack(trace, n, m, d);
      if (work.left < 0) return "spent";
    }
  }
  return null;
}

function backtrack(trace: readonly Int32Array[], n: number, m: number, last: number): Edit[] {
  const out: Edit[] = [];
  let x = n;
  let y = m;
  for (let d = last; d > 0; d--) {
    // Diagonal k of step d is at index k + d + 1 of its part of the search.
    const t = trace[d]!;
    const at = (k: number) => t[k + d + 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push({ kind: "same", a: x - 1, b: y - 1 });
      x--;
      y--;
    }
    if (x === prevX) out.push({ kind: "add", a: x, b: y - 1 });
    else out.push({ kind: "del", a: x - 1, b: y });
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    out.push({ kind: "same", a: x - 1, b: y - 1 });
    x--;
    y--;
  }
  return out.reverse();
}

/**
 * Two texts compared line by line: each change with a few unchanged lines around it, and a gap
 * where unchanged lines are left out. Null when either is too long, or the two too different, to
 * compare in a bounded time.
 */
export function diffLines(before: string, after: string, context: number = DIFF_LIMITS.context): DiffLine[] | null {
  const lines = diffWithin(before, after, { left: Number.POSITIVE_INFINITY }, context);
  return lines === "spent" ? null : lines;
}

/** As diffLines, out of a comparison's shared work: "spent" when it ran out first. */
function diffWithin(before: string, after: string, work: ComparisonWork, context: number = DIFF_LIMITS.context): DiffLine[] | null | "spent" {
  const a = textLines(before);
  const b = textLines(after);
  if (a.length > DIFF_LIMITS.lines || b.length > DIFF_LIMITS.lines) return null;
  if (work.left < 0) return "spent";
  const edits = shortestEdits(a, b, DIFF_LIMITS.edits, work);
  if (edits === null || edits === "spent") return edits;
  const lines: Exclude<DiffLine, { kind: "gap" }>[] = edits.map((edit) =>
    edit.kind === "same"
      ? { kind: "same", old: edit.a + 1, new: edit.b + 1, text: a[edit.a]! }
      : edit.kind === "add"
        ? { kind: "add", old: null, new: edit.b + 1, text: b[edit.b]! }
        : { kind: "del", old: edit.a + 1, new: null, text: a[edit.a]! },
  );
  // Keep the changes and `context` unchanged lines on each side of each; a gap for the rest.
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, index) => {
    if (line.kind === "same") return;
    for (let at = Math.max(0, index - context); at <= Math.min(lines.length - 1, index + context); at++) keep[at] = true;
  });
  const out: DiffLine[] = [];
  let skipped = false;
  lines.forEach((line, index) => {
    if (!keep[index]) {
      skipped = true;
      return;
    }
    if (skipped && out.length > 0) out.push({ kind: "gap" });
    skipped = false;
    out.push(line);
  });
  return out;
}

/* ------------------------------------------------------------------ comparing two copies */

/** One file that differs between two versions of a skill. */
export interface FileChange {
  path: string;
  status: "added" | "removed" | "changed";
  /** A program in the new version (for one removed: in the old). */
  program: boolean;
  /** It was a program in the old version. */
  wasProgram: boolean;
  /** Its text on each side, when it is text there: it is compared line by line. */
  text: boolean;
  bytes: { from: number | null; to: number | null };
  /** The lines, as compared. Null when it is not text, or too large or too different (then `whole`). */
  lines: DiffLine[] | null;
  /** Too large or too different to compare: the new text as it now is, whole. Null otherwise. */
  whole: string | null;
  /**
   * Its lines are left out: the comparison as a whole had passed COMPARISON_BYTES, or used up its
   * work (COMPARISON_WORK) before this file. Path, status, program flags and sizes stay; lines and
   * whole are null.
   */
  left?: true;
}

export interface CopyComparison {
  files: FileChange[];
  /** Programs the new version adds: new files, or files that became programs. */
  programsAdded: string[];
  /** Programs in both whose bytes changed. */
  programsChanged: string[];
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, i) => byte === b[i]);
const allLines = (text: string, kind: "add" | "del"): DiffLine[] =>
  textLines(text).map((line, index) => (kind === "add" ? { kind, old: null, new: index + 1, text: line } : { kind, old: index + 1, new: null, text: line }));

/**
 * The most a comparison's lines and texts may come to, as JSON, all files together: the page's
 * answer must fit the control function's 6 MB. Past it, a file keeps its path, status, program
 * flags and sizes, and nothing of its text.
 */
export const COMPARISON_BYTES = 2_000_000;

/** A file's change as JSON, in bytes: what it adds to the page's answer. */
const sizeOf = (change: FileChange) => new TextEncoder().encode(JSON.stringify(change)).length;

/** Two versions of a skill's folder, file by file: what was added, removed or changed, and the programs among them. */
export function compareCopies(from: readonly ReadCopyFile[], to: readonly ReadCopyFile[], limit: number = COMPARISON_BYTES, budget: number = COMPARISON_WORK): CopyComparison {
  const work: ComparisonWork = { left: budget };
  const before = new Map(from.map((file) => [file.path, file]));
  const after = new Map(to.map((file) => [file.path, file]));
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => (a === "SKILL.md" ? -1 : b === "SKILL.md" ? 1 : a < b ? -1 : a > b ? 1 : 0));
  const files: FileChange[] = [];
  for (const path of paths) {
    const old = before.get(path);
    const now = after.get(path);
    if (old && now && old.program === now.program && sameBytes(old.data, now.data)) continue;
    const bytes = { from: old ? old.data.length : null, to: now ? now.data.length : null };
    if (!old && now) {
      const text = now.text !== null;
      const lines = text && textLines(now.text!).length <= DIFF_LIMITS.lines ? allLines(now.text!, "add") : null;
      files.push({ path, status: "added", program: now.program, wasProgram: false, text, bytes, lines, whole: text && lines === null ? now.text : null });
      continue;
    }
    if (old && !now) {
      // Every line removed, however many: listing them needs no comparison, and the bound on the
      // whole comparison's size leaves out what does not fit.
      const text = old.text !== null;
      files.push({ path, status: "removed", program: old.program, wasProgram: old.program, text, bytes, lines: text ? allLines(old.text!, "del") : null, whole: null });
      continue;
    }
    const text = old!.text !== null && now!.text !== null;
    const lines = text ? diffWithin(old!.text!, now!.text!, work) : null;
    if (lines === "spent") {
      files.push({ path, status: "changed", program: now!.program, wasProgram: old!.program, text, bytes, lines: null, whole: null, left: true });
      continue;
    }
    files.push({ path, status: "changed", program: now!.program, wasProgram: old!.program, text, bytes, lines, whole: text && lines === null ? now!.text : null });
  }
  // Past the bound, a file's lines are left out; every file stays named, and so does every program.
  let used = 0;
  for (const [index, change] of files.entries()) {
    if (change.left) {
      used += sizeOf(change);
      continue;
    }
    const size = sizeOf(change);
    if (used + size <= limit) {
      used += size;
      continue;
    }
    const bare: FileChange = { ...change, lines: null, whole: null, left: true };
    used += sizeOf(bare);
    files[index] = bare;
  }
  return {
    files,
    programsAdded: files.filter((file) => file.status !== "removed" && file.program && !file.wasProgram).map((file) => file.path),
    programsChanged: files.filter((file) => file.status === "changed" && file.program && file.wasProgram && file.bytes.from !== null).map((file) => file.path),
  };
}

/** The most of the difference Codex is given, in bytes. */
export const DIFFERENCE_BYTES = 200_000;

/**
 * The difference as Codex is given it: plain text Autopilot made, a file at a time, each line
 * marked + (added), - (removed) or a space (unchanged), cut at DIFFERENCE_BYTES with a line that
 * says so. The worker fences it as data; nothing of it is an instruction.
 */
export function differenceText(comparison: CopyComparison, limit: number = DIFFERENCE_BYTES): string {
  const parts: string[] = [];
  let used = 0;
  const encoder = new TextEncoder();
  const room = 120;
  const push = (line: string): boolean => {
    const size = encoder.encode(line).length + 1;
    if (used + size > limit - room) return false;
    used += size;
    parts.push(line);
    return true;
  };
  const lineOf = (line: DiffLine) => (line.kind === "gap" ? "..." : `${line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "} ${line.text}`);
  let whole = true;
  for (const file of comparison.files) {
    const what = [
      file.status,
      file.program ? (file.wasProgram || file.status === "removed" ? "a program" : "now a program") : file.wasProgram ? "no longer a program" : null,
    ]
      .filter(Boolean)
      .join(", ");
    const lines = file.left
      ? [`(left out: the difference is longer than Autopilot shows; ${file.bytes.from ?? 0} bytes before, ${file.bytes.to ?? 0} bytes now)`]
      : !file.text
      ? [`(not text: ${file.bytes.from ?? 0} bytes before, ${file.bytes.to ?? 0} bytes now)`]
      : file.lines !== null
        ? file.lines.map(lineOf)
        : ["(too large or too different to compare line by line: its whole new text follows)", ...textLines(file.whole ?? "").map((line) => `+ ${line}`)];
    whole = [`=== ${file.path} (${what})`, ...lines].every(push);
    if (!whole) break;
  }
  if (!whole) parts.push("(the rest of the difference is left out: it is longer than Autopilot gives)");
  return parts.join("\n");
}

/* ------------------------------------------------------------------ what Codex says changed */

export const CHANGE_LIMITS = {
  /** The most lines of what changed in what the skill tells the agent. */
  lines: 12,
  chars: 200,
} as const;

/** Where what Codex says changed between two copies is kept: once per pair, apart from the copies' own readings. */
export const changeKey = (from: string, to: string): string => `config/skills/changes/${from}-${to}.json`;
/** The marker of one being made. */
export const changeMarkerKey = (from: string, to: string): string => `config/skills/changes/${from}-${to}.asking.json`;

/**
 * Codex's answer, checked: `{"changed": [...]}`, one to CHANGE_LIMITS.lines lines, each made one
 * line and cut to CHANGE_LIMITS.chars. A string says what is wrong.
 */
export function checkChangeLines(value: unknown): string[] | string {
  if (!isRecord(value)) return "the answer is not an object";
  if (Object.keys(value).some((key) => key !== "changed")) return "the answer has fields it should not";
  const { changed } = value;
  if (!Array.isArray(changed)) return "changed must be a list";
  if (changed.length > CHANGE_LIMITS.lines) return `changed has more than ${CHANGE_LIMITS.lines} lines`;
  const out: string[] = [];
  for (const line of changed) {
    if (typeof line !== "string") return "each line of changed must be text";
    const one = oneLineOf(line, CHANGE_LIMITS.chars);
    if (one !== "") out.push(one);
  }
  if (out.length === 0) return "changed says nothing";
  return out;
}

/** What Codex said changed, as kept. */
export interface KeptChange {
  v: 1;
  from: string;
  to: string;
  lines: string[];
  model: string | null;
  effort: string;
  at: string;
}

const MODEL = /^[A-Za-z0-9._:-]{1,80}$/;
const EFFORT = /^[a-z]{1,20}$/;

/** A kept change, read strictly. */
export function readKeptChange(value: unknown, from: string, to: string): KeptChange | null {
  if (!isRecord(value) || value.v !== 1 || value.from !== from || value.to !== to || !COPY_HASH.test(from) || !COPY_HASH.test(to)) return null;
  const { model, effort, at } = value;
  if (!(model === null || (typeof model === "string" && MODEL.test(model)))) return null;
  if (typeof effort !== "string" || !EFFORT.test(effort) || !isIso(at)) return null;
  const lines = checkChangeLines({ changed: value.lines });
  if (typeof lines === "string") return null;
  return { v: 1, from, to, lines, model: model as string | null, effort, at };
}

/** What the page is told about the change's lines: kept, being written, failed, or none yet. */
export type ChangeView =
  | { state: "kept"; lines: string[]; by: string; at: string }
  | { state: "reading"; since: string }
  | { state: "failed"; why: string }
  | { state: "none" };

export { readReadingMarker as readChangeMarker };

/** The view, from what is kept. A marker is the reading's own shape, with its waits and failures. */
export function changeViewOf(kept: KeptChange | null, marker: ReadingMarker | null, now: number, waitMs: number, by: (model: string | null, effort: string) => string): ChangeView {
  if (kept !== null) return { state: "kept", lines: kept.lines, by: by(kept.model, kept.effort), at: kept.at };
  if (marker === null) return { state: "none" };
  if (marker.failed) return { state: "failed", why: READING_FAILED_WORDS[marker.failed.why] };
  if (now - Date.parse(marker.at) > waitMs) return { state: "failed", why: READING_FAILED_WORDS.timeout };
  return { state: "reading", since: marker.at };
}

/* ------------------------------------------------------------------ what the checks learn */

/** Where what the checks learn is kept: apart from the record of imported skills, which only a person's act writes. */
export const NEWER_KEY = "config/skills/newer.json";

/** How often one source folder is asked about. */
export const CHECK_EVERY_MS = DAY_MS;
/** The most skills asked about in one tick. */
export const CHECKS_PER_TICK = 3;
/** The most one check may take. */
export const CHECK_MS = 5_000;
/** The most commits kept that changed nothing in a skill's files. */
const QUIET_KEPT = 20;

/** What a person read of the newer version, when they opened its page. */
export interface NewerFetched {
  commit: string;
  committedAt: string;
  /** The new copy's key, when it could be read and kept. */
  copy: string | null;
  /** Why it cannot be moved to (a rule of a skill's folder broken, another name): said on the page. */
  refused: string | null;
  /** What the record takes on a move: from the new copy, as Look reads one. */
  description: string | null;
  asksToUse: string | null;
  licence: SkillLicence | null;
  counts: { files: number; bytes: number; programs: number } | null;
  by: string;
  at: string;
}

/** One imported skill's checks. */
export interface NewerCheck {
  /** The import's name. */
  name: string;
  /** Its source, as sourceKeyOf says it: another source of the same name starts afresh. */
  source: string;
  /** Learned once: whether its ref is a branch (asked about) or fixed (a tag or a commit, never asked). Null: not learned yet. */
  ref: "branch" | "fixed" | null;
  /** When it was last asked about. */
  askedAt: string | null;
  /** The last answer's ETag, sent with the next ask. */
  etag: string | null;
  /** The newest commit on its branch that touches its folder. */
  newest: { commit: string; at: string } | null;
  /** When its source last could not be read (gone, renamed away, no longer public). Null: it was read. */
  gone: string | null;
  /** Commits that changed nothing in its files: no mark for them. */
  quiet: string[];
  fetched: NewerFetched | null;
}

export interface NewerDoc {
  v: 1;
  /** GitHub refused for its rate: nothing is asked before this. */
  pausedUntil: string | null;
  checks: NewerCheck[];
}

/** A source as one key: owner, repository, folder and ref, in lower case where GitHub ignores case. */
export const sourceKeyOf = (source: SkillSource): string => `${source.owner.toLowerCase()}/${source.repo.toLowerCase()}/${source.path}@${source.ref ?? ""}`;

/** A ref that is a commit's whole id: fixed by the person's own choice, never asked about. */
export const isCommitRef = (ref: string | null): boolean => ref !== null && COMMIT.test(ref);

const isLine = (value: unknown, max: number) => typeof value === "string" && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);

function readFetched(value: unknown): NewerFetched | null | undefined {
  if (value === null) return null;
  if (!isRecord(value)) return undefined;
  const { commit, committedAt, copy, refused, description, asksToUse, licence, counts, by, at } = value;
  if (typeof commit !== "string" || !COMMIT.test(commit) || !isIso(committedAt) || !isIso(at) || typeof by !== "string" || !LOGIN.test(by)) return undefined;
  if (copy !== null && (typeof copy !== "string" || !COPY_HASH.test(copy))) return undefined;
  if (refused !== null && !isLine(refused, 600)) return undefined;
  if (description !== null && !isLine(description, 300)) return undefined;
  if (asksToUse !== null && !isLine(asksToUse, 300)) return undefined;
  let lic: SkillLicence | null = null;
  if (licence !== null) {
    if (!isRecord(licence) || !["skill", "folder", "repository", "none"].includes(String(licence.where))) return undefined;
    if (licence.name !== null && !isLine(licence.name, 80)) return undefined;
    if (licence.file !== undefined && !isLine(licence.file, 100)) return undefined;
    lic = { name: licence.name as string | null, where: licence.where as SkillLicence["where"], ...(typeof licence.file === "string" ? { file: licence.file } : {}) };
  }
  let cnt: NewerFetched["counts"] = null;
  if (counts !== null) {
    if (!isRecord(counts) || ![counts.files, counts.bytes, counts.programs].every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 1_000_000)) return undefined;
    cnt = { files: counts.files as number, bytes: counts.bytes as number, programs: counts.programs as number };
  }
  return {
    commit,
    committedAt,
    copy: copy as string | null,
    refused: refused as string | null,
    description: description as string | null,
    asksToUse: asksToUse as string | null,
    licence: lic,
    counts: cnt,
    by,
    at,
  };
}

/** What the checks learned, or null when it cannot be read: then it is learned again from nothing. */
export function readNewerDoc(value: unknown): NewerDoc | null {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.checks) || value.checks.length > MAX_IMPORTED_RECORDS) return null;
  if (value.pausedUntil !== null && !isIso(value.pausedUntil)) return null;
  const checks: NewerCheck[] = [];
  for (const one of value.checks) {
    if (!isRecord(one)) return null;
    const { name, source, ref, askedAt, etag, newest, gone, quiet } = one;
    if (typeof name !== "string" || name.length > 100 || typeof source !== "string" || source.length > 1_200) return null;
    if (ref !== null && ref !== "branch" && ref !== "fixed") return null;
    if (askedAt !== null && !isIso(askedAt)) return null;
    if (etag !== null && !isLine(etag, 200)) return null;
    if (newest !== null && (!isRecord(newest) || typeof newest.commit !== "string" || !COMMIT.test(newest.commit) || !isIso(newest.at))) return null;
    if (gone !== null && !isIso(gone)) return null;
    if (!Array.isArray(quiet) || quiet.length > QUIET_KEPT || !quiet.every((commit) => typeof commit === "string" && COMMIT.test(commit))) return null;
    const fetched = readFetched(one.fetched ?? null);
    if (fetched === undefined) return null;
    checks.push({
      name,
      source,
      ref,
      askedAt: askedAt as string | null,
      etag: etag as string | null,
      newest: newest === null ? null : { commit: (newest as { commit: string }).commit, at: (newest as { at: string }).at },
      gone: gone as string | null,
      quiet: [...(quiet as string[])],
      fetched,
    });
  }
  return { v: 1, pausedUntil: value.pausedUntil as string | null, checks };
}

/** The check of this import, when it is this source's. */
export const checkOf = (doc: NewerDoc | null, record: Pick<ImportedSkillRecord, "name" | "source">): NewerCheck | undefined =>
  doc?.checks.find((one) => one.name === record.name && one.source === sourceKeyOf(record.source));

/** A fresh check of an import: nothing learned yet. */
export const freshCheck = (record: Pick<ImportedSkillRecord, "name" | "source">): NewerCheck => ({
  name: record.name,
  source: sourceKeyOf(record.source),
  ref: isCommitRef(record.source.ref) ? "fixed" : record.source.ref === null ? "branch" : null,
  askedAt: null,
  etag: null,
  newest: null,
  gone: null,
  quiet: [],
  fetched: null,
});

/** A commit that changed nothing in the skill's files: kept, so it is never marked again. */
export const withQuiet = (check: NewerCheck, commit: string): NewerCheck => ({ ...check, quiet: [...check.quiet.filter((one) => one !== commit), commit].slice(-QUIET_KEPT) });

/** Whether an import is due to be asked about now: a branch's, not asked in a day, and GitHub not paused. */
export function dueForCheck(record: ImportedSkillRecord, check: NewerCheck | undefined, doc: NewerDoc | null, now: number): boolean {
  if (record.removed !== undefined || isCommitRef(record.source.ref)) return false;
  if (doc?.pausedUntil && Date.parse(doc.pausedUntil) > now) return false;
  if (check === undefined) return true;
  if (check.ref === "fixed") return false;
  return check.askedAt === null || now - Date.parse(check.askedAt) >= CHECK_EVERY_MS;
}

/** The imports to ask about this tick: the ones asked longest ago (or never) first, at most CHECKS_PER_TICK. */
export function dueChecks(records: readonly ImportedSkillRecord[], doc: NewerDoc | null, now: number, most: number = CHECKS_PER_TICK): ImportedSkillRecord[] {
  return records
    .filter((record) => dueForCheck(record, checkOf(doc, record), doc, now))
    .sort((a, b) => {
      const at = (record: ImportedSkillRecord) => {
        const asked = checkOf(doc, record)?.askedAt;
        return asked ? Date.parse(asked) : -1;
      };
      return at(a) - at(b) || (a.name < b.name ? -1 : 1);
    })
    .slice(0, most);
}

/**
 * The newer version the record's mark names: the newest commit touching its folder when it is not
 * the one kept, is later than it, and is not one known to change nothing. Null: no mark.
 */
export function newerOf(record: Pick<ImportedSkillRecord, "name" | "source" | "commit" | "committedAt">, check: NewerCheck | undefined): { commit: string; at: string } | null {
  if (check === undefined || check.ref === "fixed" || check.newest === null) return null;
  const { commit, at } = check.newest;
  if (commit === record.commit || check.quiet.includes(commit)) return null;
  if (Date.parse(at) <= Date.parse(record.committedAt)) return null;
  return { commit, at };
}

/** What the skill's page says of the checks: a fixed version, or a source that could not be read and when. */
export function watchOf(record: Pick<ImportedSkillRecord, "source">, check: NewerCheck | undefined): "fixed" | { goneOn: string } | null {
  if (isCommitRef(record.source.ref) || check?.ref === "fixed") return "fixed";
  if (check?.gone) return { goneOn: check.gone };
  return null;
}

/* ------------------------------------------------------------------ the page */

/** GET /api/settings/skills/imported/:name/newer */
export interface NewerVersionData {
  name: string;
  source: SkillSource;
  /** The version kept. */
  from: { commit: string; at: string; copy: string };
  /** The newest commit the source has, as the checks or the page's opening found it. Null: none newer known. */
  to: { commit: string; at: string } | null;
  /**
   * `unread`: the page has not been opened since the check found it, so nothing of it is read
   * yet; the page reads it (a POST) when it opens. `read`: the new copy is kept and compared.
   * `refused`: it was read and cannot be moved to (why says). `same`: it changes nothing in the
   * skill's files. `none`: there is no newer version.
   */
  state: "unread" | "read" | "refused" | "same" | "none";
  /** Under `refused`: the reason, in words. */
  refused: string | null;
  /** Under `read` (and `refused` when a copy was kept): the files that differ. */
  comparison: CopyComparison | null;
  /** Under `read`: Codex's reading of the new copy, as any copy's. */
  reading: ReadingView | null;
  /** Under `read`: what changed in what it tells the agent. */
  change: ChangeView | null;
  /** Under `read`: the new copy's key, which Move sends. */
  copy: string | null;
}

export const NEWER_SAID = {
  mark: "A newer version exists.",
  see: "See what changed",
  fixed: "Added at a fixed version, a commit or a tag of your choosing, so Autopilot does not look for a newer one.",
  never: (commit: string) => `Autopilot never moves a skill by itself. Until you do, every run uses ${commit.slice(0, 7)}.`,
  runsKeep: "Runs under way keep the version they started with.",
  otherName: (named: string, name: string) => `The newer version names itself ${named}, not ${name}. Add it as a skill of its own.`,
  youKeep: (commit: string) => `You keep ${commit.slice(0, 7)}.`,
  same: "The source's newest commit changes nothing in this skill.",
  none: "There is no newer version of this skill.",
  notRead: "The newer version has not been read yet. Open its page again.",
  changed: "The source has moved on since this page was read. Open it again.",
  readingNeeded: "Codex reads the new version before you can move to it. Ask Codex to read it first.",
  reading: "Codex is still reading the new version. You can move to it once the reading is kept.",
  unreadable: "What Autopilot learned of newer versions cannot be read. It is learned again within a day.",
  programAdded: (path: string) => `A program was added: ${path}`,
  programChanged: (path: string) => `A program changed: ${path}`,
  noProgram: "No program was added.",
  filesChanged: (count: number, from: string, to: string) => `${count === 1 ? "1 file" : `${count} files`} changed from ${from.slice(0, 7)} to ${to.slice(0, 7)}.`,
  leftOut: (from: number | null, to: number | null) =>
    `Too long to show with the rest of the change. ${from === null ? `${to ?? 0} bytes` : to === null ? `${from} bytes` : `${from} bytes before, ${to} bytes now`}.`,
  tooLarge: "Too large or too different to compare line by line. Shown whole, as it now is.",
  notText: (from: number | null, to: number | null) =>
    `Not text, so not shown. ${from === null ? `${to ?? 0} bytes` : to === null ? `${from} bytes` : `${from} bytes before, ${to} bytes now`}.`,
} as const;
