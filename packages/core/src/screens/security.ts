/**
 * Security: what scans found in every repository the GitHub App can see, in one list; the
 * repositories and their scans; one finding's page; and the settings scans go by. Browser-safe:
 * types, lists and checks only.
 *
 * A repository is known here by its "owner/name" and nothing else: there may be any number of
 * them, in any language. A source is whatever reported a finding: a scanner, a vulnerability
 * database, GitHub's own alerts. The server names its sources; no screen knows one by name.
 *
 * The calls:
 *   GET  /api/security/findings             FindingsData
 *   GET  /api/security/findings/:id         FindingDetail
 *   POST /api/security/findings/:id/ticket  FindingTicketRequest, answers FindingTicketResult
 *   POST /api/security/findings/:id/state   FindingStateRequest, answers FindingDetail
 *   POST /api/security/send                 SendFindingsRequest, answers SendFindingsResult
 *   GET  /api/security/repositories         SecurityReposData
 *   POST /api/security/scans                ScanRequest, answers ScanStarted
 *   GET  /api/security/settings             SecuritySettingsData
 *   PUT  /api/security/settings             SaveSecuritySettingsRequest, answers SecuritySettingsData
 * and the frame's answer (GET /api/shell) counts the critical and high findings that wait on a
 * person (needsYou) as `counts.security`, left out when there are none. A server without these calls answers 404,
 * and Security then says it is not there yet.
 */
import type { Checked } from "../ask";
import type { PullRef, Status } from "../web";

/** How bad a finding is, worst first. */
export const SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type Severity = (typeof SEVERITIES)[number];

/**
 * What a finding is about: a package the code depends on, the code itself, a secret left in
 * the repository, a container image, or a GitHub Actions workflow.
 */
export const FINDING_KINDS = ["dependency", "code", "secret", "image", "workflow"] as const;
export type FindingKind = (typeof FINDING_KINDS)[number];

/**
 * Where a finding stands: `new`; `ticket`, a ticket exists; `fixing`, a pull request is open;
 * `fixed`, a later scan no longer sees it; `accepted`, the risk is accepted until a date;
 * `dismissed`, it is not a problem.
 */
export const FINDING_STATES = ["new", "ticket", "fixing", "fixed", "accepted", "dismissed"] as const;
export type FindingState = (typeof FINDING_STATES)[number];

/** The states of a finding that is still there and still to be dealt with. */
export const OPEN_STATES: readonly FindingState[] = ["new", "ticket", "fixing"];

export const isOpenState = (state: FindingState): boolean => OPEN_STATES.includes(state);

/**
 * Whether a finding waits on a person: it is new, or its ticket is done with it (the ticket's
 * pull request was merged, and the scan after still saw it). Either can be sent to Autopilot.
 * Every other open finding is with Autopilot (isWithAutopilot). `pull` is the finding's pull
 * request as the list or the kept finding has it; `state` is its state now.
 */
export const needsYou = (finding: { state: FindingState; pull: { state: PullRef["state"] } | null }): boolean =>
  finding.state === "new" || (finding.state === "ticket" && finding.pull?.state === "merged");

/** Whether a finding is open and handed to Autopilot: a ticket or a pull request is at work on it. */
export const isWithAutopilot = (finding: { state: FindingState; pull: { state: PullRef["state"] } | null }): boolean =>
  isOpenState(finding.state) && !needsYou(finding);

/** The severities the sidebar counts, and the ones the ticket rule acts on. */
export const URGENT_SEVERITIES: readonly Severity[] = ["critical", "high"];

/**
 * Whether a finding is one the sidebar counts: critical or high, and waiting on a person (the
 * list's Needs you). One handed to Autopilot is in hand, and its ticket has its own place.
 */
export const isUrgent = (finding: { state: FindingState; severity: Severity; pull: { state: PullRef["state"] } | null }): boolean =>
  needsYou(finding) && URGENT_SEVERITIES.includes(finding.severity);

/**
 * The State filter's choices, as the list offers them: what waits on a person (the list opens
 * on it), what is with Autopilot, each settled state, and everything. One choice at a time.
 */
export const STATE_CHOICES = ["need", "sent", "fixed", "accepted", "dismissed", "all"] as const;
export type StateChoice = (typeof STATE_CHOICES)[number];

/** The limits both sides hold the texts and the lists to. */
export const SECURITY_LIMITS = {
  /** The findings one answer lists. With more, the most urgent are listed and `more` says so. */
  findings: 1_000,
  /** The repositories one answer lists. */
  repos: 500,
  /** A finding's one line. */
  title: 200,
  /** What it is, and why it matters here. */
  text: 4_000,
  /** One of a finding's other names. */
  name: 80,
  names: 12,
  sources: 12,
  /** The places the list shows evidence for. */
  evidence: 8,
  /** The lines kept around one place, and the characters of one line. */
  lines: 12,
  line: 400,
  /** The steps of a fix, and the characters of one step or its command. */
  steps: 12,
  step: 600,
  history: 100,
  links: 8,
  /** The reason a person gives for accepting a risk or dismissing a finding. */
  reason: 500,
  /** The longest a risk can be accepted for, in days. */
  acceptDays: 365,
  /** The days the trend goes back. */
  trendDays: 90,
  /** The repositories that may have a schedule of their own. */
  each: 200,
  /**
   * The findings one Send to Autopilot may name, and the repositories they may be in: each
   * repository is a ticket made and a run started, one after another, and the answer has to come
   * well inside the control function's minute.
   */
  sendIds: 100,
  sendRepos: 5,
} as const;

/**
 * What the server says when it refuses, word for word, as the `error` of a 404 or a 409. The
 * screens turn each into words for the person; the server says none of them any other way.
 */
