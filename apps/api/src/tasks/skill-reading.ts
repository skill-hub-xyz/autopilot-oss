import {
  READING_FAILED,
  changeMarkerKey,
  checkChangeLines,
  checkCodexReading,
  isRecord,
  readingInputs,
  readingMarkerKey,
  type KeptChange,
  type KeptSkillReading,
  type ReadingFailure,
  type SkillReadingClaims,
} from "@autopilot/core";
import { safeReason } from "../errors";
import { json, type HttpResponse } from "../http";
import { keptCopyValue, readKeptCopy } from "../skill-imports";
import { claimMarker, keepReading, keptReading, markFailed, readMarker } from "../skill-readings";
import { changeFailed, changeMarkerOf, keepChange, keptChange } from "../skill-newer";
import { keepTaskUsage } from "../usage-rollup";
import { upstreamAws } from "../web/settings/tools";
import type { TaskCall } from "./index";

/**
 * Codex's reading of a skill from outside: the worker's calls (docs/skills-from-outside.md).
 *
 * The copy is handed only to the task its marker names, and only that task may hand a reading
 * in. The answer is checked again here against the copy before it is kept, once. Nothing of the
 * skill goes into a note.
 */

const NOTE = "skill reading";
const MODEL = /^[A-Za-z0-9._:-]{1,80}$/;
const EFFORT = /^[a-z]{1,20}$/;

export async function handleSkillReadingTask(call: TaskCall<SkillReadingClaims>): Promise<HttpResponse> {
  const { route, claims } = call;
  if (route === "/runs/token") return json(403, { error: "a skill reading needs no GitHub token" });
  if (route === "/runs/upload") return json(404, { error: "a skill reading uploads nothing" });
  if (claims.from !== undefined) return handleChange(call, claims.from);
  return handleReading(call);
}

/** A copy read whole: step 2's reading. */
async function handleReading(call: TaskCall<SkillReadingClaims>): Promise<HttpResponse> {
  const { route, claims, body, deps } = call;
  const objects = deps.ui?.objects;
  if (!objects || !("getJsonTagged" in objects)) return json(409, { error: "no bucket" });
  try {
    const { marker } = await readMarker(objects as never, claims.copy);
    // Only the task the marker names: one started before it was asked again is told no.
    if (marker === null || marker.runId !== claims.runId) return json(409, { error: "another reading took this one's place" });
    if (route === "/runs/input") {
      if (marker.failed) return json(409, { error: "this reading was given up" });
      const value = await keptCopyValue(deps, claims.copy);
      if (value === null) return json(404, { error: "the copy cannot be read" });
      return json(200, { kind: "skill-reading", copy: claims.copy, value });
    }
    // What Codex used is added up once, whatever it said.
    await keepTaskUsage(deps, claims.runId, body, { ticket: null, repo: null });
    const result = isRecord(body) ? body : {};
    if (result.status === "failed") {
      const why = (READING_FAILED as readonly string[]).includes(String(result.why)) ? (result.why as ReadingFailure) : "failed";
      await markFailed(deps, claims.copy, claims.runId, why);
      deps.recent.note(NOTE, `the reading ${claims.runId} could not be made (${why})`);
      return json(200, { ok: true });
    }
    if (result.status !== "read") return json(400, { error: "the result is not one" });
    const files = await readKeptCopy(deps, claims.copy);
    if (files === null) return json(404, { error: "the copy cannot be read" });
    const { given, unread } = readingInputs(files);
    const answer = checkCodexReading(result.answer, given);
    const model = result.model === null || (typeof result.model === "string" && MODEL.test(result.model)) ? (result.model as string | null) : undefined;
    const effort = typeof result.effort === "string" && EFFORT.test(result.effort) ? result.effort : undefined;
    if (typeof answer === "string" || model === undefined || effort === undefined) {
      await markFailed(deps, claims.copy, claims.runId, "unreadable");
      deps.recent.note(NOTE, `the reading ${claims.runId} was refused: ${typeof answer === "string" ? answer : "its model or effort"}`);
      return json(400, { error: "the reading is not one" });
    }
    const reading: KeptSkillReading = {
      v: 1,
      copy: claims.copy,
      model,
      effort,
      at: new Date(deps.now()).toISOString(),
      read: given.map((file) => file.path),
      unread,
      ...answer,
    };
    // Claimed again first: a task "Ask again" replaced while this one was checked keeps nothing.
    if ((await keptReading(deps, claims.copy)) === null && !(await claimMarker(deps, readingMarkerKey(claims.copy), claims.runId))) {
      deps.recent.note(NOTE, `the reading ${claims.runId} was refused: another reading took its place`);
      return json(409, { error: "another reading took this one's place" });
    }
    const kept = await keepReading(deps, reading);
    deps.recent.note(NOTE, kept === "kept" ? `kept the reading ${claims.runId}: ${answer.reaches.length} way(s) outside` : `the reading ${claims.runId} was kept already`);
    return json(200, { ok: true, ...(kept === "there" ? { repeated: true } : {}) });
  } catch (error) {
    deps.recent.note(NOTE, `the reading could not be handled: ${safeReason(error)}`);
    return upstreamAws();
  }
}

