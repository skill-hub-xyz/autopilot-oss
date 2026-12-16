import type { KeptBase } from "./images";
import {
  SECURITY_LIMITS,
  type EvidenceLine,
  type FindingEvent,
  type FindingKind,
  type FindingState,
  type FixStep,
  type Severity,
} from "../screens/security";

/**
 * A security finding as Autopilot keeps it, for any repository the GitHub App can see: one thing
 * that is wrong, where it is, who reported it, how to fix it, and what has been done about it.
 *
 * The words for a finding's kind, severity and state, the limits on its texts and the sentences
 * a refusal is said in are the web app's contract (screens/security.ts), and are used here as
 * they are there: nothing is kept that a screen would refuse to read (see show.ts).
 *
 * One finding per problem per place. A vulnerability in a package that one file names is one
 * finding, whatever number of sources report it and whatever each of them calls it: the sources
 * are listed on the finding (see merge.ts). A finding keeps its id from scan to scan, so what a
 * person said about it holds.
 *
 * Browser-safe: types, constants and pure functions.
 */

/** 0 for critical, 4 for info. */
const RANK: Readonly<Record<Severity, number>> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
export const severityRank = (severity: Severity): number => RANK[severity];

/** A CVSS base score as a severity, by the bands CVSS itself names. */
export function severityOfScore(score: number): Severity {
  if (score >= 9) return "critical";
  if (score >= 7) return "high";
  if (score >= 4) return "medium";
  if (score > 0) return "low";
  return "info";
}

/**
 * How much of each thing a finding keeps. Where the web app's contract has a limit, this is that
 * limit, so what is kept always fits what a screen reads.
 */
export const KEPT_LIMITS = {
  title: SECURITY_LIMITS.title,
  /** What the problem is, and why it matters here. */
  text: SECURITY_LIMITS.text,
  /** An id, a version, an ecosystem, a ticket's key, a source's reference. */
  name: SECURITY_LIMITS.name,
  /** A package's name. */
  packageName: SECURITY_LIMITS.title,
  /** A rule's id. It is part of what makes a finding the finding it is, so it is kept whole. */
  ruleId: 200,
  path: SECURITY_LIMITS.line,
  aliases: 24,
  cwes: 10,
  versions: 20,
  references: SECURITY_LIMITS.links,
  places: SECURITY_LIMITS.evidence,
  lines: SECURITY_LIMITS.lines,
  line: SECURITY_LIMITS.line,
  note: SECURITY_LIMITS.step,
  steps: SECURITY_LIMITS.steps,
  step: SECURITY_LIMITS.step,
  sources: SECURITY_LIMITS.sources,
  history: SECURITY_LIMITS.history,
  reason: SECURITY_LIMITS.reason,
} as const;

/** How many findings are kept for one repository. Past it the least pressing are left out, and counted. */
export const MAX_FINDINGS = 5_000;

/** A fixed finding is kept this long, so its page still opens from its ticket. Then it is dropped. */
export const FIXED_KEPT_DAYS = 90;

/** One place a finding is at. */
export interface KeptPlace {
  /**
   * The file, from the repository's root, with forward slashes: the manifest or lockfile that
   * names the package, the source file, the Dockerfile, the workflow.
   */
  path: string;
  /** The line it starts on, counted from 1, when the source says. Lines move: never part of what a finding is. */
  line: number | null;
  /** For a secret found in the history: the commit that brought it in. Null: it is at the commit scanned. */
  commit: string | null;
  /** One line on what was seen there: "lodash 4.17.20, brought in by express-validator". Never set for a secret. */
  note: string | null;
  /** The lines around it, cut and with credentials removed. Never set for a secret: no text of its file is kept. */
  lines: EvidenceLine[] | null;
}

/** The check that fired, for a finding that is not a known vulnerability. */
export interface Rule {
  /** Its id at its source. */
  id: string;
  /** What it checks, in a line. For a secret, what kind of secret it finds. */
  name: string;
  /** Where it is explained. https only. */
  url: string | null;
  /** The weaknesses it is an instance of, as CWE ids. */
  cwes: string[];
}

/** A CVSS score, with who gave it. */
export interface Cvss {
  /** The base score, 0 to 10. */
  score: number;
  vector: string;
  /** "2.0", "3.0", "3.1" or "4.0". */
  version: string;
  /** Who scored it: "nvd", "cna" (who assigned the CVE), "ghsa" (GitHub), or the source's key. */
  by: string;
}

/** On CISA's list of vulnerabilities known to be exploited. */
export interface Exploited {
  /** The day it was put on the list, as YYYY-MM-DD. */
  since: string | null;
  /** Whether it is known to be used in ransomware campaigns. */
  ransomware: boolean;
}

/** EPSS: how likely it is to be exploited in the next 30 days. */
export interface Epss {
  /** 0 to 1. */
  score: number;
  /** 0 to 1: the share of all scored vulnerabilities at or below this one. */
  percentile: number;
}