export const SECURITY_SAID = {
  /** 404: the id names no finding. */
  noFinding: "no such finding",
  /** 404: the GitHub App cannot see that repository. */
  noRepo: "no such repository",
  /** 409: one scan of a repository at a time. */
  scanning: "a scan of this repository is going already",
  /** 409: a finding has one ticket. */
  hasTicket: "the finding has a ticket already",
  /** 409: a ticket, an acceptance or a dismissal is for a finding that is still open. */
  notOpen: "the finding is not open",
  /** 409: only an accepted or dismissed finding goes back to new. */
  notSetAside: "the finding is neither accepted nor dismissed",
  /** 409: there is nowhere to keep findings or settings yet. */
  noBucket: "Autopilot has no bucket to keep security findings in yet",
  /** 409: two saves at once. */
  busy: "another change is being saved: try again",
  /** 409: a scan takes an agent slot, and Settings' Runs at once are all in use. */
  slotsFull: "every agent slot is in use: try again when a run ends",
  /**
   * 409: twenty or more scans that never reported have workers not known to have stopped, so no
   * scan starts until they have (LOST_SCANS_HOLD).
   */
  lostStopping: "earlier scans never reported and their workers have not stopped yet: no scan starts until they have",
  /** 409: the branch scans read has no commit: an empty repository. */
  nothingToScan: "the repository's branch has no commit to scan",
  /**
   * 409: the control function does not know the address its workers call back on yet (it
   * learns it from any call that comes in through it), so a scan could not report back.
   */
  noAddress: "Autopilot does not know its own address yet, so a scan could not report back: try again in a few minutes",
} as const;

/** A finding's id: it is part of an address, so it fits one. */
export const FINDING_ID = /^(?!\.+$)[A-Za-z0-9._-]{1,64}$/;

/** A CVE id, as MITRE writes it. */
export const CVE_ID = /^CVE-\d{4}-\d{4,7}$/;

/** A repository, as owner/name. */
export const REPO_FULL_NAME = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;

/** A source's key, as the settings name it. */
export const SOURCE_KEY = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** The package a vulnerability is in. */
export interface FindingPackage {
  /** As the vulnerability data names it: "npm", "PyPI", "Maven", "Go", "Alpine:v3.18", "GitHub Actions". */
  ecosystem: string;
  name: string;
  /** The version found. Null when the scan could not tell. */
  found: string | null;
  /** The first version without the problem, in the found version's line. Null: none is known. */
  fixed: string | null;
}

/** A place in a repository. */
export interface FindingPlace {
  /** The file, from the repository's root. */
  path: string;
  /** The line it starts on. Null: the whole file. */
  line: number | null;
  /** The file on GitHub at the commit scanned. Null when it is not known. */
  url: string | null;
}

/** Something that reported a finding. */
export interface FindingSource {
  key: string;
  /** As people know it: "OSV", "GitHub Dependabot alerts". */
  name: string;
}

/** The ticket made for a finding. */
export interface FindingTicket {
  key: string;
  /** The ticket in the tracker. */
  url: string;
  /** Where the ticket stands on Autopilot. Null: it was not sent to Autopilot, or that is not known. */
  status: Status | null;
  /**
   * Whether it was sent to Autopilot (given the label that starts a run). False: it was only
   * made, and nothing starts on it until a person says so. Left out by a server from before it.
   */
  sent?: boolean;
}

/** A CVE's EPSS score: FIRST's estimate of how likely it is to be exploited in the next 30 days. */
export interface FindingEpss {
  /** The probability, 0 to 1. */
  probability: number;
  /** The share of all scored CVEs at or below this one, 0 to 1. */
  percentile: number;
}

/** For a CVE in a base image: the base, and whether a newer build of it fixes the CVE. */
export interface FindingBase {
  /** As the Dockerfile names it, without a digest: "node:22-bookworm-slim". */
  image: string;
  /** "linux/amd64" unless the FROM names another. */
  platform: string;
  /** The build that was read, in short (its digest's first 12 characters). */
  digest: string;
  /** Whether the FROM pins that build. */
  pinned: boolean;
  /** Today's build of the tag, in short, when the pin is to an older one. Null: none. */
  latest: string | null;
  /** "move-pin": moving the pin to today's build fixes it. "upgrade": upgrading the package in the Dockerfile fixes it. "none": no fix is known. */
  fix: "move-pin" | "upgrade" | "none";
}

/** One base image a repository's last scan came to, as the Repositories tab lists it. */
export interface RepoImage {
  /** As the Dockerfiles name it, without a digest. */
  image: string;
  platform: string;
  /** Where it is named: "Dockerfile:1", "api/Dockerfile:3". */
  places: string[];
  /** Whether what is inside was read. */
  read: boolean;
  /** Why it was not read, or what fell short. Null: nothing to say. */
  note: string | null;
  /** The findings it brought. */
  found: number;
  /** Its other CVEs: counted, never listed. */
  counted: number;
  /** False: a build stage only, whose packages do not ship. */
  ships: boolean;
  /** Its critical and high CVEs, listed or not. */
  severe: number;
  /** Of those, how many have a fix. */
  severeFixed: number;
}

/** One finding, as the list shows it: one problem in one repository. */
export interface FindingRow {
  id: string;
  kind: FindingKind;
  severity: Severity;
  state: FindingState;
  /** One line that says what is wrong. */
  title: string;
  /** Its CVE id. Null: it has none, as a leaked secret has none. */
  cve: string | null;
  /** Its other names: a GHSA, PYSEC or GO id, a CWE, a scanner's rule. */
  names: string[];
  /** The CVSS base score, 0 to 10. Null: it has none. */
  score: number | null;
  /**
   * Whether it is on CISA's list of vulnerabilities known to be exploited. Null: the list does
   * not speak of it, as of anything without a CVE id.
   */
  exploited: boolean | null;
  /** Its EPSS score. Left out when FIRST has none for the CVE, as for anything without a CVE id. */
  epss?: FindingEpss;
  /** The package it is in. Null: it is not in a package. */
  package: FindingPackage | null;
  /** owner/name */
  repo: string;
  /** Where in the repository: the first place. The finding's page has them all. Null: no one file. */
  place: FindingPlace | null;
  /** Every source that reported it. */
  sources: FindingSource[];
  /** When a scan first saw it, and when one last did. ISO 8601. */
  firstSeenAt: string;
  lastSeenAt: string;
  /** When it came to the state it is in. ISO 8601. */
  stateAt: string;
  /** The ticket made for it. Null: none. */
  ticket: FindingTicket | null;
  /** The pull request that fixes it. Null: none. */
  pull: PullRef | null;
  /** The last day the risk is accepted, YYYY-MM-DD. Null unless it is accepted. */
  acceptedUntil: string | null;
  /** For a CVE in a base image. Left out for any other finding. */
  base?: FindingBase;
  /**
   * Present when the list may send it to Autopilot: it is open, no ticket is at work on it (none
   * was made, or the run of the one it had was merged and left it), and Autopilot's coding runs
   * work on its repository. Left out otherwise.
   */
  send?: FindingSend;
}

