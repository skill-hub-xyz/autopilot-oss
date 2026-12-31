/**
 * The frame's Claude models in this page's copy of core: put in force as each frame arrives
 * (useShell.ts), so every rule and name that comes from core (Settings, Skills' check of the
 * author, an earlier model's next one, a model's name) agrees with what the pickers list, the
 * models an admin added in Settings, Models too. A frame without them (an older control
 * function) puts nothing in force: what comes with Autopilot.
 */
import { isClaudeEffort, keptOfFrame, setKeptClaudeModels, type ModelsFrame } from "@autopilot/core/screens";
import type { ShellData } from "../api/types";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isOption = (value: unknown): value is { id: string; name: string } =>
  isRecord(value) && typeof value.id === "string" && typeof value.name === "string";

/** Whether a frame's models have the outline the pages need. */
export function isModelsFrame(value: unknown): value is ModelsFrame {
  if (!isRecord(value) || !isRecord(value.claude)) return false;
  const { models, default: start, names } = value.claude;
  return (
    Array.isArray(models) &&
    models.length > 0 &&
    models.every(isOption) &&
    isRecord(start) &&
    typeof start.model === "string" &&
    isClaudeEffort(start.effort) &&
    isRecord(names) &&
    Object.values(names).every((name) => typeof name === "string")
  );
}

/** Puts a frame's models in force in this page's copy of core; one without them, nothing. */
export function holdFrameModels(shell: Pick<ShellData, "models">): void {
  setKeptClaudeModels(isModelsFrame(shell.models) ? keptOfFrame(shell.models) : null);
}
