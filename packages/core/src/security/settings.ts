import {
  DEFAULT_SCAN_WHEN,
  SCAN_EVERY,
  SECURITY_LIMITS,
  SECURITY_SAID,
  SOURCE_KEY,
  type SaveSecuritySettingsRequest,
  type ScanSchedule,
  type ScanWhen,
} from "../screens/security";
import { isRecord } from "./guards";
import { SCAN_REPO } from "./report";
import { sourceEntry } from "./sources";
import { cleanLine, isoTime } from "./text";

/**
 * Security's settings as they are kept: when scans run by themselves, for every repository or
 * for one; whether a new critical or high finding gets a ticket by itself; and which sources a
 * person turned on or off. What a person sends and what a screen is shown are the web app's
 * contract (screens/security.ts); this is the document in the bucket.
 *
 * A scan on demand always works, whatever is set here.
 *
 * Browser-safe.
 */

/** A repository that goes by its own. Kept by GitHub's number, so a rename does not lose it. */
export interface KeptRepoWhen extends ScanWhen {
  repoId: number;
  /** owner/name, as it was when saved. Shown from the list of repositories, by `repoId`. */
  repo: string;
}

export interface KeptSettings {
  v: 1;
  /** For every repository that has no entry in `each`. */
  when: ScanWhen;
  each: KeptRepoWhen[];
  /** A ticket by itself for each new critical or high finding. Off until a person turns it on. */
  autoTicket: { on: boolean };
  /** Only what a person switched, by the source's key. A source not here goes by its entry (sources.ts). */
  sources: Record<string, boolean>;
  /** Who saved last, by login, and when (ISO 8601). Null while nobody has. */
  changedBy: string | null;
  changedAt: string | null;
}

const whenOf = (when: ScanWhen): ScanWhen => ({
  schedule: { every: when.schedule.every, hour: when.schedule.hour, weekday: when.schedule.weekday },
  onPull: when.onPull,
});

/** What holds while nobody has saved anything: every repository is scanned each day at 06:00 UTC and on each pull request Autopilot opens, and no ticket is made by itself. */
export const defaultSettings = (): KeptSettings => ({
  v: 1,
  when: whenOf(DEFAULT_SCAN_WHEN),
  each: [],
  autoTicket: { on: false },
  sources: {},
  changedBy: null,
  changedAt: null,
});

const upTo = (value: unknown, max: number): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max ? value : null;

function readSchedule(value: unknown): ScanSchedule | null {
  if (!isRecord(value)) return null;
  const every = SCAN_EVERY.find((one) => one === value.every);
  const hour = upTo(value.hour, 23);
  const weekday = upTo(value.weekday, 6);
  return every === undefined || hour === null || weekday === null ? null : { every, hour, weekday };
}

function readWhen(value: unknown): ScanWhen | null {
  if (!isRecord(value) || typeof value.onPull !== "boolean") return null;
  const schedule = readSchedule(value.schedule);
  return schedule === null ? null : { schedule, onPull: value.onPull };
}

/**
 * The settings as kept. Nothing kept is the defaults. A part that cannot be read is its default
 * too, so one bad field never changes the rest, and a field added later reads as its default in
 * a document saved before it. An entry of `each` that cannot be read is left out: that
 * repository then goes by the settings for all.
 */
