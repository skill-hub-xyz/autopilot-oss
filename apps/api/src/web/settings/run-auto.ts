import { isRecord, type RunAuto, type RunAutoData, type RunAutoSwitch } from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import type { ConfigStore } from "../../store";
import type { WebCall } from "../route";
import { NO_BUCKET, upstreamAws } from "./tools";

/**
 * Settings, Runs' three switches that let Autopilot act on a run by itself (docs/sessions.md,
 * "Answered by Autopilot"), all off unless an admin turns them on:
 * - `approvePlans`, "Approve plans automatically": a plan is approved as soon as Codex has
 *   reviewed it. A plan Codex could not review still waits for a person.
 * - `takeRecommended`, "Take Claude's recommended answers": an ask whose every question has an
 *   option Claude recommended is answered with those options. Any other waits for a person.
 * - `autoMerge`, "Merge automatically": a ticket's pull requests are merged, in the name of the
 *   person the run is for, once Codex approved the very commit, every check passed and GitHub's
 *   merge rules are met (development/auto-merge.ts). Anything in doubt waits for a person.
 *
 * One document in the bucket (or the volume), config/run-auto.json, `{ v: 1, approvePlans,
 * takeRecommended, autoMerge }`, each `{ on, by, at }`: who changed it last and when. Nothing kept
 * is all off; so is a document that cannot be understood, and each switch on its own. Every ask a
 * worker sends reads it afresh before it is kept (sessions.ts), as each start reads the limit on
 * runs at once, so a switch holds for the very next ask of every run, runs going now included,
 * and nothing is deployed. A switch turned off holds from the next ask kept: an ask being kept in
 * that same moment, its switches read just before the save, may still be answered. The tick's
 * look for tickets to merge reads it afresh each minute too: turned off, nothing more is merged
 * from the next look on, and a merge under way as it is turned off finishes. Turned on, only what
 * Codex approves from then on is merged (`at`): what already waited stays for a person. A save that
 * changes nothing leaves a switch's who and when as they were.
 */

type One = { on: boolean; by: string | null; at: string | null };

export interface RunAutoKept {
  approvePlans: One;
  takeRecommended: One;
  autoMerge: One;
}

const OFF = { on: false, by: null, at: null } as const;
const ALL_OFF: RunAutoKept = { approvePlans: OFF, takeRecommended: OFF, autoMerge: OFF };

/** The switches a save may name. */
const NAMES = ["approvePlans", "takeRecommended", "autoMerge"] as const;
type Name = (typeof NAMES)[number];

const WHAT = "POST /api/settings/run-auto";

/** What a save says when it asks for something a person may not set. */
export const RUN_AUTO_WRONG = "say approvePlans, takeRecommended or autoMerge, each true or false";

/** How often a save is tried again when another landed between its read and its write. */
const SAVE_TRIES = 5;

/** One switch as kept: on only when it says exactly true. */
function switchOf(value: unknown): One {
  if (!isRecord(value)) return OFF;
  const text = (field: unknown) => (typeof field === "string" ? field : null);
  return { on: value.on === true, by: text(value.by), at: text(value.at) };
}

/** The switches in a kept document. Nothing kept, or a document that cannot be understood: both off. */
export function runAutoOf(value: unknown): RunAutoKept {
  if (!isRecord(value) || value.v !== 1) return ALL_OFF;
  return { approvePlans: switchOf(value.approvePlans), takeRecommended: switchOf(value.takeRecommended), autoMerge: switchOf(value.autoMerge) };
}

/** The switches as kept. Without a bucket nothing can have turned one on. Throws when the bucket cannot be read. */
export async function readRunAuto(store: ConfigStore | null): Promise<RunAutoKept> {
  return store ? runAutoOf(await store.get("run-auto")) : ALL_OFF;
}

/**
 * The switches a rule goes by: read afresh each time, and never failing its caller. Switches that
 * cannot be read are all off, so every ask and every merge waits for a person, as it always did;
 * the recent notes (the self-check's) say why.
 */
export async function runAutoNow(deps: Pick<Deps, "ui" | "recent">, where: string): Promise<RunAuto> {
  const kept = await runAutoKeptNow(deps, where);
  return { approvePlans: kept.approvePlans.on, takeRecommended: kept.takeRecommended.on };
}