/** What the list needs to send a finding to Autopilot. */
export interface FindingSend {
  /**
   * The change that fixes it. Findings of one repository with the same `fix` are fixed by one
   * change, and go in one ticket together: ticking one sends the others too.
   */
  fix: string;
}

/** How many findings are open, counted before the list was cut. */
export interface FindingTotals {
  open: Record<Severity, number>;
  /** The open ones known to be exploited. */
  exploited: number;
  /**
   * Of the open ones, those with Autopilot (isWithAutopilot), by severity: the rest wait on a
   * person. Left out by a server from before it, and by a summary written before it was counted.
   */
  sent?: Record<Severity, number>;
}

/** One day of the trend. */
export interface TrendPoint {
  /** YYYY-MM-DD, in UTC. */
  day: string;
  /** The findings open at the end of that day. */
  open: Record<Severity, number>;
  /** The findings first seen that day, and the ones a scan that day no longer saw. */
  found: number;
  fixed: number;
}

/** GET /api/security/findings */
export interface FindingsData {
  /** ISO 8601 */
  generatedAt: string;
  /** Every repository's findings, in any state. The screen orders them (`compareFindings`). */
  findings: FindingRow[];
  /** True when there are more than SECURITY_LIMITS.findings: the most urgent are listed. */
  more: boolean;
  totals: FindingTotals;
  /** When the newest scan of any repository finished. Null: none has. */
  lastScanAt: string | null;
  /** The open findings day by day, oldest first, at most SECURITY_LIMITS.trendDays. Empty: nothing is kept yet. */
  trend: TrendPoint[];
}

/** One line of a file, as a scan read it. */
export interface EvidenceLine {
  /** The line's number in the file. */
  n: number;
  text: string;
  /** The finding is on this line. */
  hit: boolean;
}

/** What a scan saw at one place. */
export interface FindingEvidence {
  place: FindingPlace;
  /** One line on what was seen there: "lodash 4.17.20, brought in by express-validator". */
  note: string | null;
  /**
   * The lines around it. Null: none are kept. A secret's lines are never kept and never sent:
   * its value appears nowhere in any answer.
   */
  lines: EvidenceLine[] | null;
}

/** One step of a fix. */
export interface FixStep {
  text: string;
  /** The command the step runs, or the line it changes. Null: the step has none. */
  command: string | null;
}

/** One source's own record of a finding. */
export interface FindingReport {
  source: FindingSource;
  /** The source's own name for it: "Alert 12", "GHSA-jfh8-c2jp-5v3q", a rule's id. Null: none. */
  ref: string | null;
  /** Where the source shows it. Null: nowhere to link to. */
  url: string | null;
  /** When the source first reported it. ISO 8601. */
  at: string;
}

/** What can happen to a finding, as its history tells it. */
export const FINDING_EVENTS = ["found", "ticket", "pull", "merged", "fixed", "accepted", "dismissed", "reopened"] as const;
export type FindingEventKind = (typeof FINDING_EVENTS)[number];

/** One line of a finding's history. */
export interface FindingEvent {
  /** ISO 8601 */
  at: string;
  kind: FindingEventKind;
  /** What happened, in words: "Ticket ENG-640 made", "The scan of 3f2c1ab no longer sees it". */
  text: string;
  /** Who did it, by login. Null: Autopilot did, or a scan. */
  by: string | null;
  /** The ticket, the pull request or the scan it speaks of. Null: none. */
  url: string | null;
}

/** Why a finding was set aside. */
export interface FindingDecision {
  /** The last day the risk is accepted, YYYY-MM-DD. Null: it was dismissed as not a problem. */
  until: string | null;
  reason: string;
  /** Who decided, by login. Null: not known. */
  by: string | null;
  /** ISO 8601 */
  at: string;
}

/** What the person at the screen may do with a finding. */
export interface FindingCan {
  /** Make a ticket for it. */
  ticket: boolean;
  /** Make a ticket and send it to Autopilot. */
  start: boolean;
  /** Accept the risk until a date. */
  accept: boolean;
  /** Say it is not a problem. */
  dismiss: boolean;
  /** Take an accepted or dismissed finding back to new. */
  reopen: boolean;
  /** Why nothing can be done, in words: "Only an approver or an admin can act on a finding." Null: something can. */
  whyNot: string | null;
  /** Why the risk cannot be accepted nor the finding dismissed here, when only an admin can. Left out: they can, or there is nothing to settle. */
  settleWhyNot?: string;
}

/** GET /api/security/findings/:id, and what a change of state answers. */
export interface FindingDetail extends FindingRow {
  /** ISO 8601 */
  generatedAt: string;
  /** What the problem is, from the advisory or the rule. */
  summary: string;
  /** Why it matters in this repository: where the code meets it, and what could follow. Null: nobody has looked yet. */
  why: string | null;
  /** The CVSS vector the score comes from. Null: none. */
  vector: string | null;
  /** The commit the last scan read, in short. Null: not known. */
  commit: string | null;
  /** What was seen, place by place. */
  evidence: FindingEvidence[];
  /** The steps that fix it, in order. Empty: none are known. */
  fix: FixStep[];
  /** Every source's own record of it. */
  reports: FindingReport[];
  /** What happened to it, oldest first. */
  history: FindingEvent[];
  /** Why it was accepted or dismissed. Null unless it is. */
  decision: FindingDecision | null;
  /** Where to read more: the advisory, the database's page. */
  links: { label: string; url: string }[];
  can: FindingCan;
}

/** POST /api/security/findings/:id/ticket */
export interface FindingTicketRequest {
  /** True: send the ticket to Autopilot as soon as it is made. */
  start: boolean;
}

export interface FindingTicketResult {
  /** The finding as it is now: it has its ticket. */
  finding: FindingDetail;
  /** Whether the ticket was sent to Autopilot. */
  started: boolean;
  /** Why it was not, when it was asked for: "Autopilot is paused". Null otherwise. */
  notStarted: string | null;
}

