import { randomBytes } from "node:crypto";
import {
  COPY_HASH,
  READING_WAIT_MS,
  readKeptReading,
  readReadingMarker,
  readingKey,
  readingMarkerKey,
  readingViewOf,
  type KeptSkillReading,
  type ReadCopyFile,
  type ReadingFailure,
  type ReadingMarker,
  type ReadingView,
} from "@autopilot/core";
import { safeReason } from "./errors";
import { launchTask } from "./launch";
import type { Deps } from "./ports";
import { moveStamp } from "./stamp";
import type { ConditionalObjects } from "./web/settings/lease";

/**
 * Codex's readings of the skills from outside (docs/skills-from-outside.md): one per copy, kept
 * beside it (readingKey) and written once; and the marker of one being made (readingMarkerKey),
 * written so two Looks cannot start two. Under config/ nothing expires.
 */

const WHERE = "skill reading";

type Objects = ConditionalObjects & { getJson(key: string): Promise<unknown> };

function objectsOf(deps: Deps): Objects | null {
  const objects = deps.ui?.objects ?? null;
  return objects && "putJsonIf" in objects && "getJsonTagged" in objects ? (objects as unknown as Objects) : null;
}

/** The copy's reading as kept, or null. */
export async function keptReading(deps: Deps, copy: string): Promise<KeptSkillReading | null> {
  const objects = objectsOf(deps);
  if (!objects || !COPY_HASH.test(copy)) return null;
  return readKeptReading(await objects.getJson(readingKey(copy)), copy);
}

/** The marker as kept, with its version. */
export async function readMarker(objects: Objects, copy: string): Promise<{ marker: ReadingMarker | null; etag: string | null; there: boolean }> {
  const got = await objects.getJsonTagged(readingMarkerKey(copy));
  if (got === null || got.value === null || got.value === undefined) return { marker: null, etag: got?.etag ?? null, there: false };
  return { marker: readReadingMarker(got.value), etag: got.etag, there: true };
}

/** What the page is told about a copy's reading. */
export async function readingView(deps: Deps, copy: string, files: readonly ReadCopyFile[] | null): Promise<ReadingView> {
  const objects = objectsOf(deps);
  if (!objects) return { state: "none" };
  const kept = await keptReading(deps, copy);
  const marker = kept === null ? (await readMarker(objects, copy)).marker : null;
  return readingViewOf(kept, marker, files, deps.now());
}

export type StartOutcome = "started" | "kept" | "reading" | "lost" | ReadingFailure;

/**
 * Starts Codex's reading of a copy, unless it is kept or one is being made. The marker is written
 * first, over nothing or over the one read (a failed or a stale one), so of two that start at
 * once only one writes it, and only that one starts the task. A task that cannot be started marks
 * the marker failed, so the page says why and offers to ask again.
 */
export async function startReading(deps: Deps, copy: string, by: string): Promise<StartOutcome> {
  const objects = objectsOf(deps);
  if (!objects || !COPY_HASH.test(copy)) return "start";
  if ((await keptReading(deps, copy)) !== null) return "kept";
  const { marker, etag, there } = await readMarker(objects, copy);
  const now = deps.now();
  if (marker !== null && !marker.failed && now - Date.parse(marker.at) <= READING_WAIT_MS) return "reading";
  if (!deps.publicBaseUrl) return "start";
  const runId = randomBytes(6).toString("hex");
  const next: ReadingMarker = { v: 1, runId, at: new Date(now).toISOString(), by };
  const written = await objects.putJsonIf(readingMarkerKey(copy), next, there && etag !== null ? { ifMatch: etag } : { ifNoneMatch: "*" });
  // Another Look wrote it first: that one starts the task.
  if (written === null) return "lost";
  let failed: ReadingFailure | null = null;
  try {
    const started = await launchTask({ deps, claims: { v: 1, kind: "skill-reading", runId, copy }, baseUrl: deps.publicBaseUrl });
    if (started.outcome === "busy") failed = "busy";
  } catch (error) {
    deps.recent.note(WHERE, `the reading task could not be started: ${safeReason(error)}`);
    failed = "start";
  }
  if (failed !== null) {
    await markFailed(deps, copy, runId, failed);
    return failed;
  }
  await moveStamp(deps).catch(() => undefined);
  return "started";
}

/** Marks the marker of this task failed, when it is still this task's. */
export async function markFailed(deps: Deps, copy: string, runId: string, why: ReadingFailure): Promise<void> {
  const objects = objectsOf(deps);
  if (!objects) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { marker, etag } = await readMarker(objects, copy);
    if (marker === null || marker.runId !== runId || marker.failed || etag === null) return;
    const written = await objects.putJsonIf(readingMarkerKey(copy), { ...marker, failed: { why, at: new Date(deps.now()).toISOString() } }, { ifMatch: etag });
    if (written !== null) {
      await moveStamp(deps).catch(() => undefined);
      return;
    }
  }
}

/**
 * Claims a task's marker again, just before what it handed in is kept: written over the version
 * read, still naming that task, with a fresh time, so "Ask again" cannot take its place between
 * the claim and the keeping. False when another task took its place since: then nothing of this
 * one is kept. `key` is the marker's (readingMarkerKey, or a pair's changeMarkerKey).
 */
export async function claimMarker(deps: Deps, key: string, runId: string): Promise<boolean> {
  const objects = objectsOf(deps);
  if (!objects) return false;
  const got = await objects.getJsonTagged(key);
  const marker = got === null ? null : readReadingMarker(got.value);
  if (got === null || marker === null || marker.runId !== runId) return false;
  const { failed: _failed, ...claimed } = marker;
  return (await objects.putJsonIf(key, { ...claimed, at: new Date(deps.now()).toISOString() }, { ifMatch: got.etag })) !== null;
}

/** Keeps a reading once: one already there is the same copy's, and stays. */
export async function keepReading(deps: Deps, reading: KeptSkillReading): Promise<"kept" | "there"> {
  const objects = objectsOf(deps);
  if (!objects) throw new Error("no bucket");
  const written = await objects.putJsonIf(readingKey(reading.copy), reading, { ifNoneMatch: "*" });
  await moveStamp(deps).catch(() => undefined);
  return written === null ? "there" : "kept";
}