export interface PackageRef {
  /** As OSV names it: npm, PyPI, Go, Maven, crates.io, "GitHub Actions", "Alpine:v3.18" … (see ecosystemName). */
  ecosystem: string;
  name: string;
}

/** A known vulnerability in a package, with its real identifiers. */
export interface Vulnerability {
  /** The id it goes by: the CVE id when it has one, else the first of its other names. */
  id: string;
  cve: string | null;
  /**
   * Its other names, in order: GitHub's advisory id (GHSA-…), OSV's own (GO-…, PYSEC-…,
   * RUSTSEC-…, MAL-… for a malicious package), a distribution's. Never `id` itself.
   */
  aliases: string[];
  /** The score to go by: see bestCvss. Null when nobody has scored it. */
  cvss: Cvss | null;
  /**
   * Whether it is on CISA's list of vulnerabilities known to be exploited. False: the list was
   * read, and it is not on it. Null: the list does not speak of it, as of anything without a CVE
   * id, or the list was not read.
   */
  exploited: Exploited | false | null;
  epss: Epss | null;
  package: PackageRef;
  /**
   * The versions found, as text, sorted. One, unless the file holds the package more than once.
   * Empty when the source does not say: GitHub's alert names the range affected, not the version.
   */
  versions: string[];
  /** The version that fixes it: the lowest that fixes every version found. Null when none is published. */
  fixedIn: string | null;
  cwes: string[];
  /** When the advisory was published and last changed. ISO 8601. */
  published: string | null;
  modified: string | null;
  /** Where it is described. https only. */
  references: string[];
}

/** How to fix it. */
export interface KeptFix {
  /** In order. At least one. */
  steps: FixStep[];
  /** Who wrote them: the source that reported the finding, or Claude after reading the code. */
  by: "source" | "claude";
}

/** One source that reported a finding. */
export interface KeptSource {
  /** The source's key (sources.ts): "osv", "github-alerts", a scanner's. */
  key: string;
  /** What the source calls it: the advisory's id, the rule's, "Alert 12". */
  ref: string | null;
  /** Its page at the source, when it has one. https only. */
  url: string | null;
  /** When this source first and last reported it. ISO 8601. */
  firstAt: string;
  lastAt: string;
  /** Whether it still reports it. A finding no source reports any more is fixed. */
  open: boolean;
}

/** When and where a finding was seen. */
export interface Sighting {
  /** ISO 8601 */
  at: string;
  /** The commit looked at. Null for a source that looks at no commit (GitHub's alerts). */
  commit: string | null;
  /** The scan's run id. Null for a source that is no scan. */
  scan: string | null;
}

export interface KeptTicket {
  /** Linear's id for the ticket. */
  id: string;
  /** For example ENG-700. */
  key: string;
  /** https */
  url: string;
  /** ISO 8601 */
  at: string;
  /** Who asked for it, by GitHub login. Null: the rule in Settings did. */
  by: string | null;
  /** Whether it was also sent to Autopilot: given the label that sets a run going. */
  started: boolean;
}

export interface KeptPull {
  /** owner/name */
  repo: string;
  number: number;
  /** https */
  url: string;
  state: "open" | "merged" | "closed";
  /** ISO 8601 */
  at: string;
}

export interface Acceptance {
  /** The last day the risk is accepted, as YYYY-MM-DD, in UTC. */
  until: string;
  reason: string;
  /** By GitHub login. */
  by: string;
  /** ISO 8601 */
  at: string;
}

export interface Dismissal {
  reason: string;
  by: string;
  /** ISO 8601 */
  at: string;
}