/** POST /api/security/send: the findings a person ticked in the list, by id. */
export interface SendFindingsRequest {
  ids: string[];
}

/**
 * What came of one repository's ticket:
 * - `sent`: made, or named again, and sent to Autopilot;
 * - `notStarted`: made, and Autopilot did not take it (`why` says why);
 * - `notMade`: Linear could not make it, and nothing was kept: sending again names the same ticket;
 * - `none`: nothing was left to send, or Autopilot does not work on the repository (`why` says so).
 */
export const SEND_OUTCOMES = ["sent", "notStarted", "notMade", "none"] as const;
export type SendOutcome = (typeof SEND_OUTCOMES)[number];

/** One repository's part of a Send to Autopilot: one ticket for everything ticked in it. */
export interface SentRepo {
  /** owner/name */
  repo: string;
  outcome: SendOutcome;
  /** The ticket. Null when none was made. */
  ticket: { key: string; url: string } | null;
  /** The findings the ticket carries, and how many of them were not ticked: the same changes fix them. */
  findings: number;
  fellows: number;
  /** Why it was not started, or why nothing was sent, in words. Null otherwise. */
  why: string | null;
  /** The ticked findings left out: they have a ticket already, or are no longer open. */
  hasTicket: number;
  notOpen: number;
  /**
   * The ticked findings whose fixes did not fit in the ticket's text, which names everything it
   * carries: left as they were, open and without a ticket, to be sent next.
   */
  notFit: number;
}

/** What a Send to Autopilot answers: one part for each repository the ticked findings are in. */
export interface SendFindingsResult {
  repos: SentRepo[];
}

/** What a Send to Autopilot that asks too much is told, as the 400's `error`. */
export const SEND_SAID = {
  none: "Tick at least one finding to send.",
  tooMany: `Tick at most ${SECURITY_LIMITS.sendIds} findings at a time.`,
  tooManyRepos: `Send the findings of at most ${SECURITY_LIMITS.sendRepos} repositories at a time.`,
} as const;

/** POST /api/security/findings/:id/state. It answers the finding as it is now. */
export type FindingStateRequest =
  /** The risk is accepted through `until` (YYYY-MM-DD). From the day after, in UTC, the finding is new again. */
  | { state: "accepted"; until: string; reason: string }
  | { state: "dismissed"; reason: string }
  /** Back to new, from accepted or dismissed. */
  | { state: "new" };

/** How a scan was started: by a person, by the schedule, or by a pull request Autopilot opened. */
export const SCAN_TRIGGERS = ["person", "schedule", "pull"] as const;
export type ScanTrigger = (typeof SCAN_TRIGGERS)[number];

/** A scan that finished. */
export interface RepoScan {
  /** When it finished. ISO 8601. */
  at: string;
  /** The commit it read, in short. Null: not known. */
  commit: string | null;
  /** False: it did not finish its work, and `detail` says why. */
  ok: boolean;
  /** Why it failed, or what it left out. Null: nothing to say. */
  detail: string | null;
  /** The kinds it looked for: a repository without a Dockerfile has no image to look at. */
  looked: FindingKind[];
  trigger: ScanTrigger;
  /** Who started it, by login. Null: nobody did. */
  by: string | null;
}

/** One repository the GitHub App can see. */
export interface SecurityRepo {
  /** owner/name */
  fullName: string;
  /** The repository on GitHub. */
  url: string;
  /** Its main language, as GitHub names it. Null: none is named. */
  language: string | null;
  /** The branch scans read. */
  branch: string;
  /** The last scan that finished. Null: it has never been scanned. */
  lastScan: RepoScan | null;
  /** The scan going now. Null: none is. */
  scanning: { since: string; trigger: ScanTrigger; by: string | null } | null;
  /** When the schedule scans it next. ISO 8601. Null: no schedule does. */
  nextScanAt: string | null;
  /** Its open findings, by kind and by severity. Null: it has never been scanned. */
  open: { kinds: Record<FindingKind, number>; severities: Record<Severity, number> } | null;
  /** The base images its last scan came to, read or not. Left out when there were none. */
  images?: RepoImage[];
}

/** GET /api/security/repositories */
export interface SecurityReposData {
  /** ISO 8601 */
  generatedAt: string;
  /** Every repository the GitHub App can see, scanned or not. */
  repos: SecurityRepo[];
  /** True when there are more than SECURITY_LIMITS.repos. */
  more: boolean;
  /** Whether the person at the screen may start a scan. */
  canScan: boolean;
  /** Why not, in words. Null when they may. */
  whyNot: string | null;
}

/** POST /api/security/scans */
export interface ScanRequest {
  /** owner/name */
  repo: string;
}

export interface ScanStarted {
  /** The repository as it is now: its scan is going. */
  repo: SecurityRepo;
}

/** How often the schedule scans: never, once a day, or once a week. A person can always scan by hand. */
export const SCAN_EVERY = ["off", "day", "week"] as const;
export type ScanEvery = (typeof SCAN_EVERY)[number];

/** A schedule. The hour and the weekday are in UTC; both are kept while it is off. */
export interface ScanSchedule {
  every: ScanEvery;
  /** The hour scans start, 0 to 23, in UTC. */
  hour: number;
  /** The day a weekly scan runs: 0 is Sunday, 6 is Saturday, in UTC. */
  weekday: number;
}

/** When scans run by themselves. */
export interface ScanWhen {
  schedule: ScanSchedule;
  /** Scan each pull request Autopilot opens. */
  onPull: boolean;
}

/** A repository that goes by its own. */
export interface RepoScanWhen extends ScanWhen {
  /** owner/name */
  repo: string;
}

/** What is kept while nobody has saved anything: every repository each day at 06:00 UTC, and each pull request Autopilot opens. */
export const DEFAULT_SCAN_WHEN: ScanWhen = { schedule: { every: "day", hour: 6, weekday: 1 }, onPull: true };

