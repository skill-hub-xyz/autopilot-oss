import { isOpenState } from "../screens/security";
import { fingerprintOf, fixKeyOf, identifiedKept, identifiedReport, identityOf, type Identity } from "./fingerprint";
import {
  FIXED_KEPT_DAYS,
  KEPT_LIMITS,
  MAX_FINDINGS,
  bestCvss,
  findingId,
  severityOfScore,
  severityRank,
  type Cvss,
  type KeptFinding,
  type KeptFix,
  type KeptPlace,
  type KeptSource,
  type Sighting,
  type Vulnerability,
} from "./model";
import { isCveId, orderIds } from "./names";
import type { ReportedFinding, ReportedSource } from "./report";
import { sourceShown } from "./sources";
import { withEvent } from "./state";

/**
 * One look at a repository, merged into the findings kept for it. This is where "one finding
 * per vulnerability per place, whatever number of sources report it" is made true, and where a
 * finding becomes fixed.
 *
 * Every look goes through here: a scan of the code, the advisories task's match of the kept
 * packages against new data, GitHub's own alerts. Each says which sources it speaks for:
 *
 * - What a look reports is seen: a finding kept for the same thing gets the report's facts and
 *   its source, and one that was fixed is open again. Anything not kept yet is a new finding.
 * - What a look does not report is closed only at the sources it speaks for, and a finding is
 *   fixed once no source reports it any more. A scan speaks for the scanners that ended well.
 *   The advisories task speaks for nobody: it has only the packages, not the code, so it adds
 *   and never closes. GitHub's alerts speak for themselves alone.
 *
 * Only a look makes a finding fixed. What a person said (accepted, dismissed) is never changed
 * by one, except that an accepted finding which is gone is fixed.
 *
 * Not browser-safe: fingerprints are hashed with node:crypto.
 */
export interface MergePass {
  repoId: number;
  /** owner/name, as it is now. */
  repo: string;
  /** When the look was taken. ISO 8601. */
  at: string;
  /** The commit looked at. Null for a source that looks at no commit. */
  commit: string | null;
  /** The run id of the task that looked. Null for a source that is no task. */
  scan: string | null;
  /** The keys of the sources this look speaks for: see above. */
  speaksFor: readonly string[];
  findings: readonly ReportedFinding[];
  /**
   * An open finding this look does not see, and that is still there though no longer counted as
   * a finding (a base image's CVE the rule no longer lists): it leaves what is kept without
   * being called fixed, and the trend does not count it.
   */
  forget?: (finding: KeptFinding) => boolean;
}

export interface MergeResult {
  /** What is kept now: what was kept, in its order, then what is new. */
  findings: KeptFinding[];
  /** Seen for the first time. */
  fresh: KeptFinding[];
  /** Open, not seen, and no longer counted (MergePass.forget): taken out, neither fixed nor kept. */
  forgotten?: KeptFinding[];
  /** Were fixed, and are seen again. */
  back: KeptFinding[];
  /** No source reports them any more. */
  fixed: KeptFinding[];
  /** How many findings that still matter were over the limit and are not kept. */
  leftOut: number;
}

/** One thing as a look sees it: every report of it, as one. */
interface Seen {
  identity: Identity;
  ids: Set<string>;
  report: ReportedFinding;
  /** Every place it was reported at, each once, in the order reported. */
  places: KeptPlace[];
  sources: ReportedSource[];
}

const union = <T>(first: readonly T[], second: readonly T[], max: number): T[] =>
  [...new Set([...first, ...second])].slice(0, max);

const idsOf = (found: Pick<Vulnerability, "id" | "cve" | "aliases">): string[] => [
  found.id,
  ...(found.cve ? [found.cve] : []),
  ...found.aliases,
];

/**
 * Two descriptions of one vulnerability as one. Where both say something, the first is taken:
 * for two reports of one look, the first source; for a look and what was kept, the look.
 */
