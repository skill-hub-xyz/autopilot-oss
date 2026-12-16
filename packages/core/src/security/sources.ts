import type { FindingKind, FindingSource } from "../screens/security";
import { BASE_IMAGES, IMAGES_RULE_SENTENCE, TRIVY_DB } from "./images";

/**
 * The sources of findings: whatever reports one, or says more about one. The server names its
 * sources; no screen knows one by name. Settings lists them, and a person may turn one off.
 *
 * Three sorts:
 *
 * - `data`: a vulnerability database the advisories task gathers (data.ts). `osv` is the one
 *   packages are matched against, so it is also the source a matched vulnerability carries;
 *   the others say more about a CVE (its score, whether it is exploited, how likely that is)
 *   and report nothing by themselves. One of these that is off is not gathered any more: a
 *   finding keeps what it was last given of it, and is given nothing new.
 * - `scanner`: a program in the worker that reads the code in a scan. Each runs as the
 *   scanners' own user and is pinned in the worker's image.
 * - `github`: GitHub's own alerts, read from GitHub where the repository has them on.
 *
 * A scanner entry must be true to the worker's image: whoever adds a scanner to the image adds
 * it here, and nothing is listed that the image does not run. Each one's version and checksum
 * are pinned in apps/worker/Dockerfile, and a test of the worker's checks that they are.
 *
 * Browser-safe.
 */
export interface SourceEntry extends FindingSource {
  sort: "data" | "scanner" | "github";
  /** One line for Settings: what it reads, and what it finds. */
  what: string;
  /** The kinds of finding it gives. Empty for one that only says more about a finding. */
  kinds: FindingKind[];
  /** Whether it is on until a person turns it off. */
  on: boolean;
}

/** GitHub's own alerts. A worker's report can never speak in this name. */
export const GITHUB_ALERTS = "github-alerts";

/** The source of a vulnerability matched against the gathered data, in a scan or by the advisories task. */
export const OSV = "osv";

export const SECURITY_SOURCES: readonly SourceEntry[] = [
  {
    key: OSV,
    name: "OSV",
    sort: "data",
    what: "The open-source vulnerability database, with GitHub's advisories in it. Every package a repository uses is matched against it.",
    kinds: ["dependency", "workflow"],
    on: true,
  },
  {
    key: "nvd",
    name: "NVD",
    sort: "data",
    what: "NIST's vulnerability database. It gives each CVE its CVSS score and vector.",
    kinds: [],
    on: true,
  },
  {
    key: "cisa-kev",
    name: "CISA KEV",
    sort: "data",
    what: "CISA's list of vulnerabilities known to be exploited. It marks the findings that are on it.",
    kinds: [],
    on: true,
  },
  {
    key: "epss",
    name: "EPSS",
    sort: "data",
    what: "FIRST's score for how likely each CVE is to be exploited in the next 30 days.",
    kinds: [],
    on: true,
  },
  {
    key: TRIVY_DB,
    name: "Trivy DB",
    sort: "data",
    what: "Aqua Security's open vulnerability data for the packages of Linux distributions (Debian, Ubuntu, Alpine, Red Hat and others), with each distribution's own fixed versions. Base images are matched against it.",
    kinds: [],
    on: true,
  },
  {
    key: GITHUB_ALERTS,
    name: "GitHub alerts",
    sort: "github",
    what: "The Dependabot alerts GitHub raises itself, in each repository that has them on. Off until turned on here: Autopilot's own scans are the source, and Autopilot fixes what they find.",
    kinds: ["dependency"],
    // Off by default (decided 2026-12-11): nothing asks for Dependabot or the App's leave to read
    // its alerts until a person turns this on.
    on: false,
  },
  {
    key: "gitleaks",
    name: "Gitleaks",
    sort: "scanner",
    what: "Looks for keys, tokens and passwords in the files at the commit scanned.",
    kinds: ["secret"],
    on: true,
  },
  {
    key: "trivy",
    name: "Trivy",
    sort: "scanner",
    what: "Reads each Dockerfile for how its image is set up: a base that is not pinned, running as root, secrets baked in.",
    kinds: ["image"],
    on: true,
  },
  {
    key: "opengrep",
    name: "Opengrep",
    sort: "scanner",
    what: "Reads the code for known unsafe patterns: injection, unsafe paths, weak crypto. Its rules are a fixed set from November 2025 that gets no new rules.",
    kinds: ["code"],
    on: true,
  },
  {
    key: BASE_IMAGES,
    name: "Base images",
    sort: "scanner",
    what: `Reads inside each base image your Dockerfiles start from (FROM) and finds the known CVEs in its packages. ${IMAGES_RULE_SENTENCE}`,
    kinds: ["image"],
    on: true,
  },
  {
    key: "zizmor",
    name: "zizmor",
    sort: "scanner",
    what: "Reads GitHub Actions workflows for unsafe triggers, wide permissions and actions that are not pinned.",
    kinds: ["workflow"],
    on: true,
  },
];

export const sourceEntry = (key: string): SourceEntry | undefined => SECURITY_SOURCES.find((source) => source.key === key);

/** A source as a screen shows it. One the list does not know goes by its key. */
export const sourceShown = (key: string): FindingSource => ({ key, name: sourceEntry(key)?.name ?? key });

/**
 * Whether a source is on: what a person switched in Settings, else what its entry says. A
 * source the list does not know is on, so a finding of its is never hidden by a missing entry.
 */
export function sourceIsOn(switched: Readonly<Record<string, boolean>>, key: string): boolean {
  return switched[key] ?? sourceEntry(key)?.on ?? true;
}
