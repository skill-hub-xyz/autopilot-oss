/**
 * The Codex models a reviewer may be bound to (skill-library.ts says more). Apart from the rest,
 * with no imports, so that claude.ts can tell a Codex model from a Claude one. Browser-safe.
 *
 * "default" is the worker's own (its AUTOPILOT_CODEX_MODEL, or Codex's default when that is not
 * set): what reviews use today. A model is added here, one line, once it is known to work with an
 * API key.
 */
export const CODEX_MODELS = [{ id: "default", name: "Codex" }] as const;
export type CodexModel = (typeof CODEX_MODELS)[number]["id"];

export const isCodexModel = (value: unknown): value is CodexModel => CODEX_MODELS.some((model) => model.id === value);
