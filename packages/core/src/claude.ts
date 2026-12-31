/**
 * Which Claude model a run's Claude Code works with, and how much effort it puts in. A person
 * picks both on the Send sheet, for one ticket, and every run of that ticket uses them: its
 * plan, each part, and any try again. Without a pick, a run uses the default: Opus 5.6 at max.
 *
 * A model leaves the list a person picks from when a newer one takes its place, and it stays
 * known (EARLIER_CLAUDE_MODELS), so that nothing kept with it stops reading:
 * - a run already started goes on with the model it was started with (isClaudeModel);
 * - what happened is named by its own model ("Opus 5.5"), never as "Claude" (claudeModelName);
 * - a new choice, and every new start, that names it means the model that took its place, with
 *   the effort kept (currentClaudeModel).
 * Those are the models that come with Autopilot. An admin adds a newer one in Settings, Models,
 * after a quick check, with no new release (screens/models.ts): the control function reads the
 * kept list as a call comes in and puts it in force here (setKeptClaudeModels), and every rule
 * below goes by it; the web app puts the frame's list in force the same way. With nothing kept,
 * each means what it always has. The worker never has the list: it takes any model the control
 * function handed it as Claude's (trustHandedClaudeModels).
 *
 * Browser-safe: the Send sheet, the control function and the worker all read this list.
 */
import { isCodexModel } from "./codex-models";

/** A model's id may be this long. */
export const MODEL_ID_MAX = 80;

/**
 * Whether this is a model's id as a lab writes it: "claude-opus-5-7", "claude-opus-5-7[1m]",
 * "us.anthropic.claude-opus-5-7-v1:0". It starts with a letter or a digit, so it can never read
 * as a flag of the tool it is handed to. The worker gives Claude Code any id of this shape that
 * the control function hands it; whether the lab knows it is what the check finds out.
 */
export const isModelId = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MODEL_ID_MAX && /^[A-Za-z0-9][A-Za-z0-9._:@/-]*(\[[A-Za-z0-9]{1,8}\])?$/.test(value);

/** The models a person may pick, the default first. Claude Code takes each by its full name. */
export const CLAUDE_MODELS = [
  { id: "claude-opus-5-6", name: "Opus 5.6" },
  { id: "claude-sonnet-5-6", name: "Sonnet 5.6" },
  { id: "claude-haiku-5-5", name: "Haiku 5.5" },
] as const;

/**
 * Models no longer offered, each with the model that took its place (`next`: one in either
 * list; a test checks that following `next` always ends on CLAUDE_MODELS). Claude Code still
 * runs each by its full name.
 */
export const EARLIER_CLAUDE_MODELS = [
  { id: "claude-opus-5-5", name: "Opus 5.5", next: "claude-opus-5-6" },
  { id: "claude-sonnet-5-5", name: "Sonnet 5.5", next: "claude-sonnet-5-6" },
] as const;

/**
 * A model a person may pick now: one that comes with Autopilot, or one an admin added in
 * Settings, Models, by any id a lab gives it. So any string, the shipped ones named.
 */
export type OfferedClaudeModel = (typeof CLAUDE_MODELS)[number]["id"] | (string & {});

/** A model Autopilot knows: one a person may pick now, an earlier one, or one added and since removed. */
export type ClaudeModel = OfferedClaudeModel | (typeof EARLIER_CLAUDE_MODELS)[number]["id"];

/**
 * The models an admin added in Settings, Models, as the control function read them last (the web
 * app: as the frame brings them, screens/models.ts' keptOfFrame): what comes with Autopilot is
 * not in it. The worker never sets it.
 */
export interface KeptClaudeModels {
  /** Offered after the ones that come with Autopilot, in the order added. */
  added: readonly { id: string; name: string }[];
  /** Added and since removed: still known, by name; a new start on one goes on the default. */
  removed: readonly { id: string; name: string }[];
  /** The model a new ticket starts on unless a person picks, when it is on the list. Null: DEFAULT_CLAUDE's. */
  default: string | null;
}

const NOTHING_KEPT: KeptClaudeModels = { added: [], removed: [], default: null };
let kept: KeptClaudeModels = NOTHING_KEPT;

/** Puts the kept list in force for this process (the control function's copy, or the page's). Null: nothing kept. */
export function setKeptClaudeModels(next: KeptClaudeModels | null): void {
  kept = next ?? NOTHING_KEPT;
}

/** The kept list in force. */
export const keptClaudeModels = (): KeptClaudeModels => kept;

let handedTrusted = false;

/**
 * The worker's rule, switched on once where it starts (apps/worker/src/main.ts), for every mode and
 * step: a model the control function handed it (the task's own, or one in the run's settings)
 * counts as a Claude model when it has a model's shape and is not Codex's, whether or not this
 * build knows it. The control function settled it against the kept list, which the worker never
 * has: so a run on a model an admin added gets its reviews, and its settings are read whole. The
 * control function and the web app never switch it on: there, a model off the list is no model.
 */