export interface KeptFinding {
  /**
   * `<the repository's number>-<fingerprint>`. The same from scan to scan, and its name in the
   * web app's addresses.
   */
  id: string;
  /** GitHub's own number for the repository: a rename changes nothing. */
  repoId: number;
  /** owner/name, as last seen. */
  repo: string;
  kind: FindingKind;
  severity: Severity;
  /** What is wrong, in a line. */
  title: string;
  /** What the problem is, in the advisory's or the rule's own words. May be empty: then the title says it. */
  detail: string;
  /** Why it matters in this repository, as Claude wrote it after reading the code. Null: nobody has looked. */
  why: string | null;
  /** Where it is: at least one place, at most KEPT_LIMITS.places. The first is the one the list shows. */
  places: KeptPlace[];
  /** How many more places there are than are kept. */
  morePlaces: number;
  /** For a package of an image: the image, as the Dockerfile names it. */
  image: string | null;
  /** For a CVE in a base image: its base, and whether a newer build of it fixes the CVE (images.ts). */
  base?: KeptBase | null;
  /** Set for a known vulnerability in a package. Then `rule` is null. */
  vulnerability: Vulnerability | null;
  /** Set for everything else. */
  rule: Rule | null;
  /**
   * What tells it from another finding of its rule, as its source gave it: a hash of the
   * offending text, a secret's salted hash. Empty for a vulnerability, and for a rule that
   * speaks of a whole file.
   */
  anchor: string;
  fix: KeptFix | null;
  /** Every source that reported it, the first one first. */
  sources: KeptSource[];
  /** Findings with the same key are fixed by the same change, so one ticket covers them. */
  fixKey: string;
  /** As kept. What it is now is stateNow (state.ts): an acceptance runs out by itself. */
  state: FindingState;
  /** When it came to that state. ISO 8601. */
  stateAt: string;
  /** When it became open this time: first seen, or seen again after it was fixed. ISO 8601. */
  openedAt: string;
  ticket: KeptTicket | null;
  pull: KeptPull | null;
  /** Set while it is accepted. */
  accepted: Acceptance | null;
  /** Set once it is dismissed. */
  dismissed: Dismissal | null;
  first: Sighting;
  last: Sighting;
  /** The first look that no longer saw it. Null while it is seen. */
  fixed: Sighting | null;
  /** What happened to it, oldest first, as its page tells it. The oldest go once there are KEPT_LIMITS.history. */
  history: FindingEvent[];
}

/** A kept finding's id: the repository's number, then its fingerprint. It fits the contract's FINDING_ID. */
export const KEPT_FINDING_ID = /^[1-9][0-9]{0,15}-[0-9a-f]{20}$/;

export const findingId = (repoId: number, fingerprint: string): string => `${repoId}-${fingerprint}`;

/** The repository a finding's id names. Null when it is no kept finding's id. */
export function repoIdOfFinding(id: string): number | null {
  if (!KEPT_FINDING_ID.test(id)) return null;
  const repoId = Number(id.slice(0, id.indexOf("-")));
  return Number.isSafeInteger(repoId) ? repoId : null;
}

/** A repository the GitHub App can see, as GitHub describes it. Security covers these, and no fixed list. */
export interface SeenRepository {
  /** GitHub's own number for it. */
  id: number;
  owner: string;
  name: string;
  /** owner/name */
  fullName: string;
  defaultBranch: string;
  private: boolean;
  archived: boolean;
  /** The App's installation that reaches it. */
  installationId: number;
  /** Its main language, as GitHub says. */
  language: string | null;
  /** When it was last pushed to. ISO 8601. */
  pushedAt: string | null;
}

const CVSS_BY = ["nvd", "cna", "ghsa"];
const CVSS_VERSION = ["3.1", "3.0", "4.0", "2.0"];

/**
 * The score to go by among those known: NVD's before the one from who assigned the CVE, before
 * GitHub's, before any other; and of one scorer's, version 3.1 before 3.0, 4.0 and 2.0, since
 * 3.x is what most scores are still given in. Of two alike, the first. Null for an empty list.
 */
export function bestCvss(scores: readonly Cvss[]): Cvss | null {
  const place = (list: readonly string[], value: string) => {
    const at = list.indexOf(value);
    return at === -1 ? list.length : at;
  };
  let best: Cvss | null = null;
  for (const score of scores) {
    if (best === null) {
      best = score;
      continue;
    }
    const by = place(CVSS_BY, score.by) - place(CVSS_BY, best.by);
    const version = place(CVSS_VERSION, score.version) - place(CVSS_VERSION, best.version);
    if (by < 0 || (by === 0 && version < 0)) best = score;
  }
  return best;
}

/**
 * What to do about a finding when its source says nothing: the upgrade for a vulnerability, the
 * rotation for a secret. Null for the rest: a rule's own text is the fix.
 */
export function standardFix(finding: Pick<KeptFinding, "kind" | "vulnerability" | "places" | "image">): KeptFix | null {
  const found = finding.vulnerability;
  if (found) {
    const where = finding.image ? `the image ${finding.image}` : (finding.places[0]?.path ?? "the repository");
    return found.fixedIn
      ? { steps: [{ text: `Upgrade ${found.package.name} to ${found.fixedIn} or later in ${where}.`, command: null }], by: "source" }
      : {
          steps: [
            { text: `No fixed version of ${found.package.name} is published yet.`, command: null },
            { text: "Remove the package, replace it, or accept the risk until a fix is published.", command: null },
          ],
          by: "source",
        };
  }
  if (finding.kind === "secret") {
    return {
      steps: [
        { text: "Rotate this secret where it was issued, so that the old value no longer works.", command: null },
        {
          text: "Then remove it from the code. Removing it alone is not enough: the history keeps it, and anyone who had the repository has it.",
          command: null,
        },
        { text: "Once the old value no longer works, dismiss the finding, with that as the reason.", command: null },
      ],
      by: "source",
    };
  }
  return null;
}