/** As runAutoNow, with the third switch and who turned each and when: what Merge automatically and the frame go by. */
export async function runAutoKeptNow(deps: Pick<Deps, "ui" | "recent">, where: string): Promise<RunAutoKept> {
  try {
    return await readRunAuto(deps.ui.store);
  } catch (error) {
    deps.recent.note(where, `Settings, Runs' switches could not be read, so every ask and merge waits for a person: ${safeReason(error)}`);
    return ALL_OFF;
  }
}

/**
 * Changes the switches named in `change`, over the document as read: a write that lands only on
 * that version where the store has conditional writes, so two admins turning two switches at the
 * same moment both land. Returns the switches as kept now.
 */
export async function writeRunAuto(store: ConfigStore, change: Partial<Record<Name, boolean>>, by: string, now: number): Promise<RunAutoKept> {
  const at = new Date(now).toISOString();
  // Saved as it was: who turned it and when stay, since Merge automatically counts only approvals after it was turned on.
  const one = (kept: RunAutoKept, name: Name): One => (change[name] === undefined || change[name] === kept[name].on ? kept[name] : { on: change[name], by, at });
  const next = (kept: RunAutoKept): RunAutoKept => ({
    approvePlans: one(kept, "approvePlans"),
    takeRecommended: one(kept, "takeRecommended"),
    autoMerge: one(kept, "autoMerge"),
  });
  if (!store.getTagged || !store.putIf) {
    const written = next(runAutoOf(await store.get("run-auto")));
    await store.put("run-auto", { v: 1, ...written });
    return written;
  }
  for (let attempt = 0; attempt < SAVE_TRIES; attempt++) {
    const read = await store.getTagged("run-auto");
    const written = next(runAutoOf(read?.value));
    const condition = read ? { ifMatch: read.etag } : ({ ifNoneMatch: "*" } as const);
    if ((await store.putIf("run-auto", { v: 1, ...written }, condition)) !== null) return written;
  }
  throw new Error("the switches kept changing while they were being saved");
}

const shown = (one: One): RunAutoSwitch => ({ on: one.on, changedBy: one.by, changedAt: one.at });

const dataOf = (kept: RunAutoKept, deps: Deps): RunAutoData => ({
  approvePlans: shown(kept.approvePlans),
  takeRecommended: shown(kept.takeRecommended),
  autoMerge: shown(kept.autoMerge),
  canSave: deps.ui.store !== null,
  generatedAt: new Date(deps.now()).toISOString(),
});

/** GET /api/settings/run-auto */
export async function getRunAuto(deps: Deps): Promise<HttpResponse> {
  try {
    return json(200, dataOf(await readRunAuto(deps.ui.store), deps));
  } catch (error) {
    deps.recent.note("GET /api/settings/run-auto", `the switches could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
}

/**
 * POST /api/settings/run-auto: `{ "approvePlans": true }` turns that switch on, `{
 * "takeRecommended": false }` turns that one off, `{ "autoMerge": true }` the third; one left out
 * stays as it is. It answers with all three as kept now.
 */
export async function saveRunAuto({ body, who, deps }: WebCall): Promise<HttpResponse> {
  if (!isRecord(body)) return json(400, { error: RUN_AUTO_WRONG });
  const change: Partial<Record<Name, boolean>> = {};
  for (const name of NAMES) {
    const value = body[name];
    if (value === undefined) continue;
    if (typeof value !== "boolean") return json(400, { error: RUN_AUTO_WRONG });
    change[name] = value;
  }
  if (Object.keys(change).length === 0) return json(400, { error: RUN_AUTO_WRONG });
  const store = deps.ui.store;
  // Kept in one copy's memory, a switch would hold for some asks and not for others.
  if (!store) return json(409, { error: NO_BUCKET });
  try {
    const kept = await writeRunAuto(store, change, who.login, deps.now());
    const said = Object.entries(change).map(([name, on]) => `${name} ${on ? "on" : "off"}`);
    deps.recent.note(WHAT, `${who.login} turned ${said.join(" and ")}`);
    return json(200, dataOf(kept, deps));
  } catch (error) {
    deps.recent.note(WHAT, `the switches could not be saved: ${safeReason(error)}`);
    return upstreamAws();
  }
}