export function trustHandedClaudeModels(trusted = true): void {
  handedTrusted = trusted;
}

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

/** A model and effort without a skill: what Autopilot's own kinds of work run on unless a person picks. */
type ClaudeDefault = Readonly<{ model: OfferedClaudeModel; effort: ClaudeEffort }>;

/** What a run uses when nobody picked: the most capable model, at the most effort. */
export const DEFAULT_CLAUDE: ClaudeDefault = { model: "claude-opus-5-6", effort: "max" };

/**
 * What a fix of a pull request's merge conflicts runs on unless the person picks (screens/
 * conflicts.ts). Putting two changes together is small work next to a ticket; Opus is there to
 * pick when a conflict is hard.
 */
export const CONFLICTS_CLAUDE: ClaudeDefault = { model: "claude-sonnet-5-6", effort: "high" };

/**
 * The model and effort the repository check runs on, whatever the ticket's own pick (plan.ts):
 * the check is a quick look, and the ticket's pick rules its coding runs. No setting for it.
 */
export const CHECK_CLAUDE: ClaudeDefault = { model: "claude-sonnet-5-6", effort: "medium" };

/** The smallest model: the worker's check of its sign-in, and its read of the plan's limits. */
export const QUICK_CLAUDE_MODEL: OfferedClaudeModel = "claude-haiku-5-5";

/**
 * What a run uses when nobody picked, as Settings, Models has it: the kept default while it is
 * on the list, at DEFAULT_CLAUDE's effort. With nothing kept, DEFAULT_CLAUDE.
 */
export const defaultClaude = (): { model: OfferedClaudeModel; effort: ClaudeEffort } => ({
  model: kept.default !== null && isOfferedClaudeModel(kept.default) ? kept.default : DEFAULT_CLAUDE.model,
  effort: DEFAULT_CLAUDE.effort,
});

/**
 * Whether this is a model Autopilot knows: one on the list, an earlier one, or one added and
 * since removed; in the worker, any it was handed (trustHandedClaudeModels). What reads a model
 * a run was started with, or names one for what happened, goes by this.
 */
export const isClaudeModel = (value: unknown): value is ClaudeModel =>
  isOfferedClaudeModel(value) ||
  EARLIER_CLAUDE_MODELS.some((model) => model.id === value) ||
  kept.removed.some((model) => model.id === value) ||
  (handedTrusted && isModelId(value) && !isCodexModel(value));

/** Whether this is a model a person may pick now: one that comes with Autopilot, or one added. */
export const isOfferedClaudeModel = (value: unknown): value is OfferedClaudeModel =>
  CLAUDE_MODELS.some((model) => model.id === value) || kept.added.some((model) => model.id === value);

/**
 * Which model a new choice of `value` means: a model on the list is itself; an earlier one is
 * the model that took its place, however many releases ago; one added and since removed is the
 * default (defaultClaude). Null for a model Autopilot does not know. Every new start, and every
 * choice as it comes in, goes by this.
 */
export function currentClaudeModel(value: unknown): OfferedClaudeModel | null {
  let model: unknown = value;
  // Each step moves one release on; the lists cannot hold a longer way than their length.
  for (let step = 0; step <= EARLIER_CLAUDE_MODELS.length; step++) {
    if (isOfferedClaudeModel(model)) return model;
    if (kept.removed.some((known) => known.id === model)) return defaultClaude().model;
    const earlier = EARLIER_CLAUDE_MODELS.find((known) => known.id === model);
    if (!earlier) return null;
    model = earlier.next;
  }
  return null;
}

/** A choice as a new start takes it: its model the one currentClaudeModel says, its effort and skill kept. */
export const currentClaudeChoice = <T extends { model: ClaudeModel }>(choice: T): T & { model: OfferedClaudeModel } => ({
  ...choice,
  // A ClaudeModel always has a current one: the lists' test sees to it.
  model: currentClaudeModel(choice.model) ?? defaultClaude().model,
});

export const isClaudeEffort = (value: unknown): value is ClaudeEffort =>
  (CLAUDE_EFFORTS as readonly unknown[]).includes(value);

/** A model as people name it, such as "Opus 5.6", "Opus 5.5" for an earlier one, or an added one's kept name. Anything else as it is. */
export const claudeModelName = (model: string): string =>
  [...CLAUDE_MODELS, ...EARLIER_CLAUDE_MODELS, ...kept.added, ...kept.removed].find((known) => known.id === model)?.name ?? model;

/** Each effort level, as people say it. */
export const CLAUDE_EFFORT_NAMES: Readonly<Record<ClaudeEffort, string>> = {
  max: "Max effort",
  xhigh: "Extra high effort",
  high: "High effort",
  medium: "Medium effort",
  low: "Low effort",
};

/** A pick as people say it: "Opus 5.6 · Max effort". */
export const claudeChoiceName = (choice: ClaudeChoice): string =>
  `${claudeModelName(choice.model)} · ${CLAUDE_EFFORT_NAMES[choice.effort]}`;
