import { GITHUB_ALERTS, readReportedFinding, type ReportedFinding } from "@autopilot/core/security";
import { HttpError, type FetchLike } from "./http";

/**
 * GitHub's own alerts for one repository, as one more source of findings: its Dependabot
 * alerts, each read as a package's vulnerability in the name of `github-alerts`
 * (packages/core/src/security/sources.ts).
 *
 * It is read with a repository token of the access "alerts" (github.ts), which the GitHub App
 * has only once it is given leave to read Dependabot alerts.
 *
 * Nothing of the repository is sent: only the open alerts are asked for, page after page, and
 * each is read field by field through the same check a scan's findings go through.
 */
export interface AlertsRead {
  /**
   * Whether every open alert was read. Only then does the look speak for GitHub's alerts: an
   * alert that is no longer listed is closed. False when alerts are off for the repository,
   * when the App may not read them, or when there were more than are read.
   */
  ok: boolean;
  /** Why not, in words a person can act on: "Dependabot alerts are off in this repository". Empty when all is well. */
  note: string;
  /** One for each open alert. */
  findings: ReportedFinding[];
}

const API = "https://api.github.com";
const PAGE = 100;
/** The most pages read: past that many open alerts, the rest are left, and the read is not whole. */
export const MAX_ALERT_PAGES = 10;

export const ALERTS_OFF = "Dependabot alerts are off in this repository";
export const ALERTS_NOT_ALLOWED = "The GitHub App may not read Dependabot alerts: give it leave to read them in its permissions";
export const ALERTS_NOT_THERE = "GitHub has no Dependabot alerts to give for this repository";

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** The CVSS version a vector names: "CVSS:3.1/AV:N…" is 3.1. Null for one that names none known. */
function cvssVersion(vector: unknown): string | null {
  if (typeof vector !== "string") return null;
  const match = /^CVSS:(3\.0|3\.1|4\.0)\//.exec(vector);
  return match ? match[1]! : null;
}

function scoresOf(advisory: Json): Json[] {
  const scores: Json[] = [];
  const add = (value: unknown) => {
    if (!isRecord(value) || typeof value.score !== "number" || value.score <= 0) return;
    const version = cvssVersion(value.vector_string);
    if (version === null) return;
    scores.push({ score: value.score, vector: value.vector_string, version, by: "ghsa" });
  };
  const severities = isRecord(advisory.cvss_severities) ? advisory.cvss_severities : {};
  add(severities.cvss_v3);
  add(severities.cvss_v4);
  add(advisory.cvss);
  return scores;
}

const SEVERITY: Readonly<Record<string, string>> = {
  critical: "critical",
  high: "high",
  medium: "medium",
  moderate: "medium",
  low: "low",
};

/** One alert as a reported finding, or a sentence for why it cannot be one. */
export function alertFinding(alert: unknown): ReportedFinding | string {
  if (!isRecord(alert)) return "it is not an alert";
  const advisory = isRecord(alert.security_advisory) ? alert.security_advisory : null;
  const vulnerable = isRecord(alert.security_vulnerability) ? alert.security_vulnerability : {};
  const dependency = isRecord(alert.dependency) ? alert.dependency : null;
  if (!advisory || !dependency) return "it names no advisory or no dependency";
  const pack = isRecord(dependency.package) ? dependency.package : isRecord(vulnerable.package) ? vulnerable.package : null;
  const identifiers = Array.isArray(advisory.identifiers) ? advisory.identifiers : [];
  const aliases = identifiers.flatMap((one) => (isRecord(one) && typeof one.value === "string" ? [one.value] : []));
  const patched = isRecord(vulnerable.first_patched_version) ? vulnerable.first_patched_version.identifier : null;
  const epss = Array.isArray(advisory.epss) && isRecord(advisory.epss[0]) ? advisory.epss[0] : null;
  const severity = typeof advisory.severity === "string" ? (SEVERITY[advisory.severity.toLowerCase()] ?? "medium") : "medium";
  return readReportedFinding({
    kind: "dependency",
    severity,
    title: advisory.summary,
    detail: advisory.description,
    place: { path: dependency.manifest_path, line: null, commit: null },
    vulnerability: {
      id: advisory.ghsa_id,
      cve: advisory.cve_id,
      aliases,
      cvss: scoresOf(advisory),
      // GitHub does not say whether it is on CISA's list.
      exploited: null,
      epss: epss ? { score: epss.percentage, percentile: epss.percentile } : null,
      package: pack ? { ecosystem: pack.ecosystem, name: pack.name } : null,
      versions: [],
      fixedIn: typeof patched === "string" ? patched : null,
      cwes: Array.isArray(advisory.cwes) ? advisory.cwes.map((cwe) => (isRecord(cwe) ? cwe.cwe_id : null)) : [],
      published: advisory.published_at,
      modified: advisory.updated_at,
      references: Array.isArray(advisory.references) ? advisory.references.map((ref) => (isRecord(ref) ? ref.url : null)) : [],
    },
    anchor: "",
    fix: null,
    source: {
      key: GITHUB_ALERTS,
      ref: typeof alert.number === "number" ? `Alert ${alert.number}` : null,
      url: alert.html_url,
    },
  });
}

