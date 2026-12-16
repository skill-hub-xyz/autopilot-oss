import {
  DATA_FRESH_HOURS,
  DATA_SOURCES,
  SECURITY_KEYS,
  anyScheduled,
  dataAgeHours,
  emptyGathering,
  isGathering,
  isGoing,
  nextScan,
  readGatheringDoc,
  whenFor,
  type KeptSettings,
  type RepoSummary,
  type SeenRepository,
} from "@autopilot/core/security";
import type { ScanWhen } from "@autopilot/core";
import { safeReason } from "../../errors";
import { isFunctionUrl } from "../../http";
import type { Deps } from "../../ports";
import { readPause } from "../../store";
import type { TickStep } from "./hooks";
import { repositoriesSeen } from "./registry";
import { GATHERING_STOPPING, launchAdvisories, launchScan, type ScanStart } from "./scans";
import { changeDoc, readDoc, readManifest, readSettings, readSummary } from "./store";

/**
 * The scans that run by themselves.
 *
 * On the tick, once a minute: each repository the GitHub App can see whose schedule (whenFor)
 * asks for a scan now is scanned (launchScan, trigger "schedule"), a few at a time. What the
 * schedule itself must remember, it keeps at SECURITY_KEYS.schedule (ScheduleDoc below).
 *
 * What it keeps to:
 * - A scan is due at the next scheduled moment after the latest of: the repository's last
 *   scheduled scan, when its schedule was saved, and when the repository was first seen. So a
 *   schedule that is saved, or a repository that is added, waits for its hour, and a missed
 *   hour is made up once, not once for every hour missed. A scheduled scan the summary shows
 *   counts too, so a tick that started one and failed before noting it never starts it twice.
 * - A repository that has never been scanned is due at once, unless its schedule is "only when
 *   asked", so Security shows real findings from the first day. After that it goes by its schedule.
 * - The data is gathered again (launchAdvisories) once it is older than DATA_FRESH_HOURS,
 *   while any repository has a schedule (anyScheduled). Data built before a source was added
 *   to Autopilot says nothing of that source, and is gathered again at once, whatever its age:
 *   a gathering records every source, gathered or not, so that happens once.
 *   Scans that are due wait while it is
 *   gathered (isGathering), so they match against the new data. A gathering that would not
 *   start, or failed, is tried again an hour on, and scans do not wait for it meanwhile.
 * - A tick has no request to take the function's own address from, and a copy of the function
 *   that only ever ticks has none in memory (deps.webMemory.callbackBase). So the address is
 *   kept here whenever a call of the web app's brings one (keepBaseUrl), and checked to be a
 *   function URL when it is read: a worker's token goes nowhere else.
 * - Each tick starts at most SCANS_PER_TICK and comes back: the next minute starts the next
 *   few, the longest due first. What a refusal means decides what follows (ScanRefusal):
 *   every agent slot in use, or lost scans' workers not yet stopped (lostStopping), ends the
 *   tick's starts with one note and holds no repository back; a scan going
 *   already counts as the one that is due; a repository with nothing to scan waits for its next
 *   scheduled moment. A start that fails (GitHub or AWS cannot be asked) ends the tick's starts,
 *   and that repository is tried again after a wait that grows, so it holds up no other.
 * - While Autopilot is paused (readPause), the schedule starts nothing, and makes up for it
 *   once when it goes on. A person's Scan now starts all the same: it is their own word.
 * - A save holds from the next scan; a scan going now carries on as it was started. A
 *   repository the App no longer sees drops out of what is kept here by itself.
 */

/** How many scans one tick starts at most. */
export const SCANS_PER_TICK = 3;
/** How long after a gathering was started, or would not start, another is tried, in ms. */
export const GATHER_RETRY_MS = 60 * 60_000;
/** The longest wait after a scan would not start, in ms. */
const RETRY_MAX_MS = 60 * 60_000;

/** What the schedule remembers of one repository. Times are ISO 8601. */
export interface ScheduleNote {
  /** owner/name, as last seen. */
  repo: string;
  /** When the schedule first saw it. */
  seenAt: string;
  /** The schedule it went by when last looked at (scheduleKey), and since when. */
  under: string;
  underSince: string;
  /** When the schedule last started a scan of it. Null: never. */
  lastAt: string | null;
  /** Scans that would not start since the last that did, and when the last was tried. */
  tries: number;
  triedAt: string | null;
}

