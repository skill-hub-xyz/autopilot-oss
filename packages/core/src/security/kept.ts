import { readImageReads, type ImageRead } from "./images";
import { SEVERITIES, type FindingKind, type ScanTrigger, type Severity } from "../screens/security";
import { pieceKey } from "./data";
import { isRecord } from "./guards";
import type { KeptFinding, SeenRepository } from "./model";
import type { FindingCounts } from "./state";

/**
 * What Security keeps in Autopilot's bucket, and where. Everything a person or a scan decides
 * is under config/security/, which is never cleared; what a worker uploads is under
 * transcripts/security/, gone after 30 days, and is read once, checked, and kept in its place.
 *
 *   config/security/settings.json            KeptSettings (settings.ts)
 *   config/security/repositories.json        RepositoriesDoc: what the GitHub App can see
 *   config/security/summary.json             SummaryDoc: each repository's counts and scans
 *   config/security/findings/<repoId>.json   FindingsDoc: one repository's findings
 *   config/security/inventory/<repoId>.json  Inventory (report.ts): its packages at its last scan
 *   config/security/data.json                DataManifest (data.ts)
 *   config/security/data/<piece>             the vulnerability data, one object a piece
 *   config/security/gathering.json           GatheringDoc: the gathering of the data under way, and the last
 *   config/security/salt.json                SaltDoc: made once, never changed
 *   config/security/schedule.json            the schedule's own notes (owned by the schedule)
 *   config/security/trend.json               the open findings day by day (owned by the alert and the trend)
 *   config/security/fix-loop.json            the tickets the fix loop follows (owned by the tickets and the fix loop)
 *   config/security/ticket-rule.json         the tickets the ticket rule has still to make (owned by the same)
 *   config/security/pulls/<repoId>/<runId>.json  what a pull request's check found (owned by the check)
 *   transcripts/security/scans/<runId>/<name>    what a task uploaded: report.json, inventory.json, matches-<repoId>.json
 *
 * A repository is kept by GitHub's number for it, which a rename does not change. Every
 * document that more than one caller may change is written only on the condition that it is
 * still the version that was read (the store's `change`), and the change is made again on the
 * new version when it is not.
 *
 * Browser-safe.
 */
export const SECURITY_KEYS = {
  settings: "config/security/settings.json",
  repositories: "config/security/repositories.json",
  summary: "config/security/summary.json",
  data: "config/security/data.json",
  gathering: "config/security/gathering.json",
  salt: "config/security/salt.json",
  schedule: "config/security/schedule.json",
  trend: "config/security/trend.json",
  fixLoop: "config/security/fix-loop.json",
  ticketRule: "config/security/ticket-rule.json",
  findings: (repoId: number): string => `config/security/findings/${repoId}.json`,
  inventory: (repoId: number): string => `config/security/inventory/${repoId}.json`,
  pull: (repoId: number, runId: string): string => `config/security/pulls/${repoId}/${runId}.json`,
  piece: pieceKey,
  /** What a task uploaded. `name` is one of UPLOAD_NAMES, or matchesName's. */
  upload: (runId: string, name: string): string => `transcripts/security/scans/${runId}/${name}`,
} as const;

export const UPLOAD_NAMES = { report: "report.json", inventory: "inventory.json" } as const;
export const matchesName = (repoId: number): string => `matches-${repoId}.json`;

/** The most one repository's findings may weigh as kept, in bytes. Past it the least pressing are cut (fitFindings). */
export const MAX_FINDINGS_BYTES = 6_000_000;
/** The most that is read of a document of findings. */
export const READ_FINDINGS_BYTES = 8_000_000;
/** The most that is read of the summary and of the list of repositories. */
export const READ_SUMMARY_BYTES = 4_000_000;

/** config/security/findings/<repoId>.json */
export interface FindingsDoc {
  v: 1;
  repoId: number;
  /** owner/name, as it was at the last look. */
  repo: string;
  /** When it was last written. ISO 8601. */
  at: string;
  findings: KeptFinding[];
  /** How many findings that still matter are not kept, because there were too many. */
  leftOut: number;
}

export const emptyFindings = (repoId: number, repo: string, at: string): FindingsDoc => ({
  v: 1,
  repoId,
  repo,
  at,
  findings: [],
  leftOut: 0,
});