/** The next page's address, from GitHub's Link header. Null on the last page. */
function nextPage(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    const match = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (match && match[1]!.startsWith(`${API}/`)) return match[1]!;
  }
  return null;
}

/** What a refusal says, in words a person can act on. Null for one that is GitHub's trouble, not the repository's. */
function refusalNote(status: number, text: string): string | null {
  if (status === 403 && /disabled/i.test(text)) return ALERTS_OFF;
  if (status === 403 || status === 401) return ALERTS_NOT_ALLOWED;
  if (status === 404) return ALERTS_NOT_THERE;
  if (status === 422 || status === 410) return ALERTS_OFF;
  return null;
}

/**
 * The repository's open Dependabot alerts. When GitHub refuses because alerts are off, or the
 * App may not read them, the read is empty and says why: that is no error. GitHub that fails
 * (5xx, rate limits) throws, as HttpError.
 */
export async function readDependabotAlerts(input: {
  token: string;
  owner: string;
  name: string;
  fetchImpl?: FetchLike;
}): Promise<AlertsRead> {
  const doFetch = input.fetchImpl ?? (fetch as FetchLike);
  const findings: ReportedFinding[] = [];
  let skipped = 0;
  let url: string | null =
    `${API}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.name)}/dependabot/alerts?state=open&per_page=${PAGE}`;
  for (let page = 1; url !== null; page++) {
    if (page > MAX_ALERT_PAGES) {
      return { ok: false, note: `There are more than ${MAX_ALERT_PAGES * PAGE} open alerts: only the first ${MAX_ALERT_PAGES * PAGE} were read`, findings };
    }
    const response = await doFetch(url, {
      method: "GET",
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": "autopilot-control",
        "x-github-api-version": "2022-11-28",
        authorization: `Bearer ${input.token}`,
      },
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    if (!response.ok) {
      const note = refusalNote(response.status, text);
      if (note !== null && page === 1) return { ok: false, note, findings: [] };
      throw new HttpError("GitHub", response.status, text.replace(/\s+/g, " ").slice(0, 300));
    }
    let listed: unknown;
    try {
      listed = JSON.parse(text);
    } catch {
      throw new HttpError("GitHub", response.status, "response was not JSON");
    }
    if (!Array.isArray(listed)) throw new HttpError("GitHub", response.status, "response was not a list of alerts");
    for (const alert of listed) {
      const finding = alertFinding(alert);
      if (typeof finding === "string") skipped += 1;
      else findings.push(finding);
    }
    url = nextPage(response.headers.get("link"));
  }
  if (skipped > 0) {
    return { ok: false, note: `${skipped} of GitHub's open alerts could not be read`, findings };
  }
  return { ok: true, note: "", findings };
}
