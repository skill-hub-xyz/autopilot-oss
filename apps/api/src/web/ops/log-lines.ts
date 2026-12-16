import {
  LOG_LIMITS,
  REDACTED,
  cleanKeepingColour,
  cutColour,
  redact,
  type LogLine,
} from "@autopilot/core";

/**
 * What a run's log does to every line before a page gets it, for GitHub's logs and agent
 * workers' alike: credentials out, colour kept and nothing else of the kind, cut to size, and
 * the answer kept small.
 */

/**
 * The longest line kept to be cleaned. A page shows a line's first LOG_LIMITS.lineChars
 * characters only, so this is far more than is ever shown, colour codes and all.
 */
export const RAW_LINE_CHARS = 64_000;

/**
 * A line as the page gets it: cleaned of credentials while it is whole, then cut. A credential
 * that colour codes split is found in the plain text, and the line then loses its colour.
 */
export function cleanLine(text: string): string {
  return cutColour(
    cleanKeepingColour(text, (plain) => redact(plain)),
    LOG_LIMITS.lineChars,
  );
}

const KEY_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
const KEY_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/;
/** A line of a key's body (PEM wraps at 64, OpenSSH at 70), of an encrypted key's headers, or a blank line. */
const KEY_LINE = /^\s*(?:[A-Za-z0-9+/]{1,76}={0,2}|(?:Proc-Type|DEK-Info): ?[A-Za-z0-9,-]{1,120})?\s*$/;

/**
 * Private keys printed over many lines. The masking knows a key by its first line, and a log
 * is cleaned a line at a time, so the lines of its body would get through. Read in order, a
 * line that begins a key and every line of it after, to its end line, are left out whole. A
 * key that stops before its end line ends at the first line that cannot be part of it. A key
 * begun and ended on one line, as JSON writes one, is the masking's to clean.
 */
export class KeyGuard {
  private inKey = false;

  /** Whether this line, the next in order, is part of a private key. Give it as plain text. */
  hides(plain: string): boolean {
    if (this.inKey) {
      if (KEY_END.test(plain)) {
        this.inKey = false;
        return true;
      }
      if (KEY_LINE.test(plain)) return true;
      this.inKey = false;
    }
    const begin = KEY_BEGIN.exec(plain);
    if (!begin || KEY_END.test(plain.slice(begin.index))) return false;
    this.inKey = true;
    return true;
  }
}

/** A line's text once it is known to be part of a private key. */
export const HIDDEN = REDACTED;

/**
 * Calls `onLine` with each line of a text that comes in pieces, without its line break. A line
 * longer than RAW_LINE_CHARS is given cut to that, and the rest of it is passed over.
 */
export async function eachLine(pieces: AsyncIterable<string>, onLine: (line: string) => void): Promise<void> {
  let line = "";
  let full = false;
  const add = (part: string) => {
    if (full || part === "") return;
    line += part;
    if (line.length > RAW_LINE_CHARS) {
      line = line.slice(0, RAW_LINE_CHARS);
      full = true;
    }
  };
  for await (const piece of pieces) {
    let start = 0;
    for (let at = piece.indexOf("\n"); at !== -1; at = piece.indexOf("\n", start)) {
      add(piece.slice(start, at));
      onLine(line);
      line = "";
      full = false;
      start = at + 1;
    }
    add(piece.slice(start));
  }
  if (line !== "") onLine(line);
}

/** The lines of a text, without CR LF's CR: a line break is a line break, from any system. */
export function splitLines(text: string): string[] {
  const lines = text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** What a line weighs in the answer, in bytes: all of it as JSON, its number and marks too. */
export function lineBytes(line: LogLine): number {
  return Buffer.byteLength(JSON.stringify(line), "utf8") + 1;
}

/** One step's lines before the answer is fitted: its last ones, and how many it has in all. */
export interface StepDraft {
  lines: LogLine[];
  total: number;
  failed: boolean;
}

/** One step's lines as the answer gives them. */
export interface StepLines {
  /** The step's number, as LogStep.number. */
  number: number;
  lines: LogLine[];
  cut: number;
}

/**
 * Each step's last lines, LOG_LIMITS.stepLines at most, the whole within LOG_LIMITS.answerBytes.
 * When they do not all fit, every step keeps the same number of its last lines, as many as fit,
 * and the failed step then takes what room is left. So it keeps the most. A line weighs what it
 * takes in the answer, which keeps the answer far under what Lambda may send.
 */
export function fitSteps(
  steps: readonly StepDraft[],
  budget: number = LOG_LIMITS.answerBytes,
  maxLines: number = LOG_LIMITS.stepLines,
): { lines: LogLine[]; cut: number }[] {
  const tails = steps.map((step) => step.lines.slice(-maxLines));
  // What the last k lines of each step weigh, for every k.
  const weights = tails.map((lines) => {
    const sums = [0];
    for (let k = 1; k <= lines.length; k++) sums.push(sums[k - 1]! + lineBytes(lines[lines.length - k]!));
    return sums;
  });
  const weightAt = (each: number) => weights.reduce((sum, sums) => sum + sums[Math.min(each, sums.length - 1)]!, 0);
  let keep = tails.map((lines) => lines.length);
  if (weightAt(maxLines) > budget) {
    let low = 0;
    let high = maxLines;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (weightAt(mid) <= budget) low = mid;
      else high = mid - 1;
    }
    keep = tails.map((lines) => Math.min(lines.length, low));
    const failed = steps.findIndex((step) => step.failed);
    if (failed !== -1) {
      let room = budget - weightAt(low);
      const sums = weights[failed]!;
      let kept = keep[failed]!;
      while (kept < tails[failed]!.length) {
        const next = sums[kept + 1]! - sums[kept]!;
        if (next > room) break;
        room -= next;
        kept += 1;
      }
      keep[failed] = kept;
    }
  }
  return steps.map((step, i) => {
    const lines = keep[i] === 0 ? [] : tails[i]!.slice(tails[i]!.length - keep[i]!);
    return { lines, cut: step.total - lines.length };
  });
}

/** What a step's lines weigh, for the stores of finished logs. */
export const stepsBytes = (steps: readonly { lines: readonly LogLine[] }[]) =>
  steps.reduce((sum, step) => sum + step.lines.reduce((size, line) => size + lineBytes(line), 0), 0);