/** config/security/schedule.json */
export interface ScheduleDoc {
  v: 1;
  /** The function's own address, as a call of the web app's last brought it. Null: none yet. */
  baseUrl: string | null;
  /** When a gathering was last asked for, by the schedule. */
  gatherAt: string | null;
  /** By the repository's number, as text. */
  repos: Record<string, ScheduleNote>;
}

export const emptySchedule = (): ScheduleDoc => ({ v: 1, baseUrl: null, gatherAt: null, repos: {} });

const isTime = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

/** The document as kept. Anything that cannot be read is left out, and read as nothing kept. */
export function readScheduleDoc(value: unknown): ScheduleDoc {
  const doc = emptySchedule();
  if (typeof value !== "object" || value === null || (value as { v?: unknown }).v !== 1) return doc;
  const kept = value as Record<string, unknown>;
  if (typeof kept.baseUrl === "string") doc.baseUrl = kept.baseUrl;
  if (isTime(kept.gatherAt)) doc.gatherAt = kept.gatherAt;
  const repos = kept.repos;
  if (typeof repos !== "object" || repos === null) return doc;
  for (const [id, note] of Object.entries(repos as Record<string, unknown>)) {
    if (!/^[1-9][0-9]{0,15}$/.test(id) || typeof note !== "object" || note === null) continue;
    const one = note as Record<string, unknown>;
    if (typeof one.repo !== "string" || !isTime(one.seenAt) || typeof one.under !== "string" || !isTime(one.underSince)) continue;
    doc.repos[id] = {
      repo: one.repo,
      seenAt: one.seenAt,
      under: one.under,
      underSince: one.underSince,
      lastAt: isTime(one.lastAt) ? one.lastAt : null,
      tries: typeof one.tries === "number" && Number.isInteger(one.tries) && one.tries > 0 ? Math.min(one.tries, 30) : 0,
      triedAt: isTime(one.triedAt) ? one.triedAt : null,
    };
  }
  return doc;
}

/** A schedule in a few characters, to tell when a repository's was changed. */
export const scheduleKey = (when: ScanWhen): string =>
  when.schedule.every === "off"
    ? "off"
    : when.schedule.every === "day"
      ? `day@${when.schedule.hour}`
      : `week@${when.schedule.weekday}/${when.schedule.hour}`;

/** An address a worker may be told to call back: a function URL, or the one this function is set up with. */
const isOwnAddress = (deps: Deps, url: string | null | undefined): url is string =>
  typeof url === "string" && (isFunctionUrl(url) || (deps.publicBaseUrl !== undefined && url === deps.publicBaseUrl));

/** The address the schedule's scans call back, or null when it is not known yet. */
export function baseUrlFor(deps: Deps, doc: ScheduleDoc): string | null {
  for (const url of [deps.webMemory.callbackBase, deps.publicBaseUrl, doc.baseUrl]) {
    if (isOwnAddress(deps, url)) return url;
  }
  return null;
}

/**
 * Keeps the function's own address for the tick, when a call of the web app's brought one and
 * it is not kept already. It never fails its caller.
 */
export async function keepBaseUrl(deps: Deps): Promise<void> {
  const url = deps.webMemory.callbackBase;
  if (!isOwnAddress(deps, url)) return;
  try {
    await changeDoc(deps, SECURITY_KEYS.schedule, readScheduleDoc, (doc) => (doc.baseUrl === url ? null : { ...doc, baseUrl: url }));
  } catch (error) {
    deps.recent.note("security schedule", `the function's address could not be kept: ${safeReason(error)}`);
  }
}

const ms = (iso: string | null | undefined): number => {
  const at = iso ? Date.parse(iso) : Number.NaN;
  return Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
};

/** When the schedule last started a scan of a repository, by its own note or the summary's word. */
function lastScheduled(note: ScheduleNote, summary: RepoSummary | undefined): number {
  let last = ms(note.lastAt);
  for (const scan of [summary?.going, summary?.lastScan]) {
    if (scan?.trigger === "schedule") last = Math.max(last, ms(scan.startedAt));
  }
  return last;
}

/** How long to wait after `tries` starts that did not take, in ms: 1, 2, 4 … minutes, an hour at most. */
const retryAfter = (tries: number): number => Math.min(RETRY_MAX_MS, 60_000 * 2 ** Math.max(0, tries - 1));

