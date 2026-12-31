import { randomBytes } from "node:crypto";
import {
  CLAUDE_MODELS,
  DEFAULT_CLAUDE,
  EARLIER_CLAUDE_MODELS,
  MODEL_NAME_MAX,
  isModelId,
  isModelName,
  isRecord,
  redact,
  setKeptClaudeModels,
  type KeptClaudeModels,
  type ModelCheck,
  type ModelsRow,
  type ModelsSettingsData,
} from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, publicBaseUrl, type HttpResponse } from "../../http";
import { launchTask } from "../../launch";
import type { Deps } from "../../ports";
import { moveStamp, sinceChange } from "../../stamp";
import type { ConfigStore } from "../../store";
import type { WebCall } from "../route";
import { TEAM_FIRST_WAIT_MS, TEAM_WAIT_MS, withinWait } from "./connector-config";
import { NO_BUCKET, upstreamAws } from "./tools";

/**
 * Settings, Models: the Claude models an admin added, on the day a lab released them, with no
 * new release of Autopilot (core's screens/models.ts is the contract with the web app). One
 * document in the bucket, config/models.json:
 *
 *   { v: 1, added: [{ id, name, by, at }], removed: [{ id, name }], default, check }
 *
 * `added`: the models people added, in the order added, with who added each (GitHub login) and
 * when. `removed`: added ones since removed, kept for their names. `default`: the model a new
 * ticket starts on unless a person picks (null: the one that comes with Autopilot). `check`: the
 * last check of a model, `{ runId, id, name, by, startedAt, state, said, endedAt }`. Nothing kept
 * is what comes with Autopilot, and so is a document whose models cannot be understood: the next
 * change writes over it. A check that cannot be understood, its times too, is read as no check,
 * and the models beside it are kept.
 *
 * A model is added only by a check that passed: one small worker task (kind "model-check",
 * tasks/model-check.ts) asks Claude for one word on it, through the sign-in the runs use, and
 * hands the answer back; the model is then added in the same write that keeps the check.
 *
 * Every copy of the function reads the list as a call comes in (applyModels): again after a few
 * seconds, and at once when the change stamp moved; afresh for each start, next part, tick and
 * Linear webhook. Core's rules for models go by it
 * (setKeptClaudeModels): what a run may start on, the default, and every model's name.
 */

const NOTE = "Settings, Models";

/** How long a check may go without its report before it reads as failed: the task's five minutes, a container's start, and room. */
export const CHECK_LOST_MS = 12 * 60_000;
/** How often a copy reads the list again when nothing has moved the stamp. */
const MODELS_TTL_MS = 15_000;
/** The most of a lab's or the worker's reason that is kept. */
const SAID_MAX = 300;

/** The refusals, as the page shows them. */
export const MODEL_ID_WRONG = "That is not a model's id. Copy it as the lab gives it, such as claude-opus-5-7.";
export const MODEL_NAME_WRONG = `Give the model a name of 1 to ${MODEL_NAME_MAX} characters, on one line.`;
export const MODEL_KNOWN = "Autopilot knows this model already.";
export const CHECKING = "A check is running already. Wait for it to end.";
export const NOT_ADDED = "Only a model added here can be removed.";
export const IS_DEFAULT = "This model is the default. Make another model the default first.";
export const NOT_ON_LIST = "That model is not on the list.";
export const SLOTS_FULL = "Every agent slot is in use. Try again when a run ends.";
export const NO_ADDRESS = "Autopilot does not know its own address yet, so no check can start.";
export const MODELS_BUSY = "Another change to the models was being saved. Try again.";
/** What a check that never reported says. */
export const CHECK_LOST = "The check did not report back in time, so the model was not added.";

interface AddedModel {
  id: string;
  name: string;
  by: string;
  at: string;
}

interface CheckRecord {
  runId: string;
  id: string;
  name: string;
  by: string;
  startedAt: string;
  state: "running" | "passed" | "failed";
  said: string | null;
  endedAt: string | null;
}

export interface ModelsDoc {
  v: 1;
  added: AddedModel[];
  removed: { id: string; name: string }[];
  default: string | null;
  check: CheckRecord | null;
}