/**
 * A document of findings as kept. Null when it is not one. The findings were checked when they
 * were written (report.ts, state.ts) and are not checked again, but a list that holds anything
 * other than findings of this repository is no document.
 */
export function readFindingsDoc(value: unknown, repoId: number): FindingsDoc | null {
  if (!isRecord(value) || value.v !== 1 || value.repoId !== repoId || !Array.isArray(value.findings)) return null;
  const ok = value.findings.every(
    (finding) => isRecord(finding) && finding.repoId === repoId && typeof finding.id === "string" && Array.isArray(finding.sources),
  );
  if (!ok) return null;
  return {
    v: 1,
    repoId,
    repo: typeof value.repo === "string" ? value.repo : "",
    at: typeof value.at === "string" ? value.at : new Date(0).toISOString(),
    findings: value.findings as KeptFinding[],
    leftOut: typeof value.leftOut === "number" && value.leftOut > 0 ? Math.floor(value.leftOut) : 0,
  };
}

/** One scan of a repository, as the summary keeps it. */
export interface KeptScan {
  runId: string;
  trigger: ScanTrigger;
  /** Who started it, by login. Null: nobody did. */
  by: string | null;
  commit: string;
  /** ISO 8601 */
  startedAt: string;
  /** Null while it is going. */
  endedAt: string | null;
  /** Whether it did all of its work. Null while it is going. */
  ok: boolean | null;
  /** Why it failed, or what it left out. Null: nothing to say. */
  detail: string | null;
  /** The kinds it looked for. */
  looked: FindingKind[];
  /** The version of the vulnerability data it matched against. Null: none, or not over yet. */
  data: string | null;
}

/** How long a scan may be going before it counts as lost, in minutes: its time limit and a margin. */
export const SCAN_LOST_MINUTES = 45;

/** Whether a scan that was started is still going now: one that never reported is lost after a while. */
export function isGoing(scan: KeptScan | null, now: number): scan is KeptScan {
  if (!scan || scan.endedAt !== null) return false;
  const started = Date.parse(scan.startedAt);
  return Number.isFinite(started) && now - started < SCAN_LOST_MINUTES * 60_000;
}

/** One repository in the summary. */
export interface RepoSummary {
  /** owner/name, as it was when last written. */
  repo: string;
  /** How its findings stand. Null: it has never been scanned. */
  counts: FindingCounts | null;
  /** The last scan that is over. */
  lastScan: KeptScan | null;
  /** The scan started last, when it is not over yet: see isGoing. */
  going: KeptScan | null;
  /** The inventory kept for it: the commit it is of, and its size. Null: none. */
  inventory: { commit: string; at: string; bytes: number } | null;
  /**
   * What stands in a source's way in this repository though the source is on, a plain sentence
   * by the source's key: "Dependabot alerts are off in this repository". Left out when there is
   * nothing to say. Settings shows it beside the source.
   */
  sourceNotes?: Record<string, string>;
  /** The base images its last scan came to, read or not. Left out when there were none. */
  images?: ImageRead[];
}

/**
 * config/security/summary.json: every repository's counts and scans in one read, for the
 * sidebar's count, the Repositories tab and the schedule. It says nothing that the findings do
 * not: it is written again after every change of them.
 */
export interface SummaryDoc {
  v: 1;
  /** ISO 8601 */
  at: string;
  /** By the repository's number, as text. */
  repositories: Record<string, RepoSummary>;
  /**
   * The run ids of scans given up as lost whose task is not yet known to have stopped, oldest
   * first: the tick asks ECS to stop each until it says the task has stopped or knows it no
   * more, even after a newer scan of the repository has ended. An id is put here in the same
   * write that says its scan failed, and leaves only once its task is known to have stopped.
   * While LOST_SCANS_HOLD or more are here, no scan starts. Left out when there are none.
   */
  lostTasks?: string[];
}

/**
 * How many lost scans whose task is not known to have stopped hold back every new scan
 * (launchScan). Tasks that are asked each minute to stop and do not mean stopping is broken:
 * starting more only adds to what runs, and costs, for nothing. Twenty is far past what one bad
 * minute leaves (a tick settles at most ten lost scans), and well under the hard bound below.
 */
export const LOST_SCANS_HOLD = 20;