export function readKeptSettings(value: unknown): KeptSettings {
  const settings = defaultSettings();
  if (!isRecord(value)) return settings;
  settings.when = readWhen(value.when) ?? settings.when;
  if (Array.isArray(value.each)) {
    for (const entry of value.each.slice(0, SECURITY_LIMITS.each)) {
      const when = readWhen(entry);
      if (!isRecord(entry) || when === null) continue;
      const { repoId, repo } = entry;
      if (typeof repoId !== "number" || !Number.isSafeInteger(repoId) || repoId <= 0) continue;
      if (typeof repo !== "string" || !SCAN_REPO.test(repo)) continue;
      if (!settings.each.some((one) => one.repoId === repoId)) settings.each.push({ repoId, repo, ...when });
    }
  }
  if (isRecord(value.autoTicket) && typeof value.autoTicket.on === "boolean") settings.autoTicket = { on: value.autoTicket.on };
  if (isRecord(value.sources)) {
    for (const [key, on] of Object.entries(value.sources).slice(0, 100)) {
      if (SOURCE_KEY.test(key) && typeof on === "boolean") settings.sources[key] = on;
    }
  }
  settings.changedBy = cleanLine(value.changedBy, 100) || null;
  settings.changedAt = isoTime(value.changedAt);
  return settings;
}

/**
 * The settings after a person saves, from what they sent, already checked
 * (checkSecuritySettings). A repository is found by its name among those the GitHub App can
 * see, whatever the case, and kept by its number; one that is not among them is the contract's
 * sentence (SECURITY_SAID.noRepo), and nothing is saved. A source the server does not list is
 * not kept: nobody could have been shown it.
 */
export function savedSettings(
  kept: KeptSettings,
  request: SaveSecuritySettingsRequest,
  repositories: readonly { id: number; fullName: string }[],
  who: string,
  at: string,
): KeptSettings | string {
  const byName = new Map(repositories.map((repository) => [repository.fullName.toLowerCase(), repository]));
  const each: KeptRepoWhen[] = [];
  for (const entry of request.each) {
    const repository = byName.get(entry.repo.toLowerCase());
    if (!repository) return SECURITY_SAID.noRepo;
    if (!each.some((one) => one.repoId === repository.id)) {
      each.push({ repoId: repository.id, repo: repository.fullName, ...whenOf(entry) });
    }
  }
  const sources = { ...kept.sources };
  for (const { key, on } of request.sources) {
    if (sourceEntry(key)) sources[key] = on;
  }
  return {
    v: 1,
    when: whenOf(request.when),
    each,
    autoTicket: { on: request.autoTicket.on },
    sources,
    changedBy: who,
    changedAt: at,
  };
}

/** When scans run for one repository: by its own entry when it has one, else as for all. */
export function whenFor(settings: KeptSettings, repoId: number): ScanWhen {
  const own = settings.each.find((one) => one.repoId === repoId);
  return own ? whenOf(own) : whenOf(settings.when);
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * The first moment after `after` (epoch milliseconds) at which a schedule scans, in epoch
 * milliseconds. Null when it is off. The hour and the weekday are UTC; 0 is Sunday.
 */
export function nextScan(schedule: ScanSchedule, after: number): number | null {
  if (schedule.every === "off") return null;
  const days = Math.floor(after / DAY_MS);
  const midnight = days * DAY_MS;
  if (schedule.every === "day") {
    const today = midnight + schedule.hour * HOUR_MS;
    return today > after ? today : today + DAY_MS;
  }
  // 1970-01-01 was a Thursday: day 4.
  const weekday = (((days + 4) % 7) + 7) % 7;
  const ahead = (schedule.weekday - weekday + 7) % 7;
  const then = midnight + ahead * DAY_MS + schedule.hour * HOUR_MS;
  return then > after ? then : then + 7 * DAY_MS;
}

/**
 * Whether a schedule asks for a scan now. `since` is the later of the last scan the schedule
 * started and the moment the repository first came under this schedule (when the schedule was
 * saved, or when the repository was first seen): a schedule turned on at three scans at its
 * hour, not at three.
 */
export function scanIsDue(schedule: ScanSchedule, since: number, now: number): boolean {
  const next = nextScan(schedule, since);
  return next !== null && next <= now;
}

/** Whether any repository is scanned on a schedule. */
export function anyScheduled(settings: KeptSettings): boolean {
  return settings.when.schedule.every !== "off" || settings.each.some((one) => one.schedule.every !== "off");
}
