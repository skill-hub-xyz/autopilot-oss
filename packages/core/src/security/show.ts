import type { ImageRead, KeptBase } from "./images";
import {
  CVE_ID,
  FINDING_ID,
  FINDING_KINDS,
  REPO_FULL_NAME,
  SECURITY_LIMITS,
  SEVERITIES,
  SOURCE_KEY,
  compareFindings,
  isOpenState,
  totalsOf,
  type FindingCan,
  type FindingDecision,
  type FindingDetail,
  type FindingEpss,
  type FindingEvent,
  type FindingEvidence,
  type FindingKind,
  type FindingPlace,
  type FindingReport,
  type FindingBase,
  type FindingRow,
  type RepoImage,
  type FindingsData,
  type FindingSource,
  type FixStep,
  type RepoScan,
  type ScanWhen,
  type SecurityRepo,
  type SecuritySettingsData,
  type SecuritySource,
  type Severity,
  type TrendPoint,
} from "../screens/security";
import type { PullRef, Status } from "../web";
import { isGoing, type KeptScan, type RepoSummary } from "./kept";
import { standardFix, type KeptFinding, type KeptPlace, type SeenRepository } from "./model";
import { nextScan, type KeptSettings } from "./settings";
import { SECURITY_SOURCES, sourceIsOn, sourceShown } from "./sources";
import { canSend, stateNow, stateSince } from "./state";

/**
 * A kept finding, repository or setting as the web app's contract shows it
 * (screens/security.ts). The contract's checks refuse a whole answer for one field that is
 * off, so nothing is passed through here as it is kept: every text is cut to the contract's
 * limit, every link is https or left out, every list is cut to its length. Whatever is kept,
 * what comes out of here reads.
 *
 * Browser-safe.
 */

const L = SECURITY_LIMITS;

const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** A text that says something, cut. Null when it says nothing. */
const said = (text: unknown, max: number): string | null =>
  typeof text === "string" && text.trim() !== "" ? cut(text.trim(), max) : null;

const link = (url: unknown): string | null => (typeof url === "string" && /^https:\/\/\S{1,2000}$/.test(url) ? url : null);

const time = (at: unknown, otherwise: string): string =>
  typeof at === "string" && !Number.isNaN(Date.parse(at)) ? at : otherwise;

const EPOCH = new Date(0).toISOString();

const login = (who: unknown): string | null => said(who, 100);

const short = (commit: string | null | undefined): string | null => (commit ? commit.slice(0, 7) : null);

/** The repository's page on GitHub. Null when its name is not one. */
const repoUrl = (repo: string): string | null => (REPO_FULL_NAME.test(repo) ? `https://github.com/${repo}` : null);