interface Due {
  repository: SeenRepository;
  id: string;
  /** When its scan fell due, in ms. */
  at: number;
}

/**
 * The notes brought up to date with what the App sees and what the settings say, and the
 * repositories whose scan is due now, the longest due first. Repositories the App no longer
 * sees are dropped, when the list is whole.
 */
export function lookOver(
  doc: ScheduleDoc,
  settings: KeptSettings,
  seen: { repositories: readonly SeenRepository[]; more: boolean },
  summaries: Readonly<Record<string, RepoSummary>>,
  now: number,
): { repos: Record<string, ScheduleNote>; due: Due[] } {
  const nowIso = new Date(now).toISOString();
  const savedAt = settings.changedAt !== null && ms(settings.changedAt) <= now ? settings.changedAt : nowIso;
  const repos: Record<string, ScheduleNote> = seen.more ? { ...doc.repos } : {};
  const due: Due[] = [];
  for (const repository of seen.repositories) {
    const id = String(repository.id);
    const when = whenFor(settings, repository.id);
    const under = scheduleKey(when);
    const kept = doc.repos[id];
    const note: ScheduleNote = kept
      ? { ...kept, repo: repository.fullName }
      : { repo: repository.fullName, seenAt: nowIso, under, underSince: nowIso, lastAt: null, tries: 0, triedAt: null };
    // A schedule changed since it was last looked at: it counts from the save.
    if (note.under !== under) Object.assign(note, { under, underSince: savedAt });
    repos[id] = note;

    const summary = summaries[id];
    if (summary && isGoing(summary.going, now)) continue;
    const neverScanned = !summary?.lastScan && !summary?.going && note.lastAt === null;
    const since = Math.max(ms(note.seenAt), ms(note.underSince), lastScheduled(note, summary));
    const at =
      when.schedule.every === "off"
        ? null
        : neverScanned
          ? ms(note.seenAt)
          : Number.isFinite(since)
            ? nextScan(when.schedule, since)
            : null;
    if (at === null || at > now) continue;
    if (note.tries > 0 && now - ms(note.triedAt) < retryAfter(note.tries)) continue;
    due.push({ repository, id, at });
  }
  due.sort((a, b) => a.at - b.at || a.repository.id - b.repository.id);
  return { repos, due };
}

/** The data is to be gathered again: it is old or missing, none is going, and none was asked for within the hour. */
async function gatheringWanted(deps: Deps, doc: ScheduleDoc, now: number): Promise<"going" | "wanted" | "no"> {
  const gathering = await readDoc(deps, SECURITY_KEYS.gathering, readGatheringDoc).catch(() => emptyGathering());
  if (isGathering(gathering, now)) return "going";
  const manifest = await readManifest(deps);
  const age = dataAgeHours(manifest, now);
  // Fresh, and it speaks of every source this Autopilot gathers: nothing to gather.
  const whole = manifest !== null && DATA_SOURCES.every((name) => manifest.sources.some((one) => one.name === name));
  if (age !== null && age < DATA_FRESH_HOURS && whole) return "no";
  const lastAsked = Math.max(ms(doc.gatherAt), ms(gathering.going?.startedAt), ms(gathering.last?.startedAt));
  return now - lastAsked < GATHER_RETRY_MS ? "no" : "wanted";
}

