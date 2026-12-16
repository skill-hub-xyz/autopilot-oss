import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import {
  FIGMA_LINK,
  repositories,
  answersIn,
  isFigmaServer,
  type FigmaSource,
  type RunInput,
  type RunSources,
} from "@autopilot/core";
import { usableServers } from "./mcp";

/**
 * The rules file a run is told to read first (see agentPrompt, rule 1). Claude Code does not
 * load it by itself: project settings are off (see claude.ts).
 */
export const RULES_FILE = "CLAUDE.md";

/**
 * What a coding run works from, for the live run screen's Working from: the answers the
 * ticket's description holds, the comments the run reads, the repository's rules file and
 * Figma. Read in the runner's clone, at the base commit, which the agent's copy is made from.
 */
export async function sourcesOf(
  input: RunInput,
  clone: string,
  tokens: Readonly<Record<string, string>> = {},
): Promise<RunSources> {
  return {
    answers: answersIn(input.issue.description),
    // As the prompt gives them (see requestedBlocks): an empty one is not given.
    comments: (input.requested ?? []).filter((text) => text.trim() !== "").length,
    rules: (await rulesFileIn(clone)) ? RULES_FILE : null,
    figma: figmaFor(input, tokens),
  };
}

/**
 * Figma for this run: see FigmaSource. A linked design comes first, whatever the repository:
 * a backend ticket may link one too, and Settings may give its repository Figma. Without a
 * link, the backend needs none.
 */
export function figmaFor(
  input: Pick<RunInput, "issue" | "repo" | "tools">,
  tokens: Readonly<Record<string, string>> = {},
): FigmaSource {
  if (FIGMA_LINK.test(input.issue.description)) {
    // Only a Figma server Claude Code can be given counts: one whose token this worker lacks,
    // or holds for another address, is left out (see withTools). A gate that cannot open is
    // known only when Claude Code starts: the runner says so then.
    return usableServers(input.tools ?? [], tokens).servers.some(isFigmaServer) ? "design" : "unreachable";
  }
  const target = repositories().find((repo) => repo.owner === input.repo.owner && repo.name === input.repo.name);
  return target?.kind === "backend" ? "not_ui" : "none";
}

/**
 * Whether the clone has the rules file at its root: a file, or a link to a file inside the
 * clone, which the agent's copy has too. A link that leads out of the clone is not, whatever
 * is at the other end: the runner reports nothing about anything outside the repository.
 */
async function rulesFileIn(clone: string): Promise<boolean> {
  try {
    const root = await realpath(clone);
    const file = await realpath(path.join(clone, RULES_FILE));
    if (!file.startsWith(root + path.sep)) return false;
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}
