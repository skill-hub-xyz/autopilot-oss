/**
 * Settings, Models: the Claude models a ticket can be sent with. The ones that come with
 * Autopilot (../claude.ts) are always there; an admin adds another by its id, on the day a lab
 * releases it, with no new release of Autopilot. A model is added only after a quick check: one
 * small worker task asks Claude for one word on that model, through the sign-in the runs use.
 *
 * This file is the contract between the control function and the web app: the list every page
 * gets with the frame (ShellData.models), what Settings, Models reads and posts, and the few
 * rules both sides must apply alike. Browser-safe.
 */
import {
  CLAUDE_MODELS,
  DEFAULT_CLAUDE,
  EARLIER_CLAUDE_MODELS,
  MODEL_ID_MAX,
  defaultClaude,
  isModelId,
  keptClaudeModels,
  type ClaudeEffort,
  type KeptClaudeModels,
} from "../claude";

/** A model's id may be MODEL_ID_MAX long and has a model's shape (isModelId, both in ../claude.ts, which needs them too). */
export { MODEL_ID_MAX, isModelId };

/** A model's name may be this long. */
export const MODEL_NAME_MAX = 40;

/** Whether this is a name a person may give a model: one line of 1 to MODEL_NAME_MAX characters, no control characters. */
export const isModelName = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length >= 1 && value.trim().length <= MODEL_NAME_MAX && !/[\u0000-\u001f\u007f]/.test(value);

/**
 * A name to offer for an id while a person types it: "claude-opus-5-7" gives "Opus 5.7",
 * "claude-sonnet-5-6[1m]" gives "Sonnet 5.6 (1m)". An id it cannot read gives the id itself.
 */
export function suggestModelName(id: string): string {
  const found = /^(?:[a-z0-9.]+\.)?claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-[a-z0-9:.-]*)?(?:\[([A-Za-z0-9]+)\])?$/.exec(id);
  if (!found) return id.slice(0, MODEL_NAME_MAX);
  const [, family = "", major = "", minor, mark] = found;
  const name = `${family.charAt(0).toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ""}${mark ? ` (${mark})` : ""}`;
  return name.slice(0, MODEL_NAME_MAX);
}

/** One model a person may pick. */
export interface ModelOption {
  id: string;
  /** As people name it: "Opus 5.7". */
  name: string;
}

/**
 * The models, as every page gets them with the frame (ShellData.models). A frame without it is
 * an older control function's: the page then goes by SHIPPED_MODELS.
 */
export interface ModelsFrame {
  claude: {
    /** What a person may pick, in the order shown: the ones that come with Autopilot, then the added ones. */
    models: ModelOption[];
    /** What a new ticket starts on unless a person picks. */
    default: { model: string; effort: ClaudeEffort };
    /**
     * The name of every model Autopilot knows, by id: the ones offered, the earlier ones, and
     * added ones since removed. What happened is named by this ("Opus 5.5"); an id not here
     * is shown as it is.
     */
    names: Record<string, string>;
  };
}

/** The list of an install where nobody added a model: what comes with Autopilot. */
export const SHIPPED_MODELS: ModelsFrame = {
  claude: {
    models: CLAUDE_MODELS.map((model) => ({ id: model.id, name: model.name })),
    default: { model: DEFAULT_CLAUDE.model, effort: DEFAULT_CLAUDE.effort },
    names: Object.fromEntries([...CLAUDE_MODELS, ...EARLIER_CLAUDE_MODELS].map((model) => [model.id, model.name])),
  },
};

/**
 * The list in force in this process, as the frame carries it: what comes with Autopilot, then
 * what an admin added (setKeptClaudeModels, in ../claude.ts). With nothing kept, SHIPPED_MODELS.
 */
