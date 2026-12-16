/**
 * Which Claude model a run's Claude Code works with, and how much effort it puts in. A person
 * picks both on the Send sheet, for one ticket, and every run of that ticket uses them: its
 * plan, each part, and any try again. Without a pick, a run uses the default: Opus 5.5 at max.
 *
 * Browser-safe: the Send sheet, the control function and the worker all read this list.
 */

/** The models a person may pick, the default first. Claude Code takes each by its full name. */
export const CLAUDE_MODELS = [
  { id: "claude-opus-5-5", name: "Opus 5.5" },
  { id: "claude-sonnet-5-5", name: "Sonnet 5.5" },
  { id: "claude-haiku-5-5", name: "Haiku 5.5" },
] as const;

export type ClaudeModel = (typeof CLAUDE_MODELS)[number]["id"];

/** Claude Code's effort levels, as its `--effort` flag takes them, the most first. */
export const CLAUDE_EFFORTS = ["max", "xhigh", "high", "medium", "low"] as const;

export type ClaudeEffort = (typeof CLAUDE_EFFORTS)[number];

export interface ClaudeChoice {
  model: ClaudeModel;
  effort: ClaudeEffort;
  /**
   * The repository's skill the runs load first, by its name. Left out, Autopilot decides:
   * Claude uses a skill of the repository when one fits, or none.
   */
  skill?: string;
}

/** What a run uses when nobody picked: the most capable model, at the most effort. */
export const DEFAULT_CLAUDE: Readonly<ClaudeChoice> = { model: "claude-opus-5-5", effort: "max" };

export const isClaudeModel = (value: unknown): value is ClaudeModel =>
  CLAUDE_MODELS.some((model) => model.id === value);

export const isClaudeEffort = (value: unknown): value is ClaudeEffort =>
  (CLAUDE_EFFORTS as readonly unknown[]).includes(value);

/** A model as people name it, such as "Opus 5.5". */
export const claudeModelName = (model: ClaudeModel): string =>
  CLAUDE_MODELS.find((known) => known.id === model)?.name ?? model;

/** Each effort level, as people say it. */
export const CLAUDE_EFFORT_NAMES: Readonly<Record<ClaudeEffort, string>> = {
  max: "Max effort",
  xhigh: "Extra high effort",
  high: "High effort",
  medium: "Medium effort",
  low: "Low effort",
};

/** A pick as people say it: "Opus 5.5 · Max effort". */
export const claudeChoiceName = (choice: ClaudeChoice): string =>
  `${claudeModelName(choice.model)} · ${CLAUDE_EFFORT_NAMES[choice.effort]}`;