function sameVulnerability(first: Vulnerability, second: Vulnerability, versions: string[]): Vulnerability {
  const ids = orderIds([...idsOf(first), ...idsOf(second)]);
  return {
    id: ids[0] ?? first.id,
    cve: ids.find(isCveId) ?? null,
    aliases: ids.slice(1, 1 + KEPT_LIMITS.aliases),
    cvss: bestCvss([first.cvss, second.cvss].filter((score): score is Cvss => score !== null)),
    // On the list by either beats not on it; not on it beats not known.
    exploited: first.exploited || second.exploited || (first.exploited ?? second.exploited),
    epss: first.epss ?? second.epss,
    package: first.package,
    versions,
    fixedIn: first.fixedIn ?? second.fixedIn,
    cwes: union(first.cwes, second.cwes, KEPT_LIMITS.cwes).sort(),
    published: first.published ?? second.published,
    modified: first.modified ?? second.modified,
    references: union(first.references, second.references, KEPT_LIMITS.references),
  };
}

/** Claude's steps, written after reading the code, come before a source's; of two alike, the first. */
function fixOf(first: KeptFix | null, second: KeptFix | null): KeptFix | null {
  return second?.by === "claude" && first?.by !== "claude" ? second : (first ?? second);
}

/** Two reports of one thing in one look, as one. Their places are kept apart: see Seen. */
function sameReport(first: ReportedFinding, second: ReportedFinding): ReportedFinding {
  const vulnerability =
    first.vulnerability && second.vulnerability
      ? sameVulnerability(
          first.vulnerability,
          second.vulnerability,
          union(first.vulnerability.versions, second.vulnerability.versions, KEPT_LIMITS.versions).sort(),
        )
      : first.vulnerability;
  const worse = severityRank(second.severity) < severityRank(first.severity) ? second.severity : first.severity;
  return {
    ...first,
    severity: vulnerability?.cvss ? severityOfScore(vulnerability.cvss.score) : worse,
    title: first.title || second.title,
    detail: first.detail || second.detail,
    why: first.why ?? second.why,
    vulnerability,
    fix: fixOf(first.fix, second.fix),
  };
}

const samePlace = (a: KeptPlace, b: KeptPlace): boolean => a.path === b.path && a.line === b.line && a.commit === b.commit;

/** A place with what another report of it adds: the note and the lines it has none of. */
const filled = (place: KeptPlace, other: KeptPlace | undefined): KeptPlace =>
  other ? { ...place, note: place.note ?? other.note, lines: place.lines ?? other.lines } : place;

function addPlaces(into: KeptPlace[], places: readonly KeptPlace[]): void {
  for (const place of places) {
    const at = into.findIndex((one) => samePlace(one, place));
    if (at === -1) into.push(place);
    else into[at] = filled(into[at]!, place);
  }
}

function fold(into: Seen, report: ReportedFinding, places: readonly KeptPlace[], sources: readonly ReportedSource[], ids: Iterable<string>): void {
  into.report = sameReport(into.report, report);
  addPlaces(into.places, places);
  for (const source of sources) {
    if (!into.sources.some((one) => one.key === source.key)) into.sources.push(source);
  }
  for (const id of ids) into.ids.add(id);
}

/** A look's reports, each thing once: reports of one thing by several sources, or at several places, are one. */
function seenIn(reports: readonly ReportedFinding[]): Seen[] {
  const seen: Seen[] = [];
  const byScope = new Map<string, Seen[]>();
  for (const report of reports) {
    const identity = identityOf(identifiedReport(report));
    const scope = byScope.get(identity.scope) ?? [];
    byScope.set(identity.scope, scope);
    // A vulnerability is the same as another of its package and file when they share an id.
    const same = report.vulnerability ? scope.filter((one) => identity.ids.some((id) => one.ids.has(id))) : scope.slice(0, 1);
    const first = same[0];
    if (first === undefined) {
      const one: Seen = { identity, ids: new Set(identity.ids), report, places: [report.place, ...(report.alsoAt ?? [])], sources: [report.source] };
      seen.push(one);
      scope.push(one);
      continue;
    }
    fold(first, report, [report.place, ...(report.alsoAt ?? [])], [report.source], identity.ids);
    // A report that shares an id with two that were apart so far makes them one.
    for (const other of same.slice(1)) {
      fold(first, other.report, other.places, other.sources, other.ids);
      seen.splice(seen.indexOf(other), 1);
      scope.splice(scope.indexOf(other), 1);
    }
  }
  return seen;
}