const NOTHING_KEPT: ModelsDoc = { v: 1, added: [], removed: [], default: null, check: null };

const SHIPPED_IDS: ReadonlySet<string> = new Set([...CLAUDE_MODELS, ...EARLIER_CLAUDE_MODELS].map((model) => model.id));

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

function addedOf(value: unknown): AddedModel | null {
  if (!isRecord(value) || !isModelId(value.id) || !isModelName(value.name) || !isText(value.by) || !isText(value.at)) return null;
  return { id: value.id, name: value.name.trim(), by: value.by, at: value.at };
}

function removedOf(value: unknown): { id: string; name: string } | null {
  if (!isRecord(value) || !isModelId(value.id) || !isModelName(value.name)) return null;
  return { id: value.id, name: value.name.trim() };
}

/** Whether this is a time that can be read: an age or an end can be worked out from it. */
const isTime = (value: unknown): value is string => isText(value) && Number.isFinite(Date.parse(value));

/**
 * The kept check, or null for none. One that cannot be understood in every part, its times too,
 * is read as none: alone, never with the models kept beside it, and a new check writes over it.
 * (A running check whose start cannot be read would never run out of time, and would hold every
 * later check back.)
 */
function checkOf(value: unknown): CheckRecord | null {
  if (!isRecord(value) || !/^[0-9a-f]{12}$/.test(String(value.runId)) || !isModelId(value.id) || !isModelName(value.name)) return null;
  if (!isText(value.by) || !isTime(value.startedAt) || !["running", "passed", "failed"].includes(value.state as string)) return null;
  if (value.said !== null && typeof value.said !== "string") return null;
  if (value.endedAt !== null && !isTime(value.endedAt)) return null;
  return {
    runId: value.runId as string,
    id: value.id,
    name: value.name.trim(),
    by: value.by,
    startedAt: value.startedAt,
    state: value.state as CheckRecord["state"],
    said: value.said,
    endedAt: value.endedAt,
  };
}

/** The kept document, or nothing kept when its models cannot be understood in every part. A check that cannot be is dropped alone (checkOf). */
export function modelsDocOf(value: unknown): ModelsDoc {
  if (!isRecord(value) || value.v !== 1 || !Array.isArray(value.added) || !Array.isArray(value.removed)) return NOTHING_KEPT;
  if (value.default !== null && !isModelId(value.default)) return NOTHING_KEPT;
  const added = value.added.map(addedOf);
  const removed = value.removed.map(removedOf);
  const check = checkOf(value.check);
  if (added.includes(null) || removed.includes(null)) return NOTHING_KEPT;
  const seen = new Set<string>(SHIPPED_IDS);
  // An id is known once: one that comes with Autopilot, or a second entry for the same, is left out.
  const keptAdded = (added as AddedModel[]).filter((model) => !seen.has(model.id) && seen.add(model.id));
  const keptRemoved = (removed as { id: string; name: string }[]).filter((model) => !seen.has(model.id) && seen.add(model.id));
  return { v: 1, added: keptAdded, removed: keptRemoved, default: value.default, check };
}

/** What core's rules go by (setKeptClaudeModels). */
export const keptOf = (doc: ModelsDoc): KeptClaudeModels => ({
  added: doc.added.map(({ id, name }) => ({ id, name })),
  removed: doc.removed,
  default: doc.default,
});

/** The model a new ticket starts on, by a document: its default while on the list, else the one that comes with Autopilot. */
function defaultOf(doc: ModelsDoc): string {
  const offered = doc.default !== null && (CLAUDE_MODELS.some((model) => model.id === doc.default) || doc.added.some((model) => model.id === doc.default));
  return offered ? doc.default! : DEFAULT_CLAUDE.model;
}

/** The document and its version. Null version: nothing kept, or a store without versions. Throws when the bucket cannot be read. */
export async function readModels(store: ConfigStore): Promise<{ doc: ModelsDoc; etag: string | null }> {
  if (store.getTagged) {
    const read = await store.getTagged("models");
    return { doc: modelsDocOf(read?.value ?? null), etag: read?.etag ?? null };
  }
  return { doc: modelsDocOf(await store.get("models")), etag: null };
}