/**
 * The most lost scans' run ids read and kept, so the summary cannot grow without end whatever
 * happens. It is never reached in practice: past LOST_SCANS_HOLD only scans already going when
 * the door closed can still be lost: one per repository, and Settings lets at most 100 go at
 * once (RUNS_AT_ONCE_MAX), so the list stays near 120. A thousand leaves room for many more
 * repositories scanned with no limit set, and is some 15 kB, little beside the summary itself.
 */
export const LOST_TASKS_MOST = 1_000;

/** The lost scans' run ids as kept, checked: every one, unless past LOST_TASKS_MOST (then the newest). */
export function readLostTasks(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value.filter((id): id is string => typeof id === "string" && /^[0-9a-f]{12}$/.test(id));
  return [...new Set(ids)].slice(-LOST_TASKS_MOST);
}

/** The list of lost scans with those of `more` it does not hold added at its end, and `gone` taken out. */
export function changedLostTasks(before: readonly string[], more: readonly string[], gone: readonly string[]): string[] {
  return [...before, ...more.filter((runId, at) => !before.includes(runId) && more.indexOf(runId) === at)]
    .filter((runId) => !gone.includes(runId))
    .slice(-LOST_TASKS_MOST);
}

export const emptySummary = (): SummaryDoc => ({ v: 1, at: new Date(0).toISOString(), repositories: {} });

export const emptyRepoSummary = (repo: string): RepoSummary => ({
  repo,
  counts: null,
  lastScan: null,
  going: null,
  inventory: null,
});

/** The most a source's note may be, in characters. */
export const SOURCE_NOTE_CHARS = 300;

/**
 * A repository's notes by source, checked: a key as a source's, a sentence that says something,
 * cut. Null when none is left.
 */
export function readSourceNotes(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) return null;
  const notes: Record<string, string> = {};
  for (const [key, note] of Object.entries(value).slice(0, 40)) {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(key) || typeof note !== "string") continue;
    const text = note.replace(/\s+/g, " ").trim().slice(0, SOURCE_NOTE_CHARS);
    if (text !== "") notes[key] = text;
  }
  return Object.keys(notes).length > 0 ? notes : null;
}

const isTally = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

/**
 * A repository's counts as kept. What waits on a decision, and what is with Autopilot, are each
 * left out when they are not as written (countFindings): the counts then say what they said before.
 */
function readCounts(value: Record<string, unknown>): FindingCounts {
  const { undecided, sent, ...rest } = value;
  const ok = isRecord(undecided) && isTally(undecided.count) && isTally(undecided.exploited) && undecided.exploited <= undecided.count;
  const open = isRecord(rest.open) ? rest.open : {};
  const sentOk = isRecord(sent) && SEVERITIES.every((severity) => isTally(sent[severity]) && isTally(open[severity]) && sent[severity] <= open[severity]);
  return {
    ...(rest as unknown as FindingCounts),
    ...(ok ? { undecided: { count: undecided.count as number, exploited: undecided.exploited as number } } : {}),
    ...(sentOk ? { sent: Object.fromEntries(SEVERITIES.map((severity) => [severity, sent[severity] as number])) as Record<Severity, number> } : {}),
  };
}

/** The summary as kept. Nothing kept, or anything that is not one, is an empty summary: it is counted again as scans report. */
export function readSummaryDoc(value: unknown): SummaryDoc {
  if (!isRecord(value) || value.v !== 1 || !isRecord(value.repositories)) return emptySummary();
  const repositories: Record<string, RepoSummary> = {};
  for (const [id, entry] of Object.entries(value.repositories)) {
    if (!/^[1-9][0-9]{0,15}$/.test(id) || !isRecord(entry) || typeof entry.repo !== "string") continue;
    repositories[id] = {
      repo: entry.repo,
      counts: isRecord(entry.counts) && isRecord(entry.counts.open) && isRecord(entry.counts.kinds) ? readCounts(entry.counts) : null,
      lastScan: isRecord(entry.lastScan) ? (entry.lastScan as unknown as KeptScan) : null,
      going: isRecord(entry.going) ? (entry.going as unknown as KeptScan) : null,
      inventory: isRecord(entry.inventory) ? (entry.inventory as unknown as RepoSummary["inventory"]) : null,
    };
    const notes = readSourceNotes(entry.sourceNotes);
    if (notes !== null) repositories[id]!.sourceNotes = notes;
    const images = readImageReads(entry.images);
    if (images.length > 0) repositories[id]!.images = images;
  }
  const lostTasks = readLostTasks(value.lostTasks);
  return {
    v: 1,
    at: typeof value.at === "string" ? value.at : new Date(0).toISOString(),
    repositories,
    ...(lostTasks.length > 0 ? { lostTasks } : {}),
  };
}