/** Which kept finding each seen thing is, by the kept finding's place in the list. Those that are none are new. */
function matchKept(kept: readonly KeptFinding[], seen: readonly Seen[]): { matched: Map<number, Seen>; unmatched: Seen[] } {
  const byScope = new Map<string, number[]>();
  const keptIds: Set<string>[] = [];
  kept.forEach((finding, index) => {
    const identity = identityOf(identifiedKept(finding));
    keptIds.push(new Set(identity.ids));
    byScope.set(identity.scope, [...(byScope.get(identity.scope) ?? []), index]);
  });
  const matched = new Map<number, Seen>();
  const unmatched: Seen[] = [];
  for (const one of seen) {
    const candidates = byScope.get(one.identity.scope) ?? [];
    const index = one.report.vulnerability
      ? candidates.find((at) => [...one.ids].some((id) => keptIds[at]!.has(id)))
      : candidates[0];
    if (index === undefined) {
      unmatched.push(one);
      continue;
    }
    const taker = matched.get(index);
    // Two things seen apart that the kept finding knows as one: they are one.
    if (taker) fold(taker, one.report, one.places, one.sources, one.ids);
    else matched.set(index, one);
  }
  return { matched, unmatched };
}

const sightingOf = (pass: MergePass): Sighting => ({ at: pass.at, commit: pass.commit, scan: pass.scan });

const short = (commit: string): string => commit.slice(0, 7);

