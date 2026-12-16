import { EXPLAIN_LIMITS, EXPLAIN_WORDS, isRecord, type FixExplained } from "@autopilot/core";
import type { ClaudeOutcome } from "./claude";
import { newMark } from "./prompt";

/**
 * What an explanation of a fix is, as Claude Code hands it back: to the explain task a person
 * starts from the ticket's page (modes/explain.ts), and to a coding run that explains its own fix
 * before its pull request (steps/explain.ts). Both ask for it in the same words (WRITE_RULES,
 * fieldsWords), check it against the same caps (overCaps), and send a long one back once to be
 * shortened (shortenPrompt). The control function cuts and cleans every text.
 */

/** The longest the schema's list of paths may be: the schema is one argument, and Linux limits one to 128 KiB. */
const MAX_SCHEMA_PATHS = 32_000;

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * The shape an explanation is handed back in. The paths the diff changes are written into the
 * schema each time, unless there are too many to fit in one argument; they are checked anyway
 * (by the control function for a task, by the runner for a run's own).
 */
export function explainSchema(paths: readonly string[]) {
  const line = (maxLength: number) => ({ type: "string", maxLength });
  const listed = paths.length > 0 && JSON.stringify(paths).length <= MAX_SCHEMA_PATHS;
  return {
    type: "object",
    properties: {
      summary: line(EXPLAIN_LIMITS.summary),
      problem: line(EXPLAIN_LIMITS.problem),
      now: { type: "array", maxItems: EXPLAIN_LIMITS.now, items: line(EXPLAIN_LIMITS.nowItem) },
      flow: line(EXPLAIN_LIMITS.flow),
      check: { type: "array", maxItems: EXPLAIN_LIMITS.check, items: line(EXPLAIN_LIMITS.checkItem) },
      files: {
        type: "array",
        maxItems: Math.min(paths.length, EXPLAIN_LIMITS.files),
        items: {
          type: "object",
          properties: {
            path: listed ? { type: "string", enum: [...paths] } : line(1_000),
            note: line(EXPLAIN_LIMITS.note),
          },
          required: ["path", "note"],
          additionalProperties: false,
        },
      },
    },
    required: ["summary", "problem", "now", "flow", "check", "files"],
    additionalProperties: false,
  };
}

export type ExplainReport = Required<Pick<FixExplained, "summary" | "problem" | "now" | "flow" | "files" | "check">>;

/** Reads what Claude Code answered. Undefined when it is not an explanation. */
export function readExplainReport(value: unknown): ExplainReport | undefined {
  if (!isRecord(value)) return undefined;
  const { summary, problem, now, flow, files, check } = value;
  if (typeof summary !== "string" || typeof problem !== "string" || typeof flow !== "string") return undefined;
  if (!strings(now) || !strings(check) || !Array.isArray(files)) return undefined;
  const entries = files.flatMap((file: unknown) =>
    isRecord(file) && typeof file.path === "string" && typeof file.note === "string" ? [{ path: file.path, note: file.note }] : [],
  );
  if (entries.length !== files.length) return undefined;
  return { summary, problem, now, flow, files: entries, check };
}

/** The answer with each text passed through `clean`: credentials out, before it goes anywhere, even back to Claude Code. */
export function cleanedReport(report: ExplainReport, clean: (text: string) => string): ExplainReport {
  return {
    summary: clean(report.summary),
    problem: clean(report.problem),
    now: report.now.map(clean),
    flow: clean(report.flow),
    files: report.files.map((file) => ({ path: file.path, note: clean(file.note) })),
    check: report.check.map(clean),
  };
}

/** It says what the change does and what was wrong: an answer without them is no explanation. */
export function saysEnough(report: ExplainReport): boolean {
  return report.summary.trim() !== "" && report.problem.trim() !== "" && report.now.some((line) => line.trim() !== "");
}

// --- how it is asked for ------------------------------------------------------------------

/**
 * How to write it, for both writers. From the "explain-code" example of Claude Code's skills
 * documentation it takes the picture (flow) and the gotcha (check), and an everyday comparison
 * only where it really helps; not the walk through the code, which is what made it long.
 */
export const WRITE_RULES = `How to write it

The person who reads this runs the product. They know what it does for its users, not how its code is built. In under a minute they want to know what the change does, and whether anything needs a look before they merge.

- Write about behaviour: what a person can now do, or will now see. Not how the code does it.
- In summary, problem, now, flow and check: no function, method, type, variable, table, column, field or file names, no status codes, no code, and no backticks. Name a screen or a route the way a person would say it ("the admin upload", "the invite sheet").
- Short sentences and everyday words. Where a plain word exists, use it instead of jargon.
- No praise, no hedging, and nothing the reader would not miss. Shorter is better.
- An everyday comparison only when it makes the point clearer in fewer words. Usually leave it out.`;

/** The fields, as both writers ask for them. `files` is said of the files: how many, and where to find them all. */
export function fieldsWords(files: string): string {
  const w = EXPLAIN_WORDS;
  return `When you finish, report these fields:
- summary: in one line, what the change does, for a person using the product. One sentence, at most ${w.summary} words.
- problem: before this change, what a person could not do, or what went wrong for them. At most ${w.problem} short sentences.
- now: what it does now: ${w.nowMin} to ${EXPLAIN_LIMITS.now} lines, each one plain sentence of at most ${w.nowItem} words, about behaviour.
- flow: a small picture in plain text of the path through the change: three to seven steps, a few plain words each, joined by " → ". Leave out formats and limits; those belong in now. For example: "number as typed → tidy it → is the sender a member? → keep the invite, once per circle". One line, or up to ${w.flowLines} short lines when it branches; at most ${w.flowLine} characters a line. Leave it empty when there is no path worth drawing.
- check: up to ${EXPLAIN_LIMITS.check} things to do before merging, each one sentence of at most ${w.checkItem} words: what a reviewer should try by hand, or the one choice in the change that could surprise them. Where the change leaves undone something the ticket asks for, say so here. Only what matters before this merge, not work planned for after it. Leave it empty when there is nothing.
- files: one entry for each file the diff changes, in the order a reviewer should read them, each with a note of at most ${w.note} words on what that file is for in this change. Give each file's path exactly as the diff names it after the change. The path goes in path, never in the note.${files}`;
}

// --- how it is checked ----------------------------------------------------------------------

const words = (text: string) => text.trim().split(/\s+/).filter((word) => word !== "").length;
const sentences = (text: string) => text.trim().split(/(?<=[.!?])\s+/).filter((part) => part !== "").length;

/** What reads as code in a sentence for a person, with what to call it. */
const CODE: readonly [RegExp, string][] = [
  [/`[^`]*`?/, "backticks"],
  [/\b[A-Za-z_]\w*\(\)/, "a function"],
  [/\b[a-z]+\.[A-Z]\w*/, "a code name"],
  [/\b[a-z][a-z0-9]*[A-Z]\w*/, "a code name"],
  [/\b[A-Za-z0-9]+_[A-Za-z0-9_]+\b/, "a code name"],
  [/\b[\w-]+\/[\w./-]*\.[a-z]{1,5}\b/, "a file's path"],
  [/\b(?:GET|POST|PUT|PATCH|DELETE)\s+\/\S*/, "a raw route"],
  [/(?:^|\s)\/api\/\S*/, "a raw route"],
  [/\b(?:HTTP|status|code)\s*[1-5]\d\d\b|\b[1-5]\d\d\s+(?:OK|Created|Bad Request|Unauthorized|Forbidden|Not Found|Conflict|Payload|Unprocessable|Too Many|Internal)\b/i, "a status code"],
];

/** The first piece of code in a text, with what to call it, or null. */
function codeIn(said: string): string | null {
  // Product names that look like code to the patterns.
  const text = said.replace(/\b(?:iOS|iPadOS|iPhone|iPad|macOS|watchOS|tvOS|iCloud|eBay)\b/g, "");
  for (const [pattern, what] of CODE) {
    const found = pattern.exec(text);
    if (found) return `${what} (${found[0].trim()})`;
  }
  return null;
}

/**
 * Where an answer breaks the caps it was asked to keep, one plain sentence each for Claude to fix.
 * Empty when it keeps them all.
 */
export function overCaps(report: ExplainReport): string[] {
  const w = EXPLAIN_WORDS;
  const broken: string[] = [];
  const cap = (what: string, has: number, most: number, unit: string) => {
    if (has > most) broken.push(`${what} has ${has} ${unit}; at most ${most}.`);
  };
  const plain = (what: string, text: string) => {
    const code = codeIn(text);
    if (code !== null) broken.push(`${what} names ${code}: say it in plain words.`);
  };
  cap("summary", words(report.summary), w.summary, "words");
  cap("summary", sentences(report.summary), 1, "sentences");
  plain("summary", report.summary);
  cap("problem", sentences(report.problem), w.problem, "sentences");
  plain("problem", report.problem);
  if (report.now.length < w.nowMin) broken.push(`now has ${report.now.length} lines; give ${w.nowMin} to ${EXPLAIN_LIMITS.now}.`);
  report.now.forEach((line, index) => {
    cap(`now line ${index + 1}`, words(line), w.nowItem, "words");
    cap(`now line ${index + 1}`, sentences(line), 1, "sentences");
    plain(`now line ${index + 1}`, line);
  });
  const flow = report.flow.split("\n").filter((line) => line.trim() !== "");
  cap("flow", flow.length, w.flowLines, "lines");
  flow.forEach((line, index) => cap(`flow line ${index + 1}`, line.trim().length, w.flowLine, "characters"));
  plain("flow", report.flow);
  report.check.forEach((line, index) => {
    cap(`check line ${index + 1}`, words(line), w.checkItem, "words");
    cap(`check line ${index + 1}`, sentences(line), 1, "sentences");
    plain(`check line ${index + 1}`, line);
  });
  for (const file of report.files) cap(`the note on ${file.path}`, words(file.note), w.note, "words");
  return broken;
}

/**
 * What Claude Code is told when its answer broke some caps: shorten it, once. It is handed its own
 * answer as data, and answers in the same shape, about the same files.
 */
export function shortenPrompt(report: ExplainReport, broken: readonly string[], mark: string): string {
  return `You wrote the explanation below of a pull request, for a person who runs the product and reads it before the diff. It is too long or too technical in these places:

${broken.map((line) => `- ${line}`).join("\n")}

<answer-${mark}>
${JSON.stringify(report, null, 2)}
</answer-${mark}>

What is between the tags marked ${mark} is your own answer, as data. Write it again, fixing each place above: cut words, merge or drop lines, and replace code names with what they mean for a person using the product. Keep the meaning and every fact the reader needs; add nothing new. Keep the same files, with the same paths. You need no tool for this.

${WRITE_RULES}

${fieldsWords("")}`;
}

/**
 * The answer, kept to its caps where it can be: one that breaks any is sent back to Claude Code
 * once (`ask`), with what to shorten. The shorter answer is kept when it comes back and breaks
 * no more caps than the first; otherwise the first is. A little long beats none, so this never
 * fails.
 */
export async function keptShort(
  report: ExplainReport,
  ask: (prompt: string) => Promise<ClaudeOutcome<ExplainReport>>,
  log: { step(message: string): void },
): Promise<ExplainReport> {
  const broken = overCaps(report);
  if (broken.length === 0) return report;
  log.step(`The explanation is too long in ${broken.length} place(s): Claude Code is asked to shorten it`);
  const again = await ask(shortenPrompt(report, broken, newMark())).catch(() => null);
  if (again === null || !again.ok || !saysEnough(again.report)) {
    log.step("It was not shortened: the first answer is kept");
    return report;
  }
  const still = overCaps(again.report);
  if (still.length > broken.length) {
    log.step("The shortened answer was no better: the first answer is kept");
    return report;
  }
  log.step(still.length === 0 ? "It was shortened" : `It was shortened, and is still long in ${still.length} place(s): it is kept as it is`);
  return again.report;
}