/** One gathering of the vulnerability data: an `advisories` task. */
export interface Gathering {
  runId: string;
  /** Who started it, by login. Null: the schedule did, or a scan that found the data old. */
  by: string | null;
  /** ISO 8601 */
  startedAt: string;
  /** Null while it is going. */
  endedAt: string | null;
  /** Whether it did all of its work. Null while it is going. */
  ok: boolean | null;
  /** What it gathered and matched, or why it failed. Null while it is going. */
  summary: string | null;
}

/**
 * config/security/gathering.json: the gathering that is under way, and the last that ended.
 * One goes at a time: it is claimed by setting `going` on the condition that none is going
 * (isGathering), as a repository's scan is in the summary. Scans that are due wait for it.
 */
export interface GatheringDoc {
  v: 1;
  going: Gathering | null;
  last: Gathering | null;
}

export const emptyGathering = (): GatheringDoc => ({ v: 1, going: null, last: null });

/** How long a gathering may be going before it counts as lost, in minutes: its time limit and a margin. */
export const GATHERING_LOST_MINUTES = 75;

/** Whether a gathering is going now: one that never reported is lost after a while. */
export function isGathering(doc: GatheringDoc, now: number): boolean {
  const going = doc.going;
  if (!going || going.endedAt !== null) return false;
  const started = Date.parse(going.startedAt);
  return Number.isFinite(started) && now - started < GATHERING_LOST_MINUTES * 60_000;
}

const readGathering = (value: unknown): Gathering | null =>
  isRecord(value) && typeof value.runId === "string" && typeof value.startedAt === "string"
    ? {
        runId: value.runId,
        by: typeof value.by === "string" ? value.by : null,
        startedAt: value.startedAt,
        endedAt: typeof value.endedAt === "string" ? value.endedAt : null,
        ok: typeof value.ok === "boolean" ? value.ok : null,
        summary: typeof value.summary === "string" ? value.summary : null,
      }
    : null;

/** The document as kept. Nothing kept, or anything that is not one, says that none is going and none has ended. */
export function readGatheringDoc(value: unknown): GatheringDoc {
  if (!isRecord(value) || value.v !== 1) return emptyGathering();
  return { v: 1, going: readGathering(value.going), last: readGathering(value.last) };
}

/** config/security/repositories.json: the repositories the GitHub App can see, as last read from GitHub. */
export interface RepositoriesDoc {
  v: 1;
  /** When GitHub was last asked. ISO 8601. */
  at: string;
  repositories: SeenRepository[];
  /** True when the App sees more than are listed. */
  more: boolean;
}

/** How long the list of repositories is used before GitHub is asked again, in minutes. */
export const REPOSITORIES_FRESH_MINUTES = 10;

export function readRepositoriesDoc(value: unknown): RepositoriesDoc | null {
  if (!isRecord(value) || value.v !== 1 || typeof value.at !== "string" || !Array.isArray(value.repositories)) return null;
  const repositories = value.repositories.filter(
    (one): one is SeenRepository =>
      isRecord(one) &&
      typeof one.id === "number" &&
      typeof one.fullName === "string" &&
      typeof one.defaultBranch === "string" &&
      typeof one.installationId === "number",
  );
  return { v: 1, at: value.at, repositories, more: value.more === true };
}

/** config/security/salt.json: what is mixed into the hash of a secret's value. Made once. */
export interface SaltDoc {
  v: 1;
  /** 64 hex characters. */
  salt: string;
  /** ISO 8601 */
  at: string;
}

export function readSaltDoc(value: unknown): SaltDoc | null {
  return isRecord(value) && value.v === 1 && typeof value.salt === "string" && /^[0-9a-f]{64}$/.test(value.salt) && typeof value.at === "string"
    ? { v: 1, salt: value.salt, at: value.at }
    : null;
}