export function keptModelsFrame(): ModelsFrame {
  const kept = keptClaudeModels();
  const offered = [...CLAUDE_MODELS, ...kept.added].map((model) => ({ id: model.id, name: model.name }));
  return {
    claude: {
      models: offered,
      default: defaultClaude(),
      names: Object.fromEntries([...kept.removed, ...EARLIER_CLAUDE_MODELS, ...offered].map((model) => [model.id, model.name])),
    },
  };
}

/**
 * The kept list a frame's models stand for: the way back from keptModelsFrame, for the web app
 * to put in force (setKeptClaudeModels) as the frame arrives, so that core's rules and names
 * there agree with what its pickers list. Added: the offered ones that do not come with
 * Autopilot; removed: the ones it names that are neither offered nor known to this build; the
 * default: the frame's, while it is offered.
 */
export function keptOfFrame(frame: ModelsFrame): KeptClaudeModels {
  const shipped = new Set<string>([...CLAUDE_MODELS, ...EARLIER_CLAUDE_MODELS].map((model) => model.id));
  const offered = new Set(frame.claude.models.map((model) => model.id));
  return {
    added: frame.claude.models.filter((model) => !shipped.has(model.id)).map(({ id, name }) => ({ id, name })),
    removed: Object.entries(frame.claude.names)
      .filter(([id]) => !offered.has(id) && !shipped.has(id))
      .map(([id, name]) => ({ id, name })),
    default: offered.has(frame.claude.default.model) ? frame.claude.default.model : null,
  };
}

/** A model as people name it, by a frame's list: "Opus 5.7". An id the list does not know is shown as it is. */
export const modelNameIn = (models: ModelsFrame, id: string): string => models.claude.names[id] ?? id;

/** Whether a person may pick this model now, by a frame's list. */
export const isOfferedIn = (models: ModelsFrame, id: unknown): id is string =>
  typeof id === "string" && models.claude.models.some((model) => model.id === id);

/** One row of Settings, Models. */
export interface ModelsRow extends ModelOption {
  /** "shipped": it comes with Autopilot, and is not removed here. "added": a person added it. */
  from: "shipped" | "added";
  /** Whether a new ticket starts on it unless a person picks. Exactly one row has it. */
  isDefault: boolean;
  /** An added one: who added it (GitHub login) and when (ISO 8601). */
  addedBy?: string;
  addedAt?: string;
}

/**
 * The check of a model a person asked to add: the last one started. "running": the worker task
 * is asking Claude (about a minute where a container has to start). "passed": Claude answered on
 * that model, and the model was added. "failed": it was not added; `said` is why, in the
 * lab's or the worker's own words, cleaned of every secret.
 */
export interface ModelCheck {
  id: string;
  name: string;
  state: "running" | "passed" | "failed";
  said: string | null;
  /** Who started it (GitHub login), and when. ISO 8601. */
  by: string;
  startedAt: string;
  /** When it ended. Null while it runs. */
  endedAt: string | null;
}

/** GET /api/settings/models (an admin's). */
export interface ModelsSettingsData {
  v: 1;
  models: ModelsRow[];
  /** The last check, until a newer one starts. Null: none was ever started. */
  check: ModelCheck | null;
}

/**
 * Settings, Models' calls. Each POST's body is JSON, and each answers `{ ok: true }` or a
 * refusal `{ error }` in plain words the page shows as it is. The id travels in the body, never
 * in the path: an id may hold a dot, a colon or a bracket.
 * - check: `{ id, name }`. Starts the check; when it passes, the model is added by itself.
 * - remove: `{ id }`. An added model only. A ticket that kept it starts on the default from then
 *   on; a run already going finishes on it; what happened keeps its name.
 * - default: `{ id }`. A model on the list. New tickets start on it, at the effort kept.
 */
export const MODELS_PATHS = {
  read: "/api/settings/models",
  check: "/api/settings/models/check",
  remove: "/api/settings/models/remove",
  default: "/api/settings/models/default",
} as const;

export interface ModelCheckRequest {
  id: string;
  name: string;
}

export interface ModelIdRequest {
  id: string;
}