/** A source of findings, as Settings lists it. */
export interface SecuritySource {
  key: string;
  name: string;
  /** One line: what it reads, and what it finds. */
  what: string;
  /** The kinds of finding it gives. */
  kinds: FindingKind[];
  on: boolean;
  /** What stands in its way though it is on: "Dependabot alerts are off in 2 repositories". Null: nothing. */
  note: string | null;
}

/** GET /api/security/settings, and what saving answers. */
export interface SecuritySettingsData {
  /** ISO 8601 */
  generatedAt: string;
  /** When scans run, for every repository that has no entry in `each`. */
  when: ScanWhen;
  /** The repositories that go by their own. */
  each: RepoScanWhen[];
  /** The rule that makes a ticket by itself for each new critical or high finding. Off until a person turns it on. */
  autoTicket: { on: boolean };
  /** Every source, on or off. */
  sources: SecuritySource[];
  /** Every repository the GitHub App can see, as owner/name. */
  repos: string[];
  /** Who saved last, by login, and when (ISO 8601). Null while nobody has. */
  changedBy: string | null;
  changedAt: string | null;
  /** Whether the person at the screen may save. */
  canSave: boolean;
  /** Why not, in words. Null when they may. */
  whyNot: string | null;
}

/** PUT /api/security/settings: the whole setting, as it is to be kept. */
export interface SaveSecuritySettingsRequest {
  when: ScanWhen;
  each: RepoScanWhen[];
  autoTicket: { on: boolean };
  /** Each source the person turned on or off. A source left out stays as it is. */
  sources: { key: string; on: boolean }[];
}

/**
 * The list's order, most urgent first: what is still open before what is settled, what is known
 * to be exploited before the rest, then the worse severity, the higher score, and the one seen
 * first.
 */
export function compareFindings(a: FindingRow, b: FindingRow): number {
  return (
    Number(isOpenState(b.state)) - Number(isOpenState(a.state)) ||
    Number(b.exploited === true) - Number(a.exploited === true) ||
    SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity) ||
    (b.score ?? -1) - (a.score ?? -1) ||
    a.firstSeenAt.localeCompare(b.firstSeenAt) ||
    a.id.localeCompare(b.id)
  );
}

/** The open findings by severity, the open ones known to be exploited, and those with Autopilot, counted from a list. */
export function totalsOf(findings: readonly FindingRow[]): FindingTotals {
  const open: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  const sent: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
  let exploited = 0;
  for (const finding of findings) {
    if (!isOpenState(finding.state)) continue;
    open[finding.severity] += 1;
    if (isWithAutopilot(finding)) sent[finding.severity] += 1;
    if (finding.exploited === true) exploited += 1;
  }
  return { open, exploited, sent };
}

/** How many open findings wait on a person, and how many are with Autopilot. Null: the totals do not say (a server from before it). */
export function needAndSent(totals: FindingTotals): { needYou: number; sent: number } | null {
  if (totals.sent === undefined) return null;
  const sent = SEVERITIES.reduce((sum, severity) => sum + totals.sent![severity], 0);
  const open = SEVERITIES.reduce((sum, severity) => sum + totals.open[severity], 0);
  return { needYou: Math.max(open - sent, 0), sent };
}

/**
 * What the sidebar counts: the critical and high findings that wait on a person. Totals that do
 * not say which are with Autopilot (written before it was counted) give every open one.
 */
export const urgentCount = (totals: FindingTotals): number =>
  URGENT_SEVERITIES.reduce((sum, severity) => sum + Math.max(totals.open[severity] - (totals.sent?.[severity] ?? 0), 0), 0);