export const scheduleStep: TickStep = async (deps) => {
  const now = deps.now();
  try {
    if ((await readPause(deps.ui.store)).paused) {
      await keepBaseUrl(deps);
      return "";
    }
  } catch (error) {
    // Not knowing whether a person paused it, the schedule starts nothing.
    deps.recent.note("security schedule", `the pause switch could not be read, so nothing was started: ${safeReason(error)}`);
    return "";
  }
  const settings = await readSettings(deps);
  if (!anyScheduled(settings)) {
    await keepBaseUrl(deps);
    return "";
  }
  const doc = await readDoc(deps, SECURITY_KEYS.schedule, readScheduleDoc);
  const baseUrl = baseUrlFor(deps, doc);
  const seen = await repositoriesSeen(deps);
  const summary = await readSummary(deps);
  const { repos, due } = lookOver(doc, settings, seen, summary.repositories, now);

  const said: string[] = [];
  const started: string[] = [];
  const refused: string[] = [];
  const skipped: string[] = [];
  let full = false;
  let stopping = false;
  /** The due repositories this tick settled one way or another. */
  let looked = 0;
  let gatherAt = doc.gatherAt;
  let mayScan = baseUrl !== null;
  if (baseUrl === null) {
    if (due.length > 0) deps.recent.note("security schedule", "scans are due, and the function's address is not known yet: it is kept once the web app is opened");
  } else {
    const gather = await gatheringWanted(deps, doc, now);
    if (gather === "going") mayScan = false;
    if (gather === "wanted") {
      gatherAt = new Date(now).toISOString();
      try {
        const asked = await launchAdvisories(deps, { by: null, baseUrl });
        if ("started" in asked) {
          said.push("started gathering the vulnerability data");
          mayScan = false;
        } else {
          // A lost gathering's task still being stopped: asked again the next minute, not an hour on.
          if (asked.refused === GATHERING_STOPPING) gatherAt = doc.gatherAt;
          deps.recent.note("security schedule", `the vulnerability data could not be gathered: ${asked.refused}`);
        }
      } catch (error) {
        deps.recent.note("security schedule", `the vulnerability data could not be gathered: ${safeReason(error)}`);
      }
    }
  }

  if (mayScan && baseUrl !== null) {
    for (const one of due.slice(0, SCANS_PER_TICK)) {
      const note = repos[one.id]!;
      let start: ScanStart;
      looked += 1;
      try {
        start = await launchScan(deps, { repository: one.repository, trigger: "schedule", by: null, baseUrl });
      } catch (error) {
        // GitHub or AWS could not be asked: this repository waits longer each time, and the
        // tick starts nothing more, for what failed here most likely fails for the next too.
        repos[one.id] = { ...note, tries: note.tries + 1, triedAt: new Date(now).toISOString() };
        refused.push(`${one.repository.fullName}: ${safeReason(error)}`);
        break;
      }
      if ("started" in start) {
        repos[one.id] = { ...note, lastAt: start.started.startedAt || new Date(now).toISOString(), tries: 0, triedAt: null };
        started.push(one.repository.fullName);
        continue;
      }
      if (start.reason === "scanning") {
        // A scan going already is the one that is due: it counts as started.
        repos[one.id] = { ...note, lastAt: new Date(now).toISOString(), tries: 0, triedAt: null };
        continue;
      }
      if (start.reason === "nothingToScan") {
        // An empty repository: looked at again at its next scheduled moment, not each minute.
        repos[one.id] = { ...note, lastAt: new Date(now).toISOString(), tries: 0, triedAt: null };
        skipped.push(one.repository.fullName);
        continue;
      }
      // Every agent slot is in use, or lost scans' workers have not stopped yet: nothing more
      // starts this tick, and no repository is held back.
      looked -= 1;
      if (start.reason === "lostStopping") stopping = true;
      else full = true;
      break;
    }
  }

  const baseKept = isOwnAddress(deps, deps.webMemory.callbackBase) ? deps.webMemory.callbackBase : doc.baseUrl;
  const next: ScheduleDoc = { v: 1, baseUrl: baseKept, gatherAt, repos };
  if (JSON.stringify(next) !== JSON.stringify(doc)) {
    // Only what this tick learnt is written over a version another wrote meanwhile.
    await changeDoc(deps, SECURITY_KEYS.schedule, readScheduleDoc, (there) => {
      const merged: ScheduleDoc = { ...there, baseUrl: baseKept, gatherAt, repos: { ...there.repos } };
      for (const id of Object.keys(there.repos)) if (!(id in repos)) delete merged.repos[id];
      for (const [id, note] of Object.entries(repos)) {
        const theirs = there.repos[id];
        merged.repos[id] = theirs && ms(theirs.lastAt) > ms(note.lastAt) ? theirs : note;
      }
      return JSON.stringify(merged) === JSON.stringify(there) ? null : merged;
    });
  }

  if (refused.length > 0) deps.recent.note("security schedule", `a scan could not be started: ${refused.join("; ")}`);
  if (skipped.length > 0) deps.recent.note("security schedule", `nothing to scan yet, so left until the next scheduled time: ${skipped.join(", ")}`);
  if (started.length > 0) said.push(`started the scheduled scan of ${started.join(", ")}`);
  if (full) said.push("every agent slot is in use, so the scans that are due wait");
  if (stopping) said.push("earlier lost scans' workers have not stopped yet, so the scans that are due wait");
  const waiting = due.length - looked;
  if (said.length > 0 && waiting > 0) said.push(`${waiting} more due`);
  return said.join("; ");
};
