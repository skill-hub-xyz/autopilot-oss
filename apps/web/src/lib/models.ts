/**
 * The Claude models as the pages name and offer them: the frame's list (GET /api/shell), which
 * holds what comes with Autopilot and what an admin added in Settings, Models. A frame without
 * it is an older control function's: the pages then go by what comes with Autopilot.
 */
import {
  CLAUDE_EFFORT_NAMES,
  SHIPPED_MODELS,
  currentClaudeModel,
  isOfferedIn,
  modelNameIn,
  usageEffortWords,
  usageModelWords,
  type ClaudeEffort,
  type ModelsFrame,
  type UsageCompany,
} from "@autopilot/core/screens";
import type { ShellData } from "../api/types";
import { isModelsFrame } from "../shell/models";
import { useShell } from "../shell/useShell";

/** The models a frame brings, or, from an older control function, what comes with Autopilot. */
export const modelsOf = (shell: Pick<ShellData, "models"> | null): ModelsFrame =>
  shell !== null && isModelsFrame(shell.models) ? shell.models : SHIPPED_MODELS;

/** The models every page goes by, as the frame has them now. */
export function useModels(): ModelsFrame {
  return modelsOf(useShell().data);
}

/** A model, by its id, as people name it: "Opus 5.7". An id the frame does not know is shown as it is. */
export function useModelName(): (id: string) => string {
  const models = useModels();
  return (id) => modelNameIn(models, id);
}

/** The pills' options: the models a person may pick, in the frame's order. */
export const modelOptions = (models: ModelsFrame): { value: string; label: string }[] =>
  models.claude.models.map((model) => ({ value: model.id, label: model.name }));

/** A model and an effort, the model by its id: any id the frame lists. */
export interface ModelPick {
  model: string;
  effort: ClaudeEffort;
}

/**
 * A kept pick as the pills show it and a send takes it: a model the frame offers is itself; one
 * that came with Autopilot and was followed by a newer one is that newer one; any other no
 * longer offered (an added model since removed) is the frame's default. The effort is kept.
 */
export function pickIn<T extends ModelPick>(models: ModelsFrame, pick: T): T {
  if (isOfferedIn(models, pick.model)) return pick;
  const next = currentClaudeModel(pick.model);
  return { ...pick, model: next !== null && isOfferedIn(models, next) ? next : models.claude.default.model };
}

/** A pick as people say it: "Opus 5.7 · Max effort". */
export const choiceNameIn = (models: ModelsFrame, pick: ModelPick): string =>
  `${modelNameIn(models, pick.model)} · ${CLAUDE_EFFORT_NAMES[pick.effort]}`;

/** A model on Usage: a Claude model by the frame's name ("Claude" when not known), anything else as core says it. */
export function usageModelNameIn(models: ModelsFrame, company: UsageCompany, model: string | null): string {
  if (company !== "anthropic") return usageModelWords(company, model);
  return model === null || model === "" ? "Claude" : modelNameIn(models, model);
}

/** A group's name on Usage: "Opus 5.7 · Max effort", "Codex's default model · High effort". */
export function usageGroupNameIn(
  models: ModelsFrame,
  group: { company: UsageCompany; model: string | null; effort: string | null },
): string {
  const effort = usageEffortWords(group.company, group.effort);
  return `${usageModelNameIn(models, group.company, group.model)}${effort === null ? "" : ` · ${effort}`}`;
}