/** "OSV", "OSV and GitHub alerts", "OSV, Trivy and GitHub alerts". */
function named(sources: readonly ReportedSource[]): string {
  const names = sources.map((source) => sourceShown(source.key).name);
  return names.length <= 1 ? (names[0] ?? "a scan") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`;
}

function sourcesAfter(kept: readonly KeptSource[], seen: readonly ReportedSource[], pass: MergePass): KeptSource[] {
  const sources = kept.map((source) => {
    const again = seen.find((one) => one.key === source.key);
    if (again) return { ...source, ref: again.ref ?? source.ref, url: again.url ?? source.url, lastAt: pass.at, open: true };
    // Not reported now by a source this look speaks for: closed there.
    return pass.speaksFor.includes(source.key) ? { ...source, open: false } : source;
  });
  for (const one of seen) {
    if (sources.length >= KEPT_LIMITS.sources) break;
    if (!sources.some((source) => source.key === one.key)) {
      sources.push({ key: one.key, ref: one.ref, url: one.url, firstAt: pass.at, lastAt: pass.at, open: true });
    }
  }
  return sources;
}

/**
 * The places to keep, of those a look saw: the first ones, with what was kept of each. A look
 * that names only the file (GitHub's alert) does not take the line a scan found there.
 */
function placesOf(seen: Seen, kept: readonly KeptPlace[] = []): { places: KeptPlace[]; morePlaces: number } {
  const places: KeptPlace[] = [];
  for (const place of seen.places) {
    const same = kept.find((one) => samePlace(one, place));
    const inFile = kept.find((one) => one.path === place.path);
    const one = place.line === null && inFile && inFile.line !== null ? inFile : filled(place, same ?? inFile);
    if (!places.some((other) => samePlace(other, one))) places.push(one);
  }
  return { places: places.slice(0, KEPT_LIMITS.places), morePlaces: Math.max(0, places.length - KEPT_LIMITS.places) };
}

/** A kept finding that the look saw again: the look's facts, its sources, and open again if it was fixed. */
function seenAgain(kept: KeptFinding, seen: Seen, pass: MergePass): { finding: KeptFinding; back: boolean } {
  const report = seen.report;
  const vulnerability =
    kept.vulnerability && report.vulnerability
      ? {
          ...sameVulnerability(
            report.vulnerability,
            kept.vulnerability,
            report.vulnerability.versions.length > 0 ? report.vulnerability.versions : kept.vulnerability.versions,
          ),
          // The spelling it was first kept with: the name never flips between two sources' spellings.
          package: kept.vulnerability.package,
          // The look's word on the list when it has one: what was kept is older.
          exploited: report.vulnerability.exploited ?? kept.vulnerability.exploited,
        }
      : (kept.vulnerability ?? report.vulnerability);
  const finding: KeptFinding = {
    ...kept,
    repo: pass.repo,
    severity: vulnerability?.cvss ? severityOfScore(vulnerability.cvss.score) : report.severity,
    title: report.title || kept.title,
    detail: report.detail || kept.detail,
    // What Claude wrote stays until Claude writes it again.
    why: report.why ?? kept.why,
    ...placesOf(seen, kept.places),
    vulnerability,
    rule: report.rule ?? kept.rule,
    fix: fixOf(report.fix, kept.fix),
    // What the look says of the base: a newer build may have come, or the pin moved.
    ...(report.base !== undefined || kept.base !== undefined ? { base: report.base ?? kept.base ?? null } : {}),
    sources: sourcesAfter(kept.sources, seen.sources, pass),
    last: sightingOf(pass),
  };
  if (kept.state !== "fixed") return { finding, back: false };
  // It was fixed and is seen again: open, as if new. Its old ticket and pull request are in its history only.
  return {
    finding: withEvent(
      { ...finding, state: "new", stateAt: pass.at, openedAt: pass.at, ticket: null, pull: null, accepted: null, fixed: null },
      {
        at: pass.at,
        kind: "reopened",
        text: pass.commit ? `Seen again by the scan of ${short(pass.commit)}` : `Seen again by ${named(seen.sources)}`,
        by: null,
        url: null,
      },
    ),
    back: true,
  };
}

/** A kept finding that the look did not see: closed at the sources the look speaks for, and fixed once none is left. */
function notSeen(kept: KeptFinding, pass: MergePass): { finding: KeptFinding; fixed: boolean } {
  const sources = sourcesAfter(kept.sources, [], pass);
  const closed = sources.some((source, index) => !source.open && kept.sources[index]!.open);
  if (!closed) return { finding: kept, fixed: false };
  const finding: KeptFinding = { ...kept, sources };
  if (sources.some((source) => source.open) || kept.state === "fixed" || kept.state === "dismissed") {
    return { finding, fixed: false };
  }
  return {
    finding: withEvent(
      { ...finding, state: "fixed", stateAt: pass.at, accepted: null, fixed: sightingOf(pass) },
      {
        at: pass.at,
        kind: "fixed",
        text: pass.commit ? `The scan of ${short(pass.commit)} no longer sees it` : "No source reports it any more",
        by: null,
        url: null,
      },
    ),
    fixed: true,
  };
}

function newFinding(seen: Seen, pass: MergePass): KeptFinding {
  const report = seen.report;
  const fingerprint = fingerprintOf(seen.identity, report.vulnerability?.id ?? null);
  const sighting = sightingOf(pass);
  return {
    id: findingId(pass.repoId, fingerprint),
    repoId: pass.repoId,
    repo: pass.repo,
    kind: report.kind,
    severity: report.severity,
    title: report.title,
    detail: report.detail,
    why: report.why,
    ...placesOf(seen),
    image: report.image,
    ...(report.base !== undefined ? { base: report.base } : {}),
    vulnerability: report.vulnerability,
    rule: report.rule,
    anchor: report.anchor,
    fix: report.fix,
    sources: sourcesAfter([], seen.sources, pass),
    fixKey: fixKeyOf(identifiedReport(report), fingerprint),
    state: "new",
    stateAt: pass.at,
    openedAt: pass.at,
    ticket: null,
    pull: null,
    accepted: null,
    dismissed: null,
    first: sighting,
    last: sighting,
    fixed: null,
    history: [{ at: pass.at, kind: "found", text: `Found by ${named(seen.sources)}`, by: null, url: null }],
  };
}

const DAY_MS = 86_400_000;

/** Whether a finding has been over for so long that it is dropped. */
function isOld(finding: KeptFinding, now: number): boolean {
  const cutoff = now - FIXED_KEPT_DAYS * DAY_MS;
  if (finding.state === "fixed") return Date.parse(finding.fixed?.at ?? finding.last.at) < cutoff;
  if (finding.state === "dismissed") return !finding.sources.some((source) => source.open) && Date.parse(finding.last.at) < cutoff;
  return false;
}

/** What is kept first when there are too many: what is open, the most severe first; then what a person set aside; then what is fixed. */
function keepOrder(a: KeptFinding, b: KeptFinding): number {
  const group = (finding: KeptFinding) =>
    isOpenState(finding.state) ? 0 : finding.state === "accepted" ? 1 : finding.state === "dismissed" ? 2 : 3;
  return (
    group(a) - group(b) ||
    severityRank(a.severity) - severityRank(b.severity) ||
    (a.last.at < b.last.at ? 1 : a.last.at > b.last.at ? -1 : 0)
  );
}

export function mergeFindings(
  kept: readonly KeptFinding[],
  pass: MergePass,
  options: { maxFindings?: number } = {},
): MergeResult {
  const now = Date.parse(pass.at);
  const { matched, unmatched } = matchKept(kept, seenIn(pass.findings));

  const findings: KeptFinding[] = [];
  const back: KeptFinding[] = [];
  const fixed: KeptFinding[] = [];
  const forgotten: KeptFinding[] = [];
  kept.forEach((finding, index) => {
    const seen = matched.get(index);
    if (seen) {
      const again = seenAgain(finding, seen, pass);
      findings.push(again.finding);
      if (again.back) back.push(again.finding);
      return;
    }
    if (isOpenState(finding.state) && pass.forget?.(finding)) {
      forgotten.push(finding);
      return;
    }
    const gone = notSeen(finding, pass);
    if (gone.fixed) fixed.push(gone.finding);
    if (!isOld(gone.finding, now)) findings.push(gone.finding);
  });

  const ids = new Set(findings.map((finding) => finding.id));
  const fresh: KeptFinding[] = [];
  for (const seen of unmatched) {
    const finding = newFinding(seen, pass);
    // The same fingerprint is the same finding: it cannot be kept twice.
    if (ids.has(finding.id)) continue;
    ids.add(finding.id);
    findings.push(finding);
    fresh.push(finding);
  }

  const max = options.maxFindings ?? MAX_FINDINGS;
  if (findings.length <= max) return { findings, fresh, back, fixed, forgotten, leftOut: 0 };
  const stay = new Set([...findings].sort(keepOrder).slice(0, max).map((finding) => finding.id));
  const cut = findings.filter((finding) => !stay.has(finding.id));
  return {
    findings: findings.filter((finding) => stay.has(finding.id)),
    fresh: fresh.filter((finding) => stay.has(finding.id)),
    back: back.filter((finding) => stay.has(finding.id)),
    fixed: fixed.filter((finding) => stay.has(finding.id)),
    forgotten,
    leftOut: cut.filter((finding) => finding.state !== "fixed").length,
  };
}

/**
 * A repository's findings, cut to what one document may weigh. The lines of code go first:
 * from what is settled, then from everything. Then the least pressing findings go, and `cut`
 * counts those of them that still mattered.
 */
export function fitFindings(findings: readonly KeptFinding[], maxBytes: number): { findings: KeptFinding[]; cut: number } {
  const weigh = (finding: KeptFinding): number => Buffer.byteLength(JSON.stringify(finding), "utf8") + 1;
  const total = (list: readonly KeptFinding[]): number => list.reduce((sum, finding) => sum + weigh(finding), 2);
  if (total(findings) <= maxBytes) return { findings: [...findings], cut: 0 };

  const bare = (finding: KeptFinding): KeptFinding => ({
    ...finding,
    places: finding.places.map((place) => ({ ...place, lines: null })),
  });
  let fitted = findings.map((finding) => (isOpenState(finding.state) ? finding : bare(finding)));
  if (total(fitted) <= maxBytes) return { findings: fitted, cut: 0 };
  fitted = fitted.map(bare);
  let weight = total(fitted);
  if (weight <= maxBytes) return { findings: fitted, cut: 0 };

  const gone = new Set<string>();
  let cut = 0;
  for (const finding of [...fitted].sort(keepOrder).reverse()) {
    if (weight <= maxBytes) break;
    weight -= weigh(finding);
    gone.add(finding.id);
    if (finding.state !== "fixed") cut += 1;
  }
  return { findings: fitted.filter((finding) => !gone.has(finding.id)), cut };
}

/**
 * Of what a look at another commit reports, what the kept findings do not have open: what a
 * pull request would bring in. Each thing once, with every source's report as one. Nothing is
 * merged and nothing is closed.
 */
export function notKeptOpen(kept: readonly KeptFinding[], reports: readonly ReportedFinding[]): ReportedFinding[] {
  const { matched, unmatched } = matchKept(kept, seenIn(reports));
  const again = [...matched.entries()].filter(([index]) => kept[index]!.state === "fixed").map(([, seen]) => seen);
  return [...unmatched, ...again].map((seen) => seen.report);
}