/**
 * What changed between two copies (step 4): the task is handed both copies, each only while the
 * pair's marker names it, and computes the difference itself. Its answer is the lines Codex wrote,
 * checked again here for shape and bounds before they are kept, once.
 */
async function handleChange(call: TaskCall<SkillReadingClaims>, from: string): Promise<HttpResponse> {
  const { route, claims, body, deps } = call;
  const to = claims.copy;
  try {
    const marker = await changeMarkerOf(deps, from, to);
    if (marker === null || marker.runId !== claims.runId) return json(409, { error: "another task took this one's place" });
    if (route === "/runs/input") {
      if (marker.failed) return json(409, { error: "this task was given up" });
      const before = await keptCopyValue(deps, from);
      const after = await keptCopyValue(deps, to);
      if (before === null || after === null) return json(404, { error: "a copy cannot be read" });
      return json(200, { kind: "skill-change", from, to, before, after });
    }
    await keepTaskUsage(deps, claims.runId, body, { ticket: null, repo: null });
    const result = isRecord(body) ? body : {};
    if (result.status === "failed") {
      const why = (READING_FAILED as readonly string[]).includes(String(result.why)) ? (result.why as ReadingFailure) : "failed";
      await changeFailed(deps, from, to, claims.runId, why);
      deps.recent.note(NOTE, `what changed could not be written by ${claims.runId} (${why})`);
      return json(200, { ok: true });
    }
    if (result.status !== "changed") return json(400, { error: "the result is not one" });
    const lines = checkChangeLines(result.answer);
    const model = result.model === null || (typeof result.model === "string" && MODEL.test(result.model)) ? (result.model as string | null) : undefined;
    const effort = typeof result.effort === "string" && EFFORT.test(result.effort) ? result.effort : undefined;
    if (typeof lines === "string" || model === undefined || effort === undefined) {
      await changeFailed(deps, from, to, claims.runId, "unreadable");
      deps.recent.note(NOTE, `what changed from ${claims.runId} was refused: ${typeof lines === "string" ? lines : "its model or effort"}`);
      return json(400, { error: "the answer is not one" });
    }
    const change: KeptChange = { v: 1, from, to, lines, model, effort, at: new Date(deps.now()).toISOString() };
    if ((await keptChange(deps, from, to)) === null && !(await claimMarker(deps, changeMarkerKey(from, to), claims.runId))) {
      deps.recent.note(NOTE, `what changed from ${claims.runId} was refused: another task took its place`);
      return json(409, { error: "another task took this one's place" });
    }
    const kept = await keepChange(deps, change);
    deps.recent.note(NOTE, kept === "kept" ? `kept what changed from ${claims.runId}: ${lines.length} line(s)` : `what changed from ${claims.runId} was kept already`);
    return json(200, { ok: true, ...(kept === "there" ? { repeated: true } : {}) });
  } catch (error) {
    deps.recent.note(NOTE, `what changed could not be handled: ${safeReason(error)}`);
    return upstreamAws();
  }
}