/** A file on GitHub at a commit, at its line. Null when the commit is not known. */
function fileUrl(repo: string, commit: string | null, path: string, line: number | null): string | null {
  const base = repoUrl(repo);
  if (base === null || !commit || !/^[0-9a-f]{40,64}$/.test(commit)) return null;
  const file = path
    .split("/")
    .map((part) => encodeURIComponent(part).replace(/'/g, "%27"))
    .join("/");
  return link(`${base}/blob/${commit}/${file}${line === null ? "" : `#L${line}`}`);
}

function placeOf(finding: KeptFinding, place: KeptPlace): FindingPlace | null {
  const path = said(place.path, L.line);
  if (path === null) return null;
  const line = typeof place.line === "number" && Number.isInteger(place.line) && place.line >= 1 ? place.line : null;
  return { path, line, url: fileUrl(finding.repo, place.commit ?? finding.last.commit, place.path, line) };
}

/** A source as shown, when its key is one. */
const shownSource = (key: string): FindingSource | null => {
  if (!SOURCE_KEY.test(key)) return null;
  const shown = sourceShown(key);
  return { key, name: said(shown.name, L.name) ?? key };
};

/** Its other names: every id but the CVE, then its weaknesses; for a rule, the rule and its weaknesses. */
function namesOf(finding: KeptFinding): string[] {
  const found = finding.vulnerability;
  const names = found
    ? [found.id, ...found.aliases, ...found.cwes].filter((name) => name !== found.cve)
    : finding.rule
      ? [finding.rule.id, ...finding.rule.cwes]
      : [];
  const shown: string[] = [];
  for (const name of names) {
    const one = said(name, L.name);
    if (one !== null && !shown.includes(one)) shown.push(one);
    if (shown.length >= L.names) break;
  }
  return shown;
}

/**
 * A ticket's status that the contract's check reads. It knows these eight and no other, so one
 * it does not know is shown as no status: sent as it is, it would make the whole answer
 * unreadable. This list follows the contract's.
 */
const isStatus = (value: unknown): value is Status =>
  typeof value === "string" &&
  ["queued", "agent_working", "needs_you", "failed", "blocked", "merged", "done", "cancelled"].includes(value);

function pullOf(finding: KeptFinding): PullRef | null {
  const pull = finding.pull;
  const url = pull ? link(pull.url) : null;
  if (!pull || url === null || !REPO_FULL_NAME.test(pull.repo) || !Number.isInteger(pull.number) || pull.number < 0) return null;
  return { repo: pull.repo, number: pull.number, url, state: pull.state };
}

const isShare = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1;

/**
 * FIRST's score for the finding's CVE. Null when none is kept, when the finding has no CVE id
 * to have one by, or when what is kept is not two shares: the contract reads the score left
 * out, and no answer with half of one.
 */
function epssOf(finding: KeptFinding): FindingEpss | null {
  const found = finding.vulnerability;
  const kept: unknown = found?.epss;
  if (!found?.cve || !CVE_ID.test(found.cve) || typeof kept !== "object" || kept === null) return null;
  const { score, percentile } = kept as { score?: unknown; percentile?: unknown };
  return isShare(score) && isShare(percentile) ? { probability: score, percentile } : null;
}

/**
 * One finding as the list shows it. `status` is where its ticket stands on Autopilot, when the
 * caller knows; a finding's own record does not hold it.
 */
/** The change that fixes a finding, as the list names it: its fixKey, cut to what an id holds. */
const sendFixOf = (finding: KeptFinding): string | null => {
  const fix = finding.fixKey.slice(0, 64);
  return FINDING_ID.test(fix) ? fix : null;
};

/**
 * One finding's row. `status` is where its ticket stands on Autopilot; `sendable` says whether
 * Autopilot works on its repository, so the list may send it (canSend says the rest). The
 * ticket is sent when it was started here, or when its status is known: Autopilot has it.
 */
export function toRow(finding: KeptFinding, now: number, status: Status | null = null, sendable = false): FindingRow {
  const found = finding.vulnerability;
  const state = stateNow(finding, now);
  const first = finding.places[0];
  const ticketUrl = finding.ticket ? link(finding.ticket.url) : null;
  const ticketKey = finding.ticket ? said(finding.ticket.key, L.name) : null;
  const ecosystem = found ? said(found.package.ecosystem, L.name) : null;
  const packageName = found ? said(found.package.name, L.title) : null;
  const score = found?.cvss?.score;
  const epss = epssOf(finding);
  const sources: FindingSource[] = [];
  for (const source of finding.sources) {
    const shown = shownSource(source.key);
    if (shown && !sources.some((one) => one.key === shown.key) && sources.length < L.sources) sources.push(shown);
  }
  return {
    id: finding.id,
    kind: FINDING_KINDS.includes(finding.kind) ? finding.kind : "code",
    severity: SEVERITIES.includes(finding.severity) ? finding.severity : "info",
    state,
    title: said(finding.title, L.title) ?? said(finding.rule?.name, L.title) ?? "A finding without a title",
    cve: found?.cve && CVE_ID.test(found.cve) ? found.cve : null,
    names: namesOf(finding),
    score: typeof score === "number" && score >= 0 && score <= 10 ? score : null,
    // Only a CVE can be on CISA's list, and only when the list was read.
    exploited: found?.cve && found.exploited !== null ? found.exploited !== false : null,
    ...(epss ? { epss } : {}),
    package:
      found && ecosystem !== null && packageName !== null
        ? { ecosystem, name: packageName, found: said(found.versions[0], L.name), fixed: said(found.fixedIn, L.name) }
        : null,
    repo: finding.repo,
    place: first ? placeOf(finding, first) : null,
    sources,
    firstSeenAt: time(finding.first.at, EPOCH),
    lastSeenAt: time(finding.last.at, EPOCH),
    stateAt: time(stateSince(finding, now), time(finding.first.at, EPOCH)),
    ticket:
      ticketKey !== null && ticketUrl !== null
        ? {
            key: ticketKey,
            url: ticketUrl,
            status: isStatus(status) ? status : null,
            // Sent when it was given the label here, or when Autopilot is known to have it.
            sent: finding.ticket?.started === true || isStatus(status),
          }
        : null,
    pull: pullOf(finding),
    acceptedUntil: state === "accepted" && finding.accepted ? finding.accepted.until : null,
    ...(finding.kind === "image" && finding.base ? { base: baseOf(finding.base) } : {}),
    ...(sendable && canSend(finding, now) && sendFixOf(finding) !== null ? { send: { fix: sendFixOf(finding)! } } : {}),
  };
}

/** A base as the screens show it: digests in short. */
const shortDigest = (digest: string): string => digest.replace(/^sha256:/, "").slice(0, 12);
function baseOf(base: KeptBase): FindingBase {
  return {
    image: cut(base.image, L.line),
    platform: cut(base.platform, L.name),
    digest: shortDigest(base.digest),
    pinned: base.pinned,
    latest: base.latest ? shortDigest(base.latest) : null,
    fix: base.fix,
  };
}

/** The images of a repository's last scan, as the Repositories tab lists them. */
function imagesOf(images: readonly ImageRead[]): RepoImage[] {
  return images.slice(0, 30).map((one) => ({
    image: cut(one.image, L.line),
    platform: cut(one.platform, L.name),
    places: one.places.slice(0, 10).map((place) => cut(`${place.path}:${place.line}`, L.line)),
    read: one.read,
    note: said(one.note, L.step),
    found: one.found,
    counted: one.counted,
    ships: one.ships,
    severe: one.severities.critical + one.severities.high,
    severeFixed: Math.min(one.severeFixed, one.severities.critical + one.severities.high),
  }));
}

/** What a finding is, in words: the advisory's or the rule's, and for a secret, only what kind it is. */
function summaryOf(finding: KeptFinding): string {
  const detail = said(finding.detail, L.text);
  if (detail !== null) return detail;
  if (finding.kind === "secret") {
    const what = said(finding.rule?.name, L.title) ?? "A secret";
    return cut(`${what} is in the repository. Its value is not kept and not shown here.`, L.text);
  }
  return said(finding.title, L.text) ?? "No description was given.";
}

function evidenceOf(finding: KeptFinding): FindingEvidence[] {
  const secret = finding.kind === "secret";
  const evidence: FindingEvidence[] = [];
  for (const place of finding.places.slice(0, L.evidence)) {
    const shown = placeOf(finding, place);
    if (shown === null) continue;
    const lines =
      secret || !Array.isArray(place.lines)
        ? null
        : place.lines
            .slice(0, L.lines)
            .filter((line) => Number.isInteger(line.n) && line.n >= 0 && typeof line.text === "string")
            .map((line) => ({ n: line.n, text: line.text.slice(0, L.line), hit: line.hit === true }));
    evidence.push({ place: shown, note: secret ? null : said(place.note, L.step), lines: lines && lines.length > 0 ? lines : null });
  }
  const last = evidence[evidence.length - 1];
  if (last && finding.morePlaces > 0) {
    const more = `${finding.morePlaces} more ${finding.morePlaces === 1 ? "place is" : "places are"} not listed.`;
    last.note = cut(last.note ? `${last.note} ${more}` : more, L.step);
  }
  return evidence;
}

function fixOf(finding: KeptFinding): FixStep[] {
  const fix = finding.fix ?? standardFix(finding);
  const steps: FixStep[] = [];
  for (const step of fix?.steps ?? []) {
    const text = said(step.text, L.step);
    if (text !== null && steps.length < L.steps) steps.push({ text, command: said(step.command, L.step) });
  }
  return steps;
}

function reportsOf(finding: KeptFinding): FindingReport[] {
  const reports: FindingReport[] = [];
  for (const source of finding.sources) {
    const shown = shownSource(source.key);
    if (!shown || reports.length >= L.sources) continue;
    reports.push({ source: shown, ref: said(source.ref, L.name), url: link(source.url), at: time(source.firstAt, EPOCH) });
  }
  return reports;
}

function historyOf(finding: KeptFinding): FindingEvent[] {
  const history: FindingEvent[] = [];
  for (const event of finding.history.slice(-L.history)) {
    const text = said(event.text, L.step);
    if (text === null || Number.isNaN(Date.parse(event.at))) continue;
    history.push({ at: event.at, kind: event.kind, text, by: login(event.by), url: link(event.url) });
  }
  return history;
}

function decisionOf(finding: KeptFinding, now: number): FindingDecision | null {
  const state = stateNow(finding, now);
  const decided = state === "accepted" ? finding.accepted : state === "dismissed" ? finding.dismissed : null;
  const reason = decided ? said(decided.reason, L.reason) : null;
  if (!decided || reason === null) return null;
  return {
    until: state === "accepted" && finding.accepted ? finding.accepted.until : null,
    reason,
    by: login(decided.by),
    at: time(decided.at, finding.stateAt),
  };
}

/** Where to read more: the rule's page, then what the advisory points to, each named by its site. */
function linksOf(finding: KeptFinding): { label: string; url: string }[] {
  const links: { label: string; url: string }[] = [];
  for (const raw of [finding.rule?.url, ...(finding.vulnerability?.references ?? [])]) {
    const url = link(raw);
    if (url === null || links.some((one) => one.url === url) || links.length >= L.links) continue;
    let host = "";
    try {
      host = new URL(url).hostname.replace(/^www\./, "");
    } catch {
      continue;
    }
    links.push({ label: said(host, L.name) ?? "Read more", url });
  }
  return links;
}

/** What the person at the screen may do at all: decided by the caller, from who they are. */
export interface MayAct {
  /** Whether they may act on findings: make a ticket, accept, dismiss, take back. */
  act: boolean;
  /** Whether a ticket can also be sent to Autopilot. */
  start: boolean;
  /** Why they may not act, in words. Null when they may. */
  whyNot: string | null;
  /** Whether they may accept a risk, dismiss a finding or take either back: an admin's call. Left out: they may. */
  settle?: boolean;
}

/** Said on a finding's page to someone who may act on it but not settle it. */
export const SETTLE_ADMINS_ONLY = "Only an admin can accept a risk or dismiss a finding.";

/** What can be done with a finding now, by someone who may act: from the state it is in. */
export function canOf(finding: KeptFinding, now: number, may: MayAct): FindingCan {
  const state = stateNow(finding, now);
  const open = isOpenState(state);
  // The same rule as the list's tick box: no ticket, or one that is done with it.
  const ticket = may.act && canSend(finding, now);
  const settle = may.act && may.settle !== false;
  const settled = state === "accepted" || state === "dismissed";
  return {
    ticket,
    start: ticket && may.start,
    accept: settle && open,
    dismiss: settle && open,
    reopen: settle && settled,
    whyNot: may.act ? null : (said(may.whyNot, L.step) ?? "You cannot act on findings."),
    // Only where there would have been something to settle.
    ...(may.act && !settle && (open || settled) ? { settleWhyNot: SETTLE_ADMINS_ONLY } : {}),
  };
}

/** One finding's page. */
export function toDetail(finding: KeptFinding, now: number, may: MayAct, status: Status | null = null): FindingDetail {
  return {
    ...toRow(finding, now, status),
    generatedAt: new Date(now).toISOString(),
    summary: summaryOf(finding),
    why: finding.kind === "secret" ? null : said(finding.why, L.text),
    vector: said(finding.vulnerability?.cvss?.vector, L.title),
    commit: short(finding.last.commit),
    evidence: evidenceOf(finding),
    fix: fixOf(finding),
    reports: reportsOf(finding),
    history: historyOf(finding),
    decision: decisionOf(finding, now),
    links: linksOf(finding),
    can: canOf(finding, now, may),
  };
}

/**
 * The list: every repository's findings in one, most urgent first, cut to what a screen takes.
 * The totals are counted before the cut. `statusOf` says where a finding's ticket stands on
 * Autopilot, when the caller knows.
 */
export function toFindingsData(
  findings: readonly KeptFinding[],
  options: {
    now: number;
    lastScanAt: string | null;
    trend: readonly TrendPoint[];
    statusOf?: (finding: KeptFinding) => Status | null;
    /** Whether Autopilot's coding runs work on a repository, by its full name: its open findings may be sent from the list. */
    sendable?: (repo: string) => boolean;
  },
): FindingsData {
  const rows = findings
    .map((finding) => toRow(finding, options.now, options.statusOf?.(finding) ?? null, options.sendable?.(finding.repo) ?? false))
    .sort(compareFindings);
  return {
    generatedAt: new Date(options.now).toISOString(),
    findings: rows.slice(0, L.findings),
    more: rows.length > L.findings,
    totals: totalsOf(rows),
    lastScanAt: options.lastScanAt !== null && !Number.isNaN(Date.parse(options.lastScanAt)) ? options.lastScanAt : null,
    trend: options.trend.slice(-L.trendDays),
  };
}

const kindsOf = (looked: readonly FindingKind[]): FindingKind[] => FINDING_KINDS.filter((kind) => looked.includes(kind));

/** A scan that is over, as the Repositories tab shows it. Null for one that is not. */
function scanOf(scan: KeptScan | null): RepoScan | null {
  if (!scan || scan.endedAt === null || Number.isNaN(Date.parse(scan.endedAt))) return null;
  return {
    at: scan.endedAt,
    commit: short(scan.commit),
    ok: scan.ok === true,
    detail: said(scan.detail, L.step),
    looked: kindsOf(scan.looked ?? []),
    trigger: scan.trigger,
    by: login(scan.by),
  };
}

const countsOf = <K extends string>(keys: readonly K[], counts: Partial<Record<K, number>> | undefined): Record<K, number> =>
  Object.fromEntries(
    keys.map((key) => {
      const count = counts?.[key];
      return [key, typeof count === "number" && Number.isInteger(count) && count >= 0 ? count : 0];
    }),
  ) as Record<K, number>;

/**
 * One repository as the Repositories tab shows it. Null when what GitHub says of it cannot be
 * shown (a name that is none). `summary` is what is kept for it, when anything is.
 */
export function toRepo(
  repository: SeenRepository,
  summary: RepoSummary | undefined,
  when: ScanWhen,
  now: number,
): SecurityRepo | null {
  const url = repoUrl(repository.fullName);
  const branch = said(repository.defaultBranch, L.title);
  if (url === null || branch === null) return null;
  const going = summary && isGoing(summary.going, now) ? summary.going : null;
  const next = nextScan(when.schedule, now);
  return {
    fullName: repository.fullName,
    url,
    language: said(repository.language, L.name),
    branch,
    lastScan: scanOf(summary?.lastScan ?? null),
    scanning: going ? { since: time(going.startedAt, new Date(now).toISOString()), trigger: going.trigger, by: login(going.by) } : null,
    nextScanAt: next === null ? null : new Date(next).toISOString(),
    open: summary?.counts
      ? { kinds: countsOf<FindingKind>(FINDING_KINDS, summary.counts.kinds), severities: countsOf<Severity>(SEVERITIES, summary.counts.open) }
      : null,
    ...(summary?.images && summary.images.length > 0 ? { images: imagesOf(summary.images) } : {}),
  };
}

/**
 * The settings as Settings shows them. A repository that goes by its own is named as the GitHub
 * App sees it now, and one the App no longer sees is left out. `notes` says what stands in a
 * source's way though it is on, by the source's key.
 */
export function toSettingsData(
  settings: KeptSettings,
  repositories: readonly SeenRepository[],
  options: { now: number; canSave: boolean; whyNot: string | null; notes?: Readonly<Record<string, string>> },
): SecuritySettingsData {
  const byId = new Map(repositories.map((repository) => [repository.id, repository]));
  const sources: SecuritySource[] = SECURITY_SOURCES.map((source) => ({
    key: source.key,
    name: source.name,
    what: cut(source.what, L.step),
    kinds: kindsOf(source.kinds),
    on: sourceIsOn(settings.sources, source.key),
    note: said(options.notes?.[source.key], L.step),
  }));
  return {
    generatedAt: new Date(options.now).toISOString(),
    when: { schedule: { ...settings.when.schedule }, onPull: settings.when.onPull },
    each: settings.each
      .flatMap((own) => {
        const repository = byId.get(own.repoId);
        return repository && REPO_FULL_NAME.test(repository.fullName)
          ? [{ repo: repository.fullName, schedule: { ...own.schedule }, onPull: own.onPull }]
          : [];
      })
      .slice(0, L.each),
    autoTicket: { on: settings.autoTicket.on },
    sources,
    repos: repositories
      .map((repository) => repository.fullName)
      .filter((name) => REPO_FULL_NAME.test(name))
      .slice(0, L.repos),
    changedBy: login(settings.changedBy),
    changedAt: settings.changedAt !== null && !Number.isNaN(Date.parse(settings.changedAt)) ? settings.changedAt : null,
    canSave: options.canSave,
    whyNot: options.canSave ? null : (said(options.whyNot, L.step) ?? "You cannot change these settings."),
  };
}
