/**
 * Settings, Models, made up: what comes with Autopilot, and one model an admin added, a made-up
 * "Opus 5.7". The frame's data carries the list to every picker (server.ts). A check runs for a
 * few seconds, then passes for an id of the shape claude-<family>-<major>-<minor>, the only ids
 * the sample's made-up lab knows, and fails for any other. `?sample=model-running` opens with a
 * check running, `?sample=model-failed` with one that failed. What is done here is kept until the
 * page is loaded again.
 */
import {
  MODEL_NAME_MAX,
  SHIPPED_MODELS,
  isModelId,
  isModelName,
  type ClaudeEffort,
  type ModelCheck,
  type ModelsFrame,
  type ModelsRow,
  type ModelsSettingsData,
} from "@autopilot/core/screens";
import type { SampleRoute } from "./registry";

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const DAY = 86_400_000;

/** How long a sample check runs. */
export const SAMPLE_CHECK_MS = 12_000;

/** What the sample's made-up lab says of an id it does not know. */
export const SAMPLE_NOT_FOUND = "The model does not exist or you do not have access to it.";

/** The ids the made-up lab knows. */
const known = (id: string) => /^claude-[a-z]+-\d+-\d+(\[[a-z0-9]+\])?$/.test(id);

interface Added {
  id: string;
  name: string;
  addedBy: string;
  addedAt: string;
}

interface State {
  added: Added[];
  start: { model: string; effort: ClaudeEffort };
  /** Every model's name, removed ones too, by id. */
  names: Record<string, string>;
  check: ModelCheck | null;
}

let state: State | null = null;

function stateFor(scenario: string | null): State {
  if (state !== null) return state;
  const opus = { id: "claude-opus-5-7", name: "Opus 5.7", addedBy: "sample-approver", addedAt: ago(2 * DAY) };
  const added = [opus];
  const passed: ModelCheck = {
    id: opus.id,
    name: opus.name,
    state: "passed",
    said: null,
    by: opus.addedBy,
    startedAt: ago(2 * DAY + 70_000),
    endedAt: opus.addedAt,
  };
  const check: ModelCheck =
    scenario === "model-running"
      ? { id: "claude-sonnet-5-7", name: "Sonnet 5.7", state: "running", said: null, by: "sample-approver", startedAt: ago(0), endedAt: null }
      : scenario === "model-failed"
        ? {
            id: "claude-opus-6-preview",
            name: "Opus 6 preview",
            state: "failed",
            said: SAMPLE_NOT_FOUND,
            by: "sample-approver",
            startedAt: ago(5 * 60_000),
            endedAt: ago(4 * 60_000),
          }
        : passed;
  state = {
    added,
    start: { ...SHIPPED_MODELS.claude.default },
    names: { ...SHIPPED_MODELS.claude.names, ...Object.fromEntries(added.map((one) => [one.id, one.name])) },
    check,
  };
  return state;
}

/** A running check ends by itself once its time is up: passed and added, or failed. */
function settle(now: State): void {
  const check = now.check;
  if (check === null || check.state !== "running" || Date.now() - Date.parse(check.startedAt) < SAMPLE_CHECK_MS) return;
  const endedAt = new Date().toISOString();
  if (!known(check.id)) {
    now.check = { ...check, state: "failed", said: SAMPLE_NOT_FOUND, endedAt };
    return;
  }
  now.check = { ...check, state: "passed", endedAt };
  if (!now.added.some((one) => one.id === check.id)) now.added.push({ id: check.id, name: check.name, addedBy: check.by, addedAt: endedAt });
  now.names[check.id] = check.name;
}

function current(scenario: string | null): State {
  const now = stateFor(scenario);
  settle(now);
  return now;
}

const shipped = SHIPPED_MODELS.claude.models;

/**
 * A repository's author as the server sends it to the Send sheet: one nobody changed (still what
 * comes with Autopilot) follows the default kept here, as a new start would take it.
 */
export function sampleAuthor(author: { model: string; effort: string }, scenario: string | null): { model: string; effort: string } {
  const { model, effort } = SHIPPED_MODELS.claude.default;
  return author.model === model && author.effort === effort ? { ...current(scenario).start } : author;
}

/** The models as the frame's data brings them to every page. */
export function sampleModelsFrame(scenario: string | null): ModelsFrame {
  const now = current(scenario);
  return {
    claude: {
      models: [...shipped, ...now.added.map(({ id, name }) => ({ id, name }))],
      default: { ...now.start },
      names: { ...now.names },
    },
  };
}

function data(scenario: string | null): ModelsSettingsData {
  const now = current(scenario);
  const rows: ModelsRow[] = [
    ...shipped.map((one) => ({ ...one, from: "shipped" as const, isDefault: one.id === now.start.model })),
    ...now.added.map((one) => ({ ...one, from: "added" as const, isDefault: one.id === now.start.model })),
  ];
  return { v: 1, models: rows, check: now.check };
}

const idOf = (body: unknown): unknown => (typeof body === "object" && body !== null ? (body as { id?: unknown }).id : undefined);
const onList = (now: State, id: unknown) => shipped.some((one) => one.id === id) || now.added.some((one) => one.id === id);
/** Known already, as the server refuses a check of it: one on the list, or an earlier one that came with Autopilot. */
const knownAlready = (now: State, id: string) => onList(now, id) || Object.hasOwn(SHIPPED_MODELS.claude.names, id);
// The server's words (apps/api/src/web/settings/models.ts), and its statuses: 400 for what the request says, 409 for what the list says.
const refused = (error: string, status = 409) => ({ status, body: { error } });
const ok = { status: 200, body: { ok: true } };

export const MODELS_SAMPLES: readonly SampleRoute[] = [
  { method: "GET", path: "/api/settings/models", answer: ({ scenario }) => ({ status: 200, body: data(scenario) }) },
  {
    method: "POST",
    path: "/api/settings/models/check",
    answer({ body, scenario }) {
      const now = current(scenario);
      const asked = typeof body === "object" && body !== null ? (body as { id?: unknown; name?: unknown }) : {};
      if (!isModelId(asked.id)) return refused("That is not a model's id. Copy it as the lab gives it, such as claude-opus-5-7.", 400);
      if (!isModelName(asked.name)) return refused(`Give the model a name of 1 to ${MODEL_NAME_MAX} characters, on one line.`, 400);
      if (knownAlready(now, asked.id)) return refused("Autopilot knows this model already.");
      if (now.check?.state === "running") return refused("A check is running already. Wait for it to end.");
      now.check = { id: asked.id, name: asked.name.trim(), state: "running", said: null, by: "sample-approver", startedAt: new Date().toISOString(), endedAt: null };
      return ok;
    },
  },
  {
    method: "POST",
    path: "/api/settings/models/remove",
    answer({ body, scenario }) {
      const now = current(scenario);
      const id = idOf(body);
      if (!now.added.some((one) => one.id === id)) return refused("Only a model added here can be removed.", 400);
      if (id === now.start.model) return refused("This model is the default. Make another model the default first.");
      now.added = now.added.filter((one) => one.id !== id);
      return ok;
    },
  },
  {
    method: "POST",
    path: "/api/settings/models/default",
    answer({ body, scenario }) {
      const now = current(scenario);
      const id = idOf(body);
      if (typeof id !== "string" || !onList(now, id)) return refused("That model is not on the list.", 400);
      now.start = { model: id, effort: now.start.effort };
      return ok;
    },
  },
];