/** The last day a risk accepted on `today` may run to. Both are YYYY-MM-DD, in UTC. */
export function lastAcceptDay(today: string): string {
  const day = new Date(`${today}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + SECURITY_LIMITS.acceptDays);
  return day.toISOString().slice(0, 10);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const fail = (why: string): { ok: false; why: string } => ({ ok: false, why });

/** A text that is not blank and not longer than `max`. */
const isText = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim() !== "" && value.length <= max;

const isTextOrNull = (value: unknown, max: number): value is string | null => value === null || isText(value, max);

const isTime = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

/** A day that exists, as YYYY-MM-DD. */
export function isDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

/** An address a page may link to: https, and nothing else. */
const isLink = (value: unknown): value is string => typeof value === "string" && /^https:\/\/\S{1,2000}$/.test(value);

const isLinkOrNull = (value: unknown): value is string | null => value === null || isLink(value);

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

const isOneOf = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === "string" && (list as readonly string[]).includes(value);

const isList = <T>(value: unknown, max: number, each: (one: unknown) => one is T): value is T[] =>
  Array.isArray(value) && value.length <= max && value.every(each);

const isCounts = <K extends string>(keys: readonly K[], value: unknown): value is Record<K, number> =>
  isRecord(value) && keys.every((key) => isCount(value[key]));

const isRepoName = (value: unknown): value is string => typeof value === "string" && REPO_FULL_NAME.test(value);

const isLogin = (value: unknown): value is string | null => value === null || isText(value, 100);

const L = SECURITY_LIMITS;

const isPackage = (value: unknown): value is FindingPackage =>
  isRecord(value) &&
  isText(value.ecosystem, L.name) &&
  isText(value.name, L.title) &&
  isTextOrNull(value.found, L.name) &&
  isTextOrNull(value.fixed, L.name);

const isPlace = (value: unknown): value is FindingPlace =>
  isRecord(value) &&
  isText(value.path, L.line) &&
  (value.line === null || (isCount(value.line) && value.line >= 1)) &&
  isLinkOrNull(value.url);

/** A share: a number from 0 to 1. */
const isShare = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1;

const isEpss = (value: unknown): value is FindingEpss =>
  isRecord(value) && isShare(value.probability) && isShare(value.percentile);

const isSource = (value: unknown): value is FindingSource =>
  isRecord(value) && typeof value.key === "string" && SOURCE_KEY.test(value.key) && isText(value.name, L.name);

const STATUSES: readonly Status[] = ["queued", "agent_working", "needs_you", "failed", "blocked", "merged", "done", "cancelled"];

const isTicket = (value: unknown): value is FindingTicket =>
  isRecord(value) &&
  isText(value.key, L.name) &&
  isLink(value.url) &&
  (value.status === null || isOneOf(STATUSES, value.status)) &&
  (value.sent === undefined || typeof value.sent === "boolean");

const PULL_STATES: readonly PullRef["state"][] = ["open", "merged", "closed"];

const isPull = (value: unknown): value is PullRef =>
  isRecord(value) && isRepoName(value.repo) && isCount(value.number) && isLink(value.url) && isOneOf(PULL_STATES, value.state);

const isSend = (value: unknown): value is FindingSend =>
  isRecord(value) && typeof value.fix === "string" && FINDING_ID.test(value.fix);

/** Whether a value is a finding as the list shows it. */
export function isFindingRow(value: unknown): value is FindingRow {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    FINDING_ID.test(value.id) &&
    isOneOf(FINDING_KINDS, value.kind) &&
    isOneOf(SEVERITIES, value.severity) &&
    isOneOf(FINDING_STATES, value.state) &&
    isText(value.title, L.title) &&
    (value.cve === null || (typeof value.cve === "string" && CVE_ID.test(value.cve))) &&
    isList(value.names, L.names, (name): name is string => isText(name, L.name)) &&
    (value.score === null || (typeof value.score === "number" && value.score >= 0 && value.score <= 10)) &&
    (value.exploited === null || typeof value.exploited === "boolean") &&
    // Left out, or whole: null is not a score.
    (value.epss === undefined || isEpss(value.epss)) &&
    (value.package === null || isPackage(value.package)) &&
    isRepoName(value.repo) &&
    (value.place === null || isPlace(value.place)) &&
    isList(value.sources, L.sources, isSource) &&
    isTime(value.firstSeenAt) &&
    isTime(value.lastSeenAt) &&
    isTime(value.stateAt) &&
    (value.ticket === null || isTicket(value.ticket)) &&
    (value.pull === null || isPull(value.pull)) &&
    (value.acceptedUntil === null || isDay(value.acceptedUntil)) &&
    (value.base === undefined || isBase(value.base)) &&
    (value.send === undefined || isSend(value.send))
  );
}

const SHORT_DIGEST = /^[0-9a-f]{12}$/;

const isBase = (value: unknown): value is FindingBase =>
  isRecord(value) &&
  isText(value.image, L.line) &&
  isText(value.platform, L.name) &&
  typeof value.digest === "string" &&
  SHORT_DIGEST.test(value.digest) &&
  typeof value.pinned === "boolean" &&
  (value.latest === null || (typeof value.latest === "string" && SHORT_DIGEST.test(value.latest))) &&
  (value.fix === "move-pin" || value.fix === "upgrade" || value.fix === "none");

const isRepoImage = (value: unknown): value is RepoImage =>
  isRecord(value) &&
  isText(value.image, L.line) &&
  isText(value.platform, L.name) &&
  isList(value.places, 10, (place): place is string => isText(place, L.line)) &&
  typeof value.read === "boolean" &&
  isTextOrNull(value.note, L.step) &&
  isCount(value.found) &&
  isCount(value.counted) &&
  typeof value.ships === "boolean" &&
  isCount(value.severe) &&
  isCount(value.severeFixed);

/** Counts by severity, none more than `of` has. */
const isPartOf = (value: unknown, of: Record<Severity, number>): value is Record<Severity, number> =>
  isCounts(SEVERITIES, value) && SEVERITIES.every((severity) => value[severity] <= of[severity]);

const isTotals = (value: unknown): value is FindingTotals =>
  isRecord(value) &&
  isCounts(SEVERITIES, value.open) &&
  isCount(value.exploited) &&
  (value.sent === undefined || isPartOf(value.sent, value.open));

const isTrendPoint = (value: unknown): value is TrendPoint =>
  isRecord(value) && isDay(value.day) && isCounts(SEVERITIES, value.open) && isCount(value.found) && isCount(value.fixed);

/** Whether a body is what GET /api/security/findings answers. One finding that does not read fails it all. */
export function isFindingsData(body: unknown): body is FindingsData {
  return (
    isRecord(body) &&
    isTime(body.generatedAt) &&
    isList(body.findings, L.findings, isFindingRow) &&
    typeof body.more === "boolean" &&
    isTotals(body.totals) &&
    (body.lastScanAt === null || isTime(body.lastScanAt)) &&
    isList(body.trend, L.trendDays, isTrendPoint)
  );
}

const isEvidenceLine = (value: unknown): value is EvidenceLine =>
  isRecord(value) && isCount(value.n) && typeof value.text === "string" && value.text.length <= L.line && typeof value.hit === "boolean";

const isEvidence = (value: unknown): value is FindingEvidence =>
  isRecord(value) &&
  isPlace(value.place) &&
  isTextOrNull(value.note, L.step) &&
  (value.lines === null || isList(value.lines, L.lines, isEvidenceLine));

const isFixStep = (value: unknown): value is FixStep =>
  isRecord(value) && isText(value.text, L.step) && isTextOrNull(value.command, L.step);

const isReport = (value: unknown): value is FindingReport =>
  isRecord(value) && isSource(value.source) && isTextOrNull(value.ref, L.name) && isLinkOrNull(value.url) && isTime(value.at);

const isEvent = (value: unknown): value is FindingEvent =>
  isRecord(value) &&
  isTime(value.at) &&
  isOneOf(FINDING_EVENTS, value.kind) &&
  isText(value.text, L.step) &&
  isLogin(value.by) &&
  isLinkOrNull(value.url);

const isDecision = (value: unknown): value is FindingDecision =>
  isRecord(value) &&
  (value.until === null || isDay(value.until)) &&
  isText(value.reason, L.reason) &&
  isLogin(value.by) &&
  isTime(value.at);

const isCan = (value: unknown): value is FindingCan =>
  isRecord(value) &&
  typeof value.ticket === "boolean" &&
  typeof value.start === "boolean" &&
  typeof value.accept === "boolean" &&
  typeof value.dismiss === "boolean" &&
  typeof value.reopen === "boolean" &&
  isTextOrNull(value.whyNot, L.step) &&
  (value.settleWhyNot === undefined || isText(value.settleWhyNot, L.step));

const isReadMore = (value: unknown): value is { label: string; url: string } =>
  isRecord(value) && isText(value.label, L.name) && isLink(value.url);

/** Whether a body is what GET /api/security/findings/:id answers. */
export function isFindingDetail(body: unknown): body is FindingDetail {
  return (
    isFindingRow(body) &&
    isRecord(body) &&
    isTime(body.generatedAt) &&
    isText(body.summary, L.text) &&
    isTextOrNull(body.why, L.text) &&
    isTextOrNull(body.vector, L.title) &&
    isTextOrNull(body.commit, L.name) &&
    isList(body.evidence, L.evidence, isEvidence) &&
    // A secret's lines are never sent: an answer that carries any is not read at all.
    (body.kind !== "secret" || body.evidence.every((seen) => seen.lines === null)) &&
    isList(body.fix, L.steps, isFixStep) &&
    isList(body.reports, L.sources, isReport) &&
    isList(body.history, L.history, isEvent) &&
    (body.decision === null || isDecision(body.decision)) &&
    isList(body.links, L.links, isReadMore) &&
    isCan(body.can)
  );
}

/** Whether a body is what making a ticket answers. */
export function isFindingTicketResult(body: unknown): body is FindingTicketResult {
  return isRecord(body) && isFindingDetail(body.finding) && typeof body.started === "boolean" && isTextOrNull(body.notStarted, L.step);
}

const isSentRepo = (value: unknown): value is SentRepo =>
  isRecord(value) &&
  isRepoName(value.repo) &&
  isOneOf(SEND_OUTCOMES, value.outcome) &&
  (value.ticket === null || (isRecord(value.ticket) && isText(value.ticket.key, L.name) && isLink(value.ticket.url))) &&
  isCount(value.findings) &&
  isCount(value.fellows) &&
  value.fellows <= value.findings &&
  isTextOrNull(value.why, L.step) &&
  isCount(value.hasTicket) &&
  isCount(value.notOpen) &&
  isCount(value.notFit);

/** Whether a body is what a Send to Autopilot answers. */
export function isSendFindingsResult(body: unknown): body is SendFindingsResult {
  return isRecord(body) && isList(body.repos, L.sendRepos, isSentRepo);
}

const isScanStart = (value: unknown): value is { since: string; trigger: ScanTrigger; by: string | null } =>
  isRecord(value) && isTime(value.since) && isOneOf(SCAN_TRIGGERS, value.trigger) && isLogin(value.by);

const isRepoScan = (value: unknown): value is RepoScan =>
  isRecord(value) &&
  isTime(value.at) &&
  isTextOrNull(value.commit, L.name) &&
  typeof value.ok === "boolean" &&
  isTextOrNull(value.detail, L.step) &&
  isList(value.looked, FINDING_KINDS.length, (kind): kind is FindingKind => isOneOf(FINDING_KINDS, kind)) &&
  isOneOf(SCAN_TRIGGERS, value.trigger) &&
  isLogin(value.by);

/** Whether a value is a repository as the Repositories tab shows it. */
export function isSecurityRepo(value: unknown): value is SecurityRepo {
  return (
    isRecord(value) &&
    isRepoName(value.fullName) &&
    isLink(value.url) &&
    isTextOrNull(value.language, L.name) &&
    isText(value.branch, L.title) &&
    (value.lastScan === null || isRepoScan(value.lastScan)) &&
    (value.scanning === null || isScanStart(value.scanning)) &&
    (value.nextScanAt === null || isTime(value.nextScanAt)) &&
    (value.open === null ||
      (isRecord(value.open) && isCounts(FINDING_KINDS, value.open.kinds) && isCounts(SEVERITIES, value.open.severities))) &&
    (value.images === undefined || isList(value.images, 30, isRepoImage))
  );
}

/** Whether a body is what GET /api/security/repositories answers. */
export function isSecurityReposData(body: unknown): body is SecurityReposData {
  return (
    isRecord(body) &&
    isTime(body.generatedAt) &&
    isList(body.repos, L.repos, isSecurityRepo) &&
    typeof body.more === "boolean" &&
    typeof body.canScan === "boolean" &&
    isTextOrNull(body.whyNot, L.step)
  );
}

/** Whether a body is what starting a scan answers. */
export function isScanStarted(body: unknown): body is ScanStarted {
  return isRecord(body) && isSecurityRepo(body.repo);
}

const isSchedule = (value: unknown): value is ScanSchedule =>
  isRecord(value) &&
  isOneOf(SCAN_EVERY, value.every) &&
  isCount(value.hour) &&
  value.hour <= 23 &&
  isCount(value.weekday) &&
  value.weekday <= 6;

const isWhen = (value: unknown): value is ScanWhen =>
  isRecord(value) && isSchedule(value.schedule) && typeof value.onPull === "boolean";

const isRepoWhen = (value: unknown): value is RepoScanWhen => isWhen(value) && isRecord(value) && isRepoName(value.repo);

const isSettingsSource = (value: unknown): value is SecuritySource =>
  isSource(value) &&
  isRecord(value) &&
  isText(value.what, L.step) &&
  isList(value.kinds, FINDING_KINDS.length, (kind): kind is FindingKind => isOneOf(FINDING_KINDS, kind)) &&
  typeof value.on === "boolean" &&
  isTextOrNull(value.note, L.step);

/** Whether a body is what GET and PUT /api/security/settings answer. */
export function isSecuritySettingsData(body: unknown): body is SecuritySettingsData {
  return (
    isRecord(body) &&
    isTime(body.generatedAt) &&
    isWhen(body.when) &&
    isList(body.each, L.each, isRepoWhen) &&
    isRecord(body.autoTicket) &&
    typeof body.autoTicket.on === "boolean" &&
    isList(body.sources, 40, isSettingsSource) &&
    isList(body.repos, L.repos, isRepoName) &&
    isLogin(body.changedBy) &&
    (body.changedAt === null || isTime(body.changedAt)) &&
    typeof body.canSave === "boolean" &&
    isTextOrNull(body.whyNot, L.step)
  );
}

/** What a person asks when they make a ticket, checked. `why` is said to them. */
export function checkFindingTicket(value: unknown): Checked<FindingTicketRequest> {
  if (!isRecord(value) || typeof value.start !== "boolean") return fail("Say whether to start: true or false.");
  return { ok: true, value: { start: value.start } };
}

/** The findings a person sends to Autopilot, checked: each id once, in the order asked. `why` is said to them. */
export function checkSendFindings(value: unknown): Checked<SendFindingsRequest> {
  if (!isRecord(value) || !Array.isArray(value.ids)) return fail(SEND_SAID.none);
  if (!value.ids.every((id): id is string => typeof id === "string" && FINDING_ID.test(id))) return fail("Name each finding by its id.");
  const ids = [...new Set(value.ids)];
  if (ids.length === 0) return fail(SEND_SAID.none);
  if (ids.length > L.sendIds) return fail(SEND_SAID.tooMany);
  return { ok: true, value: { ids } };
}

/**
 * A change of a finding's state, checked. `today` is the day it is asked on, YYYY-MM-DD in UTC.
 * `why` is said to the person.
 */
export function checkFindingState(value: unknown, today: string): Checked<FindingStateRequest> {
  if (!isRecord(value)) return fail("Say what the finding should be: accepted, dismissed or new.");
  if (value.state === "new") return { ok: true, value: { state: "new" } };
  if (value.state !== "accepted" && value.state !== "dismissed") {
    return fail("Say what the finding should be: accepted, dismissed or new.");
  }
  const reason = typeof value.reason === "string" ? value.reason.trim() : "";
  if (reason === "" || reason.length > L.reason) {
    return fail(
      value.state === "accepted"
        ? `Say why the risk is accepted, in at most ${L.reason} characters.`
        : `Say why it is not a problem, in at most ${L.reason} characters.`,
    );
  }
  if (value.state === "dismissed") return { ok: true, value: { state: "dismissed", reason } };
  if (!isDay(value.until)) return fail("Say the day the risk is accepted until.");
  if (value.until < today) return fail("The day the risk is accepted until is in the past.");
  if (value.until > lastAcceptDay(today)) return fail(`A risk can be accepted for ${L.acceptDays} days at most.`);
  return { ok: true, value: { state: "accepted", until: value.until, reason } };
}

/** The repository a scan is asked for, checked. */
export function checkScan(value: unknown): Checked<ScanRequest> {
  if (!isRecord(value) || !isRepoName(value.repo)) return fail("Say which repository to scan, as owner/name.");
  return { ok: true, value: { repo: value.repo } };
}

const whenOf = (when: ScanWhen): ScanWhen => ({
  schedule: { every: when.schedule.every, hour: when.schedule.hour, weekday: when.schedule.weekday },
  onPull: when.onPull,
});

/**
 * The settings a person saves, checked, with nothing in them but what is kept. `why` is said to
 * the person. Whether a repository or a source named here exists is the server's to say.
 */
export function checkSecuritySettings(value: unknown): Checked<SaveSecuritySettingsRequest> {
  if (!isRecord(value)) return fail("The settings could not be read.");
  if (!isWhen(value.when)) return fail("Say when scans run: off, every day or every week, at an hour from 0 to 23.");
  if (!isList(value.each, L.each, isRepoWhen)) {
    return fail(`Say each repository's own schedule the same way, for at most ${L.each} repositories.`);
  }
  const repos = value.each.map((one) => one.repo.toLowerCase());
  if (new Set(repos).size !== repos.length) return fail("A repository is listed twice.");
  if (!isRecord(value.autoTicket) || typeof value.autoTicket.on !== "boolean") {
    return fail("Say whether tickets are made by themselves: on or off.");
  }
  const isSwitch = (one: unknown): one is { key: string; on: boolean } =>
    isRecord(one) && typeof one.key === "string" && SOURCE_KEY.test(one.key) && typeof one.on === "boolean";
  if (!isList(value.sources, 40, isSwitch)) return fail("Say which sources are on.");
  const keys = value.sources.map((one) => one.key);
  if (new Set(keys).size !== keys.length) return fail("A source is listed twice.");
  return {
    ok: true,
    value: {
      when: whenOf(value.when),
      each: value.each.map((one) => ({ repo: one.repo, ...whenOf(one) })),
      autoTicket: { on: value.autoTicket.on },
      sources: value.sources.map((one) => ({ key: one.key, on: one.on })),
    },
  };
}