/** Writes over the version read: false, and nothing written, when another write came between. A store without versions is written as it is. */
async function writeOver(store: ConfigStore, doc: ModelsDoc, etag: string | null): Promise<boolean> {
  if (!store.getTagged || !store.putIf) {
    await store.put("models", doc);
    return true;
  }
  return (await store.putIf("models", doc, etag === null ? { ifNoneMatch: "*" } : { ifMatch: etag })) !== null;
}

/**
 * Changes the document over the version read, reading again when another write came between.
 * `change` answers the next document, a refusal in words, or null for nothing to write.
 */
async function changeModels(
  store: ConfigStore,
  change: (doc: ModelsDoc) => ModelsDoc | string | null,
): Promise<{ doc: ModelsDoc } | { refused: string } | "busy"> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { doc, etag } = await readModels(store);
    const next = change(doc);
    if (next === null) return { doc };
    if (typeof next === "string") return { refused: next };
    if (await writeOver(store, next, etag)) return { doc: next };
  }
  return "busy";
}

/** Puts a document in force on this copy at once, and tells the other copies by the stamp. */
async function inForce(deps: Deps, doc: ModelsDoc): Promise<void> {
  setKeptClaudeModels(keptOf(doc));
  await moveStamp(deps).catch(() => undefined);
  deps.webMemory.models = deps.now();
}

/**
 * Puts the list kept in Settings, Models in force for this call, as applyRepositories does the
 * repositories: read again after a few seconds, and at once when the change stamp moved. Work
 * that settles the model of a new run outside a web call (a start, a next part, the tick, Linear's
 * webhook) never sees the stamp: it reads the list afresh (`fresh`), as the limit on runs at once
 * is read before each start, so a model removed or added a moment ago on another copy is gone or
 * there. It never throws and holds nothing back: a list that cannot be read, or not in time,
 * leaves the one in force (on a new copy, what comes with Autopilot). Without a bucket, nothing
 * is kept.
 */
export async function applyModels(deps: Deps, { fresh = false }: { fresh?: boolean } = {}): Promise<void> {
  const store = deps.ui.store;
  if (!store) {
    setKeptClaudeModels(null);
    return;
  }
  const memory = deps.webMemory;
  if (!fresh && memory.models !== undefined && deps.now() - memory.models < MODELS_TTL_MS && sinceChange(deps, memory.models)) return;
  const at = deps.now();
  try {
    const read = await withinWait(readModels(store), memory.models !== undefined ? TEAM_WAIT_MS : TEAM_FIRST_WAIT_MS);
    if (read === "late") {
      memory.bucketLateAt = deps.now();
      return;
    }
    setKeptClaudeModels(keptOf(read.doc));
    memory.models = at;
  } catch (error) {
    memory.bucketLateAt = deps.now();
    deps.recent.note(NOTE, `the models could not be read, so the ones in force stay: ${safeReason(error)}`);
  }
}

/** The check as the page shows it: one that has not reported in its time has failed. */
export function checkView(check: CheckRecord | null, now: number): ModelCheck | null {
  if (!check) return null;
  const { runId: _runId, ...shown } = check;
  if (check.state === "running" && now - Date.parse(check.startedAt) > CHECK_LOST_MS) {
    return { ...shown, state: "failed", said: CHECK_LOST, endedAt: new Date(Date.parse(check.startedAt) + CHECK_LOST_MS).toISOString() };
  }
  return shown;
}

/** Whether a model is known: one that comes with Autopilot, an earlier one, or one added and not removed. */
const isKnown = (doc: ModelsDoc, id: string): boolean => SHIPPED_IDS.has(id) || doc.added.some((model) => model.id === id);

