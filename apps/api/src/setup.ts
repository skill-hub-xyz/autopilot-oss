import { repositories } from "@autopilot/core";
import type { SetupItem } from "@autopilot/core";
import type { BoardIssue } from "@autopilot/connectors/linear";
import { safeReason } from "./errors";
import { readNote, type NoteKind } from "./messages";
import type { Deps } from "./ports";

/**
 * Home's setup checklist: each connection Autopilot uses, and how it stands. Only what was
 * seen counts. Linear, GitHub and ECS are asked live. Claude and Codex are used by the
 * worker alone, with keys this function cannot read, so they count once a run has shown
 * them working: Autopilot's own notes on its tickets say so. Figma counts once its server
 * passed its test in Settings. When Settings cannot say, Figma is not known, not missing.
 */

/** How long ECS's answer is reused. */
export const AWS_TTL_MS = 60_000;

/** The notes that mean Claude did its part: a plan, a pull request, or a run with nothing to change. */
const CLAUDE_WORKED: readonly NoteKind[] = ["planned", "pr_opened", "no_changes"];
/**
 * The worker ends its account of a pull request with the Codex check's verdict. The last
 * such line counts: the worker writes it after anything the agent wrote.
 */
const CODEX_LINE = /^>\s*Codex check(?:: (?:approve|request changes|ran)| did not run: *(.*))/gim;

interface Seen {
  key: string;
  at: string;
  kind: NoteKind;
  body: string;
}

const time = (iso: string) => Date.parse(iso) || 0;

/** Every note Autopilot wrote on the tickets, newest first. */
function notesOf(issues: readonly BoardIssue[]): Seen[] {
  const seen: Seen[] = [];
  for (const issue of issues) {
    for (const raw of issue.notes) {
      const note = readNote(raw.body);
      if (note) seen.push({ key: issue.identifier, at: raw.createdAt, kind: note.kind, body: raw.body });
    }
  }
  return seen.sort((a, b) => time(b.at) - time(a.at));
}

/** How the last Codex check went, from the newest pull request note that says. */
function codexOf(notes: readonly Seen[]): SetupItem {
  for (const note of notes) {
    if (note.kind !== "pr_opened") continue;
    const lines = [...note.body.matchAll(CODEX_LINE)];
    const last = lines[lines.length - 1];
    if (!last) continue;
    if (last[1] === undefined) {
      return { key: "codex", state: "connected", detail: `Reviewed ${note.key}'s pull request`, at: note.at };
    }
    const reason = last[1].trim().replace(/\s+/g, " ").slice(0, 120);
    return {
      key: "codex",
      state: "missing",
      detail: `Did not run on ${note.key}${reason ? `: ${reason}` : ""}`,
      at: note.at,
    };
  }
  return { key: "codex", state: "unchecked", detail: "Checked at the first pull request" };
}

/** Figma as Settings has it: connected, not set up, or not known. */
function figmaOf(connected: boolean | null): SetupItem {
  if (connected === true) return { key: "figma", state: "connected", detail: "Runs can read its designs" };
  if (connected === false) return { key: "figma", state: "missing", detail: "Not connected to Autopilot" };
  return { key: "figma", state: "unchecked", detail: "Not known: Settings could not be read" };
}

const repositoriesWord = (count: number) => (count === 1 ? "1 repository" : `${count} repositories`);

export function setupOf(input: {
  issues: readonly BoardIssue[];
  teamKey: string;
  /** GitHub has answered: now, or before. */
  github: boolean;
  /** ECS answered: or, without AWS, the runner (runnerOf). */
  aws: boolean;
  /** Where workers run without AWS. Left out or null: ECS. */
  runner?: RunnerName | null;
  /** Figma's server passed its test. Null: not known. */
  figma: boolean | null;
}): SetupItem[] {
  const notes = notesOf(input.issues);
  const claude = notes.find((note) => CLAUDE_WORKED.includes(note.kind));
  return [
    input.teamKey
      ? { key: "linear", state: "connected", detail: `Team ${input.teamKey}` }
      : { key: "linear", state: "missing", detail: "No team set: Settings, Connectors" },
    repositories().length === 0
      ? { key: "github", state: "missing", detail: "No repositories yet: Settings, Repositories" }
      : input.github
        ? { key: "github", state: "connected", detail: repositoriesWord(repositories().length) }
        : { key: "github", state: "unchecked", detail: "Could not be reached" },
    claude
      ? { key: "claude", state: "connected", detail: `Last worked on ${claude.key}`, at: claude.at }
      : { key: "claude", state: "unchecked", detail: "Checked at the first run" },
    codexOf(notes),
    figmaOf(input.figma),
    runnerItem(input.aws, input.runner ?? null),
  ];
}

/** Where an install without AWS runs its workers, as its cards name it. */
export type RunnerName = "Docker" | "Kubernetes";

/** The runner's name, by the install's runtime (runtime.ts). Null on AWS, where workers run on ECS. */
export const runnerOf = (runtime: "aws" | "docker" | "kubernetes" | undefined): RunnerName | null =>
  runtime === "docker" ? "Docker" : runtime === "kubernetes" ? "Kubernetes" : null;

/** Where workers run: ECS, or the install's own runner without AWS. */
function runnerItem(answers: boolean, runner: RunnerName | null): SetupItem {
  if (runner === null) {
    return answers ? { key: "aws", state: "connected", detail: "Workers run on ECS" } : { key: "aws", state: "unchecked", detail: "ECS could not be reached" };
  }
  if (!answers) return { key: "aws", name: runner, state: "unchecked", detail: `${runner} could not be reached` };
  return { key: "aws", name: runner, state: "connected", detail: runner === "Docker" ? "Workers run in containers on this machine" : "Workers run as jobs in Autopilot's namespace" };
}

/** Whether ECS answers the worker's questions. Asked at most once a minute. */
export async function awsAnswers(deps: Deps): Promise<boolean> {
  const kept = deps.webMemory.aws;
  if (kept && deps.now() - kept.at < AWS_TTL_MS) return kept.ok;
  let ok = false;
  try {
    await deps.launcher.countRunning();
    ok = true;
  } catch (error) {
    deps.recent.note("GET /api/home", `ECS could not be asked: ${safeReason(error)}`);
  }
  deps.webMemory.aws = { at: deps.now(), ok };
  return ok;
}