// --- the ticket page's Security check (owned by the check on each pull request) --------------

/** The most findings the ticket page's card lists. */
export const PULL_CARD_ROWS = 5;

/** One finding as the ticket page's card lists it. */
export interface PullSecurityRow {
  severity: Severity;
  /** What it is. A leaked secret is "A leaked secret": never its value, its rule or its match. */
  title: string;
  /** The file, with the line for anything but a secret. Null: no one file. */
  place: string | null;
}

/**
 * A pull request's security check, as the ticket page shows it beside the explanation of the fix
 * (PullExplanation.security). Left out when there is none to show.
 */
export interface PullSecurityCheck {
  /** False: the check could not run, and `note` says why. */
  ran: boolean;
  /** The commit it looked at. */
  commit: string;
  /** False: that is not the pull request's head commit, and the check is from before the latest commit. */
  atHead: boolean;
  /** ISO 8601 */
  at: string;
  /** How many findings the change brings in. */
  count: number;
  /** The most pressing of them, at most PULL_CARD_ROWS. */
  findings: PullSecurityRow[];
  /** Whether there are more than `findings` lists. */
  more: boolean;
  /** Why it could not run. Null when it ran. */
  note: string | null;
}

/** Whether a value is a pull request's security check as the ticket page shows it. */
export function isPullSecurityCheck(value: unknown): value is PullSecurityCheck {
  return (
    isRecord(value) &&
    typeof value.ran === "boolean" &&
    typeof value.commit === "string" &&
    /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(value.commit) &&
    typeof value.atHead === "boolean" &&
    typeof value.at === "string" &&
    typeof value.count === "number" &&
    Number.isInteger(value.count) &&
    value.count >= 0 &&
    Array.isArray(value.findings) &&
    value.findings.length <= PULL_CARD_ROWS &&
    value.findings.every(
      (row) =>
        isRecord(row) &&
        isOneOf(SEVERITIES, row.severity) &&
        isText(row.title, 300) &&
        (row.place === null || isText(row.place, 1_000)),
    ) &&
    typeof value.more === "boolean" &&
    (value.note === null || isText(value.note, 300))
  );
}