/** GET /api/settings/models */
export async function getModels({ deps }: WebCall): Promise<HttpResponse> {
  const store = deps.ui.store;
  let doc = NOTHING_KEPT;
  if (store) {
    try {
      doc = (await readModels(store)).doc;
    } catch (error) {
      deps.recent.note("GET /api/settings/models", `the models could not be read: ${safeReason(error)}`);
      return upstreamAws();
    }
  }
  // What the page shows is what this copy goes by from now on.
  setKeptClaudeModels(keptOf(doc));
  const chosen = defaultOf(doc);
  const rows: ModelsRow[] = [
    ...CLAUDE_MODELS.map((model): ModelsRow => ({ id: model.id, name: model.name, from: "shipped", isDefault: model.id === chosen })),
    ...doc.added.map((model): ModelsRow => ({ id: model.id, name: model.name, from: "added", isDefault: model.id === chosen, addedBy: model.by, addedAt: model.at })),
  ];
  return json(200, { v: 1, models: rows, check: checkView(doc.check, deps.now()) } satisfies ModelsSettingsData);
}

/** The id a body names, trimmed. */
const idIn = (body: unknown): unknown => (isRecord(body) && typeof body.id === "string" ? body.id.trim() : undefined);

/**
 * POST /api/settings/models/check: `{ id, name }`. Starts the check of a model: one at a time, and
 * of two started at once, one starts (the check is kept over the version read). When it passes,
 * the model is added by itself (tasks/model-check.ts).
 */
export async function checkModel({ body, who, deps, request }: WebCall): Promise<HttpResponse> {
  const id = idIn(body);
  if (!isModelId(id)) return json(400, { error: MODEL_ID_WRONG });
  const name = isRecord(body) ? body.name : undefined;
  if (!isModelName(name)) return json(400, { error: MODEL_NAME_WRONG });
  const store = deps.ui.store;
  if (!store) return json(409, { error: NO_BUCKET });
  const baseUrl = publicBaseUrl(request, deps.publicBaseUrl);
  if (!baseUrl) return json(409, { error: NO_ADDRESS });

  const runId = randomBytes(6).toString("hex");
  let before: CheckRecord | null = null;
  try {
    const { doc, etag } = await readModels(store);
    if (isKnown(doc, id)) return json(409, { error: MODEL_KNOWN });
    if (checkView(doc.check, deps.now())?.state === "running") return json(409, { error: CHECKING });
    before = doc.check;
    const check: CheckRecord = { runId, id, name: name.trim(), by: who.login, startedAt: new Date(deps.now()).toISOString(), state: "running", said: null, endedAt: null };
    if (!(await writeOver(store, { ...doc, check }, etag))) return json(409, { error: CHECKING });
  } catch (error) {
    deps.recent.note(NOTE, `the check of ${id} could not be kept: ${safeReason(error)}`);
    return upstreamAws();
  }

  const undo = async () => {
    await changeModels(store, (doc) => (doc.check?.runId === runId ? { ...doc, check: before } : null)).catch(() => undefined);
  };
  let outcome: Awaited<ReturnType<typeof launchTask>>;
  try {
    outcome = await launchTask({ deps, claims: { v: 1, kind: "model-check", runId }, baseUrl });
  } catch (error) {
    await undo();
    deps.recent.note(NOTE, `the check of ${id} could not be started: ${safeReason(error)}`);
    return upstreamAws();
  }
  if (outcome.outcome === "busy") {
    await undo();
    return json(409, { error: SLOTS_FULL });
  }
  deps.recent.note(NOTE, `${who.login} started a check of ${id}, ${runId}`);
  await moveStamp(deps).catch(() => undefined);
  return json(200, { ok: true });
}

/** The answer to a change: what is kept is in force at once. */
async function answerChange(deps: Deps, outcome: Awaited<ReturnType<typeof changeModels>>, said: string): Promise<HttpResponse> {
  if (outcome === "busy") return json(409, { error: MODELS_BUSY });
  if ("refused" in outcome) return json(409, { error: outcome.refused });
  await inForce(deps, outcome.doc);
  deps.recent.note(NOTE, said);
  return json(200, { ok: true });
}

/**
 * POST /api/settings/models/remove: `{ id }`. An added model only, and not the default. It is kept
 * among the removed for its name: a ticket that kept it starts on the default from then on.
 */
