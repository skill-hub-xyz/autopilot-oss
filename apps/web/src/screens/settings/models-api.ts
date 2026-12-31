import { MODELS_PATHS, type ModelCheck, type ModelCheckRequest, type ModelIdRequest, type ModelsRow, type ModelsSettingsData } from "@autopilot/core/screens";
import { ApiError, apiGet, apiPost } from "../../api/client";

/** Settings, Models' calls to the server (packages/core/src/screens/models.ts), and the outline each answer must have. */

export const MODELS_KEY = MODELS_PATHS.read;

/**
 * What a failed check says when it never reported, in the server's words
 * (apps/api/src/web/settings/models.ts): the page says it in its own way.
 */
export const CHECK_LOST = "The check did not report back in time, so the model was not added.";

/** The server's refusals the page says in its own words. Every other one is its own sentence, shown as it is. */
const MODELS_REFUSED: Readonly<Record<string, string>> = {
  "Autopilot has no bucket to keep the setting in yet": "Models cannot be saved yet: Autopilot has no bucket to keep them in.",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isRow = (value: unknown): value is ModelsRow =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.name === "string" &&
  (value.from === "shipped" || value.from === "added") &&
  typeof value.isDefault === "boolean";

const isCheck = (value: unknown): value is ModelCheck =>
  isRecord(value) &&
  typeof value.id === "string" &&
  typeof value.name === "string" &&
  (value.state === "running" || value.state === "passed" || value.state === "failed") &&
  (typeof value.said === "string" || value.said === null) &&
  typeof value.by === "string" &&
  typeof value.startedAt === "string" &&
  (typeof value.endedAt === "string" || value.endedAt === null);

const isModelsSettings = (body: unknown): body is ModelsSettingsData =>
  isRecord(body) && body.v === 1 && Array.isArray(body.models) && body.models.every(isRow) && (body.check === null || isCheck(body.check));

export const getModelsSettings = (signal?: AbortSignal) => apiGet(MODELS_KEY, isModelsSettings, signal);

const isOk = (body: unknown): body is { ok: true } => isRecord(body) && body.ok === true;

/** A POST of Settings, Models: a refusal is the server's own sentence, written for the person, shown as it is. */
async function post(path: string, request: ModelCheckRequest | ModelIdRequest): Promise<void> {
  try {
    await apiPost(path, request, isOk, MODELS_REFUSED);
  } catch (cause) {
    if (cause instanceof ApiError && cause.status !== null && cause.status >= 400 && cause.status < 500 && cause.said) {
      // "admins only" and the like already read in the person's words.
      throw cause.message.startsWith("The server answered") ? new ApiError(cause.said, cause.status, cause.said) : cause;
    }
    throw cause;
  }
}

/** Starts the check of a model; once it passes, the model is added by itself. */
export const checkModel = (request: ModelCheckRequest) => post(MODELS_PATHS.check, request);

/** Takes an added model off the list. */
export const removeModel = (id: string) => post(MODELS_PATHS.remove, { id });

/** New tickets start on this model, at the effort kept. */
export const makeDefaultModel = (id: string) => post(MODELS_PATHS.default, { id });