export async function removeModel({ body, who, deps }: WebCall): Promise<HttpResponse> {
  const id = idIn(body);
  if (!isModelId(id)) return json(400, { error: NOT_ADDED });
  const store = deps.ui.store;
  if (!store) return json(409, { error: NO_BUCKET });
  try {
    const outcome = await changeModels(store, (doc) => {
      const model = doc.added.find((one) => one.id === id);
      if (!model) return NOT_ADDED;
      if (defaultOf(doc) === id) return IS_DEFAULT;
      return {
        ...doc,
        added: doc.added.filter((one) => one.id !== id),
        removed: [...doc.removed.filter((one) => one.id !== id), { id, name: model.name }],
      };
    });
    return await answerChange(deps, outcome, `${who.login} removed ${id}`);
  } catch (error) {
    deps.recent.note(NOTE, `${id} could not be removed: ${safeReason(error)}`);
    return upstreamAws();
  }
}

/** POST /api/settings/models/default: `{ id }`. A model on the list. New tickets start on it, at the effort kept. */
export async function setDefaultModel({ body, who, deps }: WebCall): Promise<HttpResponse> {
  const id = idIn(body);
  if (!isModelId(id)) return json(400, { error: NOT_ON_LIST });
  const store = deps.ui.store;
  if (!store) return json(409, { error: NO_BUCKET });
  try {
    const outcome = await changeModels(store, (doc) => {
      if (!CLAUDE_MODELS.some((one) => one.id === id) && !doc.added.some((one) => one.id === id)) return NOT_ON_LIST;
      return doc.default === id ? null : { ...doc, default: id };
    });
    return await answerChange(deps, outcome, `${who.login} made ${id} the default`);
  } catch (error) {
    deps.recent.note(NOTE, `the default could not be set to ${id}: ${safeReason(error)}`);
    return upstreamAws();
  }
}

/** A lab's or the worker's reason, as it is kept and shown: cleaned of every secret, on one line, short. */
export const saidOf = (text: string): string => redact(text).replace(/\s+/g, " ").trim().slice(0, SAID_MAX) || "The check failed, and said no more.";

/**
 * What a check's report does to the document: passed, the model is added (taken off the removed)
 * and the check kept as passed; failed, nothing is added and the check keeps why. Only the check
 * the document names, still running, may report: a refusal in words otherwise.
 */
export function withReport(doc: ModelsDoc, runId: string, report: { ok: boolean; said: string }, now: number): ModelsDoc | string {
  const check = doc.check;
  if (check?.runId !== runId || check.state !== "running") return "another check took this one's place";
  if (now - Date.parse(check.startedAt) > CHECK_LOST_MS) return "this check ran out of time";
  const endedAt = new Date(now).toISOString();
  if (!report.ok) return { ...doc, check: { ...check, state: "failed", said: saidOf(report.said), endedAt } };
  const added = doc.added.some((one) => one.id === check.id) ? doc.added : [...doc.added, { id: check.id, name: check.name, by: check.by, at: endedAt }];
  return { ...doc, added, removed: doc.removed.filter((one) => one.id !== check.id), check: { ...check, state: "passed", said: null, endedAt } };
}

/** Puts a check's report in force: on this copy at once, on the others by the stamp. */
export async function keepReport(deps: Deps, store: ConfigStore, runId: string, report: { ok: boolean; said: string }) {
  const outcome = await changeModels(store, (doc) => withReport(doc, runId, report, deps.now()));
  if (outcome !== "busy" && !("refused" in outcome)) await inForce(deps, outcome.doc);
  return outcome;
}

/** The check of run `runId`, while it may still report: its model's id. A refusal in words otherwise. */
export async function checkOfRun(deps: Deps, store: ConfigStore, runId: string): Promise<{ id: string } | string> {
  const { doc } = await readModels(store);
  const check = doc.check;
  if (check?.runId !== runId || check.state !== "running") return "another check took this one's place";
  if (deps.now() - Date.parse(check.startedAt) > CHECK_LOST_MS) return "this check ran out of time";
  return { id: check.id };
}
