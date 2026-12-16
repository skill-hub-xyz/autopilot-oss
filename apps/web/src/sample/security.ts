/**
 * Made-up answers for Security. Every repository, person, ticket and line of code here is
 * invented; their addresses are on example.com.
 *
 * The vulnerabilities are not invented: each CVE named here is a real one, with its real
 * package, score, fixing version and place on CISA's list, as OSV and CISA publish them. Only
 * that a made-up repository has it is made up. Do not add a CVE here from memory: look it up.
 * What a scanner calls a rule (a CWE, a query's id) is real too. The pages a real server would
 * link to, the advisory and the databases, stand under example.com like every address here.
 * The EPSS scores are the exception: FIRST moves them every day, so the ones here are only
 * near where FIRST has had them, to show how the page reads one.
 *
 * `?sample=` in the address picks a case: `empty` (nothing has been scanned yet), `error`
 * (nothing can be read), `slow`, or `old` (a server from before Security: every call is not
 * found). The findings live in this page: a ticket, an acceptance, a scan or a save changes
 * them until the page is loaded again. A scan takes a few seconds.
 */
import {
  DEFAULT_SCAN_WHEN,
  FINDING_KINDS,
  SECURITY_SAID,
  SEVERITIES,
  checkFindingState,
  checkFindingTicket,
  checkScan,
  checkSecuritySettings,
  checkSendFindings,
  compareFindings,
  isOpenState,
  totalsOf,
  urgentCount,
} from "@autopilot/core/screens";
import type {
  FindingCan,
  FindingDetail,
  FindingBase,
  FindingEpss,
  FindingEvent,
  FindingEvidence,
  FindingKind,
  FindingPackage,
  FindingReport,
  FindingRow,
  FindingSource,
  FindingState,
  FindingTicket,
  FindingsData,
  FixStep,
  HomeData,
  PullRef,
  RepoImage,
  RepoScan,
  ScanWhen,
  SecurityRepo,
  SecurityReposData,
  SecuritySettingsData,
  SecuritySource,
  SentRepo,
  Severity,
  TrendPoint,
} from "../api/types";
import { needsDecision } from "../screens/security/labels";
import type { SampleAnswer, SampleCall, SampleRoute } from "./registry";
import { sampleRunLimit } from "./settings";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SLOW_MS = 3000;
/** How long a sample scan takes. */
export const SAMPLE_SCAN_MS = 12_000;

/** The moment the sample's times are counted back from: when the page loaded it. */
const BOOT = Date.now();
const ago = (ms: number) => new Date(BOOT - ms).toISOString();
const dayFrom = (ms: number) => new Date(BOOT + ms).toISOString().slice(0, 10);
const wait = (ms: number) => new Promise((resolve) => globalThis.setTimeout(resolve, ms));

const ORG = "example-org";
const full = (name: string) => `${ORG}/${name}`;
const github = (name: string, rest = "") => `https://example.com/github/${name}${rest}`;
const linear = (key: string) => `https://example.com/linear/${key}`;

const ME = "sample-approver";

/**
 * What reports findings in the sample: the sources the server names (`SECURITY_SOURCES` in the
 * shared package's security folder), by the same keys and names.
 */
const OSV: FindingSource = { key: "osv", name: "OSV" };
const GITHUB: FindingSource = { key: "github-alerts", name: "GitHub alerts" };
const TRIVY: FindingSource = { key: "trivy", name: "Trivy" };
const GITLEAKS: FindingSource = { key: "gitleaks", name: "Gitleaks" };
const OPENGREP: FindingSource = { key: "opengrep", name: "Opengrep" };
const ZIZMOR: FindingSource = { key: "zizmor", name: "zizmor" };
const BASE_IMAGES: FindingSource = { key: "base-images", name: "Base images" };

const SOURCES: SecuritySource[] = [
  {
    ...OSV,
    what: "The open-source vulnerability database, with GitHub's advisories in it. Every package a repository uses is matched against it.",
    kinds: ["dependency", "workflow"],
    on: true,
    note: null,
  },
  {
    key: "nvd",
    name: "NVD",
    what: "NIST's vulnerability database. It gives each CVE its CVSS score and vector.",
    kinds: [],
    on: true,
    note: null,
  },
  {
    key: "cisa-kev",
    name: "CISA KEV",
    what: "CISA's list of vulnerabilities known to be exploited. It marks the findings that are on it.",
    kinds: [],
    on: true,
    note: null,
  },
  {
    key: "epss",
    name: "EPSS",
    what: "FIRST's score for how likely each CVE is to be exploited in the next 30 days.",
    kinds: [],
    on: true,
    note: null,
  },
  {
    key: "trivy-db",
    name: "Trivy DB",
    what: "Aqua Security's open vulnerability data for the packages of Linux distributions (Debian, Ubuntu, Alpine, Red Hat and others), with each distribution's own fixed versions. Base images are matched against it.",
    kinds: [],
    on: true,
    note: null,
  },
  {
    ...GITHUB,
    what: "The Dependabot alerts GitHub raises itself, in each repository that has them on. Off until turned on here: Autopilot's own scans are the source, and Autopilot fixes what they find.",
    kinds: ["dependency"],
    on: false,
    note: null,
  },
  { ...GITLEAKS, what: "Looks for keys, tokens and passwords in the files at the commit scanned.", kinds: ["secret"], on: true, note: null },
  {
    ...TRIVY,
    what: "Reads each Dockerfile for how its image is set up: a base that is not pinned, running as root, secrets baked in.",
    kinds: ["image"],
    on: true,
    note: null,
  },
  { ...OPENGREP, what: "Reads the code for known unsafe patterns: injection, unsafe paths, weak crypto. Its rules are a fixed set from November 2025 that gets no new rules.", kinds: ["code"], on: true, note: null },
  {
    ...BASE_IMAGES,
    what: "Reads inside each base image your Dockerfiles start from (FROM) and finds the known CVEs in its packages. A CVE in a base image is listed only when the image ships (not a build stage) and the CVE has a fix; every other CVE is counted on the image in Repositories, never listed.",
    kinds: ["image"],
    on: true,
    note: null,
  },
  {
    ...ZIZMOR,
    what: "Reads GitHub Actions workflows for unsafe triggers, wide permissions and actions that are not pinned.",
    kinds: ["workflow"],
    on: true,
    note: null,
  },
];

/** The sample's repositories: any number, in any language. */
interface RepoSeed {
  name: string;
  language: string | null;
  /** What a scan looks for here. */
  looked: FindingKind[];
  /** How long ago its last scan finished, and how it went. Null: never scanned. */
  last: { ms: number; ok: boolean; detail: string | null; commit: string } | null;
  /** The base images its last scan came to. Left out: none. */
  images?: RepoImage[];
}

/** What a base image's CVEs come to: listed, counted, critical or high, of those with a fix; and whether it ships. */
interface ImageCounts {
  found: number;
  counted: number;
  severe: number;
  severeFixed: number;
  ships?: boolean;
}

/** A base image as the Repositories tab lists it, read unless a note says why not. A build stage (ships false) lists nothing. */
const image = (name: string, places: string[], counts: ImageCounts, note: string | null = null, read = true): RepoImage => ({
  image: name,
  platform: "linux/amd64",
  places,
  read,
  note,
  found: counts.found,
  counted: counts.counted,
  ships: counts.ships ?? true,
  severe: counts.severe,
  severeFixed: counts.severeFixed,
});

const NOT_READ: ImageCounts = { found: 0, counted: 0, severe: 0, severeFixed: 0 };

const REPO_SEEDS: RepoSeed[] = [
  { name: "web", language: "TypeScript", looked: ["dependency", "code", "secret", "workflow"], last: { ms: 2 * HOUR, ok: true, detail: null, commit: "9c1e4b7" } },
  {
    name: "backend",
    language: "Python",
    looked: [...FINDING_KINDS],
    last: { ms: 2 * HOUR, ok: true, detail: null, commit: "41d0a9e" },
    images: [image("python:3.11-slim-bookworm", ["Dockerfile:1"], { found: 1, counted: 23, severe: 6, severeFixed: 1 })],
  },
  { name: "mobile", language: "TypeScript", looked: ["dependency", "code", "secret", "workflow"], last: { ms: 2 * HOUR, ok: true, detail: null, commit: "e07b3f2" } },
  {
    name: "payments-service",
    language: "Java",
    looked: [...FINDING_KINDS],
    last: { ms: 3 * HOUR, ok: true, detail: null, commit: "5b8842c" },
    images: [image("tomcat:latest", ["Dockerfile:1"], { found: 0, counted: 7, severe: 3, severeFixed: 0 })],
  },
  {
    name: "edge-gateway",
    language: "Go",
    looked: [...FINDING_KINDS],
    // Scanned, though one image could not be read: a registry behind a sign-in is nobody's failure.
    last: {
      ms: 26 * HOUR,
      ok: true,
      detail: "1 of 3 base images was not read: registry.example.com asks for a sign-in to read it, and no credential is given to scans.",
      commit: "a3391fd",
    },
    images: [
      // A build stage: the gateway is compiled in it and only the binary is copied out, so its many CVEs are counted, not listed.
      image("golang:1.22-bookworm", ["Dockerfile:1"], { found: 0, counted: 1_100, severe: 412, severeFixed: 9, ships: false }),
      image("debian:bookworm-slim", ["Dockerfile:9", "tools/Dockerfile:1"], { found: 2, counted: 61, severe: 14, severeFixed: 1 }),
      image("registry.example.com/platform/healthcheck:3", ["Dockerfile:14"], NOT_READ, "Not read: registry.example.com asks for a sign-in to read it, and no credential is given to scans.", false),
    ],
  },
  { name: "docs-site", language: "Ruby", looked: ["dependency", "code", "secret", "workflow"], last: { ms: 2 * HOUR, ok: true, detail: null, commit: "77c20ab" } },
  {
    name: "ops-scripts",
    language: "Shell",
    looked: [],
    last: { ms: 25 * HOUR, ok: false, detail: "The repository could not be copied: the clone timed out after 10 minutes.", commit: "" },
  },
  { name: "data-pipeline", language: "Python", looked: [], last: null },
];

/** What a finding is made from: what the list shows, and what its page adds. */
interface Seed {
  id: string;
  kind: FindingKind;
  severity: Severity;
  state: FindingState;
  title: string;
  cve?: string;
  names?: string[];
  score?: number;
  vector?: string;
  exploited?: boolean;
  /** Its EPSS score. Left out: FIRST has none for it. */
  epss?: FindingEpss;
  package?: FindingPackage;
  /** The repository's name, without the owner. */
  repo: string;
  path?: string;
  line?: number;
  sources: FindingSource[];
  /** How long ago it was first seen, and how long ago it came to its state. */
  found: number;
  since?: number;
  /** How long ago its ticket was made, its pull request opened, and that merged. Left out: when it came to its state. */
  ticketAt?: number;
  pullAt?: number;
  mergedAt?: number;
  ticket?: FindingTicket;
  pull?: PullRef;
  /** Why it was accepted or dismissed, and by whom. */
  reason?: string;
  by?: string;
  /** How far ahead the acceptance runs. */
  until?: number;
  summary: string;
  why: string | null;
  evidence?: FindingEvidence[];
  fix: FixStep[];
  /** Each source's own name for it. */
  refs?: Partial<Record<string, { ref: string | null; url: string | null }>>;
  links?: { label: string; url: string }[];
  /** For a CVE in a base image. */
  base?: FindingBase;
}

const advisory = (ghsa: string, cve: string): { label: string; url: string }[] => [
  { label: "GitHub advisory", url: `https://example.com/advisories/${ghsa}` },
  { label: "OSV", url: `https://example.com/osv/${ghsa}` },
  { label: "NVD", url: `https://example.com/nvd/${cve}` },
];

const KEV = { label: "CISA's known exploited list", url: "https://example.com/cisa/known-exploited" };

const blob = (repo: string, commit: string, path: string, line: number | null) =>
  github(repo, `/blob/${commit}/${path}${line === null ? "" : `#L${line}`}`);

/** A place with its lines, as a scan kept them. `hit` is the line the finding is on. */
function seen(repo: string, path: string, hit: number, note: string | null, first: number, lines: string[]): FindingEvidence {
  const commit = REPO_SEEDS.find((one) => one.name === repo)?.last?.commit ?? "main";
  return {
    place: { path, line: hit, url: blob(repo, commit, path, hit) },
    note,
    lines: lines.map((text, index) => ({ n: first + index, text, hit: first + index === hit })),
  };
}

/** A ticket, sent to Autopilot unless said: one only made in Linear waits for a person to start it. */
const ticket = (key: string, status: FindingTicket["status"], sent = true): FindingTicket => ({ key, url: linear(key), status, sent });

const pull = (repo: string, number: number, state: PullRef["state"]): PullRef => ({
  repo: full(repo),
  number,
  url: github(repo, `/pull/${number}`),
  state,
});

const SEEDS: Seed[] = [
  {
    id: "f1a0c94e2b71",
    kind: "dependency",
    severity: "critical",
    state: "fixing",
    title: "Remote code execution in Log4j (Log4Shell)",
    cve: "CVE-2021-44228",
    names: ["GHSA-jfh8-c2jp-5v3q", "CWE-502", "CWE-917"],
    score: 10,
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H",
    exploited: true,
    epss: { probability: 0.944, percentile: 0.9999 },
    package: { ecosystem: "Maven", name: "org.apache.logging.log4j:log4j-core", found: "2.14.1", fixed: "2.15.0" },
    repo: "payments-service",
    path: "pom.xml",
    line: 49,
    sources: [OSV, GITHUB],
    found: 6 * DAY,
    since: 5 * DAY,
    ticketAt: 6 * DAY - 20 * MINUTE,
    ticket: ticket("ENG-951", "needs_you"),
    pull: pull("payments-service", 214, "open"),
    summary:
      "Log4j 2 looks up JNDI names it finds in the text it logs. A person who can get a string of their choosing into a log line can make the server fetch and run code from a machine they control.",
    why: "payments-service logs the User-Agent header of every request in RequestLogFilter, before the request is signed in. The header comes straight from the caller, so anyone who can reach the service over the network can reach the lookup. The service runs with the credentials of the payments database.",
    evidence: [
      seen("payments-service", "pom.xml", 49, "log4j-core 2.14.1, named directly in the build file.", 46, [
        "    <dependency>",
        "      <groupId>org.apache.logging.log4j</groupId>",
        "      <artifactId>log4j-core</artifactId>",
        "      <version>2.14.1</version>",
        "    </dependency>",
      ]),
      seen(
        "payments-service",
        "src/main/java/com/example/payments/web/RequestLogFilter.java",
        37,
        "A header the caller controls goes into a log line.",
        35,
        [
          '    String agent = request.getHeader("User-Agent");',
          "    // Logged for every request, signed in or not.",
          '    log.info("request {} from {}", request.getRequestURI(), agent);',
          "    chain.doFilter(request, response);",
        ],
      ),
    ],
    fix: [
      {
        text: "Raise log4j-core to 2.17.1 or later in pom.xml. 2.15.0 closes this CVE; 2.17.1 also closes the three that followed it.",
        command: "<version>2.17.1</version>",
      },
      { text: "Raise log4j-api to the same version. The two are released together.", command: null },
      {
        text: "Build, then check that no older copy comes in through another package.",
        command: "mvn dependency:tree -Dincludes=org.apache.logging.log4j",
      },
      { text: "Deploy. The next scan confirms it: the finding goes to Fixed when log4j-core is 2.15.0 or later.", command: null },
    ],
    refs: {
      [OSV.key]: { ref: "GHSA-jfh8-c2jp-5v3q", url: "https://example.com/osv/GHSA-jfh8-c2jp-5v3q" },
      [GITHUB.key]: { ref: "Dependabot alert 14", url: github("payments-service", "/security/dependabot/14") },
    },
    links: [
      ...advisory("GHSA-jfh8-c2jp-5v3q", "CVE-2021-44228"),
      KEV,
      { label: "Apache's notice", url: "https://example.com/apache/log4j-security" },
    ],
  },
  {
    id: "b72e6d10c5aa",
    kind: "dependency",
    severity: "critical",
    state: "ticket",
    title: "Remote code execution in Spring Framework (Spring4Shell)",
    cve: "CVE-2022-22965",
    names: ["GHSA-36p3-wjmg-h94x", "CWE-94"],
    score: 9.8,
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H",
    exploited: true,
    epss: { probability: 0.943, percentile: 0.9995 },
    package: { ecosystem: "Maven", name: "org.springframework:spring-beans", found: "5.3.17", fixed: "5.3.18" },
    repo: "payments-service",
    path: "pom.xml",
    line: 31,
    sources: [OSV, GITHUB],
    found: 6 * DAY,
    since: 6 * DAY - 20 * MINUTE,
    ticket: ticket("ENG-952", "agent_working"),
    summary:
      "A Spring MVC or WebFlux application on JDK 9 or later can be made to run code through data binding. The known exploit needs the application deployed as a WAR on Tomcat.",
    why: "payments-service is built as a WAR and runs on Tomcat, on a JDK newer than 8, which is the set-up the known exploit needs. Its checkout form binds request parameters to an object.",
    evidence: [
      seen("payments-service", "pom.xml", 31, "spring-beans 5.3.17, brought in by spring-boot-starter-web 2.6.5.", 28, [
        "    <parent>",
        "      <groupId>org.springframework.boot</groupId>",
        "      <artifactId>spring-boot-starter-parent</artifactId>",
        "      <version>2.6.5</version>",
        "    </parent>",
      ]),
    ],
    fix: [
      { text: "Raise Spring Boot to 2.6.6 or later. It brings Spring Framework 5.3.18.", command: "<version>2.6.6</version>" },
      { text: "Check the version the build ends up with.", command: "mvn dependency:tree -Dincludes=org.springframework:spring-beans" },
    ],
    refs: {
      [OSV.key]: { ref: "GHSA-36p3-wjmg-h94x", url: "https://example.com/osv/GHSA-36p3-wjmg-h94x" },
      [GITHUB.key]: { ref: "Dependabot alert 15", url: github("payments-service", "/security/dependabot/15") },
    },
    links: [...advisory("GHSA-36p3-wjmg-h94x", "CVE-2022-22965"), KEV],
  },
  {
    id: "c3d91f7e0a26",
    kind: "dependency",
    severity: "critical",
    state: "new",
    title: "Middleware can be skipped in Next.js",
    cve: "CVE-2025-29927",
    names: ["GHSA-f82v-jwr5-mffw", "CWE-285", "CWE-863"],
    score: 9.1,
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:N",
    exploited: false,
    epss: { probability: 0.918, percentile: 0.9968 },
    package: { ecosystem: "npm", name: "next", found: "14.2.3", fixed: "14.2.25" },
    repo: "web",
    path: "package-lock.json",
    line: 4127,
    sources: [OSV, GITHUB],
    found: 2 * HOUR,
    summary:
      "Next.js trusts the header x-middleware-subrequest, which is meant for its own use. A request that sends it skips middleware, so a check made there, such as sign-in, does not run.",
    why: "web checks the session in middleware.ts for every page under /account and /admin. Those pages have no check of their own, so a request that sends the header reaches them without signing in.",
    evidence: [
      seen("web", "package-lock.json", 4127, "next 14.2.3, named directly in package.json.", 4126, [
        '    "node_modules/next": {',
        '      "version": "14.2.3",',
      ]),
      seen("web", "src/middleware.ts", 12, "The only sign-in check for these pages.", 10, [
        "export function middleware(request: NextRequest) {",
        '  const session = request.cookies.get("session");',
        '  if (!session) return NextResponse.redirect(new URL("/sign-in", request.url));',
        "}",
      ]),
    ],
    fix: [
      { text: "Raise next to 14.2.25 or later.", command: "npm install next@14.2.25" },
      {
        text: "If it cannot be raised at once, have the proxy in front of the app drop the x-middleware-subrequest header from every request that comes in.",
        command: null,
      },
    ],
    refs: {
      [OSV.key]: { ref: "GHSA-f82v-jwr5-mffw", url: "https://example.com/osv/GHSA-f82v-jwr5-mffw" },
      [GITHUB.key]: { ref: "Dependabot alert 31", url: github("web", "/security/dependabot/31") },
    },
    links: advisory("GHSA-f82v-jwr5-mffw", "CVE-2025-29927"),
  },
  // Two more CVEs of the same next in web: one upgrade fixes all three, so they go in one ticket.
  {
    id: "c3d91f7e0a27",
    kind: "dependency",
    severity: "high",
    state: "new",
    title: "Cache poisoning in Next.js",
    cve: "CVE-2024-46982",
    names: ["GHSA-gp8f-8m3g-qvj9", "CWE-349", "CWE-639"],
    score: 7.5,
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H",
    exploited: false,
    package: { ecosystem: "npm", name: "next", found: "14.2.3", fixed: "14.2.10" },
    repo: "web",
    path: "package-lock.json",
    line: 4127,
    sources: [OSV],
    found: 2 * HOUR,
    summary:
      "A crafted request to a page that is rendered on the server can make Next.js cache that page as if it were static, so every visitor is served the cached copy.",
    why: null,
    evidence: [seen("web", "package-lock.json", 4127, "next 14.2.3, named directly in package.json.", 4126, ['    "node_modules/next": {', '      "version": "14.2.3",'])],
    fix: [{ text: "Raise next to 14.2.10 or later.", command: "npm install next@14.2.10" }],
    refs: { [OSV.key]: { ref: "GHSA-gp8f-8m3g-qvj9", url: "https://example.com/osv/GHSA-gp8f-8m3g-qvj9" } },
    links: advisory("GHSA-gp8f-8m3g-qvj9", "CVE-2024-46982"),
  },
  {
    id: "c3d91f7e0a28",
    kind: "dependency",
    severity: "medium",
    state: "new",
    title: "Image optimization can be made to use too much CPU in Next.js",
    cve: "CVE-2024-47831",
    names: ["GHSA-g77x-44xx-532m", "CWE-674"],
    score: 5.9,
    vector: "CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:N/A:H",
    exploited: false,
    package: { ecosystem: "npm", name: "next", found: "14.2.3", fixed: "14.2.7" },
    repo: "web",
    path: "package-lock.json",
    line: 4127,
    sources: [OSV],
    found: 2 * HOUR,
    summary: "A request to the image optimization address with a crafted image can keep a server busy for a long time.",
    why: null,
    evidence: [seen("web", "package-lock.json", 4127, "next 14.2.3, named directly in package.json.", 4126, ['    "node_modules/next": {', '      "version": "14.2.3",'])],
    fix: [{ text: "Raise next to 14.2.7 or later.", command: "npm install next@14.2.7" }],
    refs: { [OSV.key]: { ref: "GHSA-g77x-44xx-532m", url: "https://example.com/osv/GHSA-g77x-44xx-532m" } },
    links: advisory("GHSA-g77x-44xx-532m", "CVE-2024-47831"),
  },
  {
    id: "d48a02b6e913",
    kind: "dependency",
    severity: "critical",
    state: "new",
    title: "Code can be run by loading a YAML file with PyYAML",
    cve: "CVE-2020-14343",
    names: ["GHSA-8q59-q68h-6hv4", "PYSEC-2021-142", "CWE-20"],
    score: 9.8,
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H",
    exploited: false,
    package: { ecosystem: "PyPI", name: "pyyaml", found: "5.3.1", fixed: "5.4" },
    repo: "backend",
    path: "requirements.txt",
    line: 14,
    sources: [OSV],
    found: 19 * DAY,
    summary:
      "PyYAML's full_load, and its FullLoader, can be made to run code by a crafted YAML file. It is what an earlier fix, for CVE-2020-1747, left open.",
    why: "backend reads the YAML of uploaded import files with the FullLoader, in app/imports/parse.py. The files come from customers.",
    evidence: [
      seen("backend", "requirements.txt", 14, "PyYAML 5.3.1, pinned.", 13, ["psycopg2-binary==2.9.6", "PyYAML==5.3.1", "requests==2.28.2"]),
      seen("backend", "app/imports/parse.py", 22, "A customer's file is loaded with the FullLoader.", 21, [
        "def parse(upload):",
        "    return yaml.load(upload.read(), Loader=yaml.FullLoader)",
      ]),
    ],
    fix: [
      { text: "Raise PyYAML to 5.4 or later.", command: "PyYAML==6.0.2" },
      { text: "Load files that come from outside with safe_load, whatever the version.", command: "return yaml.safe_load(upload.read())" },
    ],
    refs: { [OSV.key]: { ref: "GHSA-8q59-q68h-6hv4", url: "https://example.com/osv/GHSA-8q59-q68h-6hv4" } },
    links: advisory("GHSA-8q59-q68h-6hv4", "CVE-2020-14343"),
  },
  {
    id: "e5170c3ad48f",
    kind: "dependency",
    severity: "critical",
    state: "accepted",
    title: "Prototype pollution in minimist",
    cve: "CVE-2021-44906",
    names: ["GHSA-xvch-5gv4-984h", "CWE-1321"],
    score: 9.8,
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H",
    exploited: false,
    package: { ecosystem: "npm", name: "minimist", found: "1.2.5", fixed: "1.2.6" },
    repo: "mobile",
    path: "yarn.lock",
    line: 6210,
    sources: [OSV, GITHUB],
    found: 33 * DAY,
    since: 12 * DAY,
    reason: "Only the build tools use it, and no argument from outside reaches it. Look again when the bundler is raised.",
    by: ME,
    until: 60 * DAY,
    summary: "minimist can be made to change Object.prototype through crafted command-line arguments.",
    why: "mobile has minimist through the bundler's command line only. It is not in the app that ships.",
    evidence: [
      seen("mobile", "yarn.lock", 6210, "minimist 1.2.5, brought in by mkdirp, which the bundler uses.", 6209, [
        "minimist@^1.2.0, minimist@^1.2.5:",
        '  version "1.2.5"',
      ]),
    ],
    fix: [{ text: "Raise minimist to 1.2.6 or later. It comes in through another package, so set it as a resolution.", command: '"resolutions": { "minimist": "1.2.8" }' }],
    refs: {
      [OSV.key]: { ref: "GHSA-xvch-5gv4-984h", url: "https://example.com/osv/GHSA-xvch-5gv4-984h" },
      [GITHUB.key]: { ref: "Dependabot alert 9", url: github("mobile", "/security/dependabot/9") },
    },
    links: advisory("GHSA-xvch-5gv4-984h", "CVE-2021-44906"),
  },
  {
    id: "a90f4be7d215",
    kind: "secret",
    severity: "critical",
    state: "new",
    title: "AWS access key in scripts/seed_data.py",
    names: ["aws-access-token", "CWE-798"],
    repo: "backend",
    path: "scripts/seed_data.py",
    line: 12,
    sources: [GITLEAKS],
    found: 2 * DAY,
    summary:
      "An AWS access key and its secret are written in a file in the repository. Everyone who can read the repository, and every copy of it, has the key.",
    why: "The key was committed 40 days ago and is still in the file. The script it is in writes to the uploads bucket, so the key can at least read and write customers' uploads. What else it opens is for AWS to say: look at the key's permissions in IAM.",
    evidence: [
      {
        place: { path: "scripts/seed_data.py", line: 12, url: blob("backend", "41d0a9e", "scripts/seed_data.py", 12) },
        note: "An AWS access key ID and its secret key, on lines 12 and 13. First committed in 4e8a2d1, 40 days ago.",
        lines: null,
      },
    ],
    fix: [
      {
        text: "Make the key useless first. In AWS IAM, deactivate it, then delete it. Taking it out of the file does not undo that it was readable.",
        command: null,
      },
      { text: "See what it was used for since it was committed: look the key's ID up in CloudTrail.", command: null },
      {
        text: "Give the script its access another way: an IAM role where it runs, or a secret in AWS Secrets Manager read when it starts.",
        command: null,
      },
      { text: "Take both lines out of the file and commit.", command: null },
      {
        text: "The old value stays in the repository's history. Once the key is deleted it opens nothing, so the history can stay as it is.",
        command: null,
      },
    ],
    refs: { [GITLEAKS.key]: { ref: "aws-access-token", url: null } },
    links: [{ label: "AWS: what to do when a key is exposed", url: "https://example.com/aws/access-keys" }],
  },
  {
    id: "7c2d85e4f0b9",
    kind: "workflow",
    severity: "high",
    state: "ticket",
    title: "Compromised action tj-actions/changed-files",
    cve: "CVE-2025-30066",
    names: ["GHSA-mrrh-fwg8-r2c3", "CWE-506"],
    score: 8.6,
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:N/A:N",
    exploited: true,
    package: { ecosystem: "GitHub Actions", name: "tj-actions/changed-files", found: "v44", fixed: "46.0.1" },
    repo: "web",
    path: ".github/workflows/ci.yml",
    line: 21,
    sources: [OSV],
    found: 20 * DAY,
    since: 18 * DAY,
    ticket: ticket("ENG-947", null, false),
    summary:
      "In March 2025 the action's version tags were moved to a malicious commit. A workflow that ran it then printed the runner's secrets into the build log.",
    why: "web's ci.yml runs the action on every pull request, by a tag that was moved. The job has the deploy token among its secrets, and its logs can be read by everyone who can read the repository.",
    evidence: [
      seen("web", ".github/workflows/ci.yml", 21, "Used by a tag, v44, which a later commit can be put behind.", 20, [
        "      - name: Changed files",
        "        uses: tj-actions/changed-files@v44",
      ]),
    ],
    fix: [
      {
        text: "Raise the action to 46.0.1 or later, and name it by its commit, not by a tag.",
        command: "uses: tj-actions/changed-files@<the release's full commit SHA> # v46.0.1",
      },
      {
        text: "If the workflow ran on 14 or 15 March 2025, change every secret the job could read. The log of that run shows whether they were printed.",
        command: null,
      },
    ],
    refs: { [OSV.key]: { ref: "GHSA-mrrh-fwg8-r2c3", url: "https://example.com/osv/GHSA-mrrh-fwg8-r2c3" } },
    links: [...advisory("GHSA-mrrh-fwg8-r2c3", "CVE-2025-30066"), KEV],
  },
  {
    id: "5e61a3c8b7d0",
    kind: "code",
    severity: "high",
    state: "new",
    title: "SQL built from what the request sends",
    names: ["CWE-89"],
    repo: "backend",
    path: "app/reports/views.py",
    line: 88,
    sources: [OPENGREP],
    found: 19 * DAY,
    summary: "A value from the request is put into the text of a SQL statement. A caller can change what the statement does.",
    why: "The month in the address of /reports goes into the statement as it is. The view is open to every signed-in customer, and the invoices table holds every customer's invoices.",
    evidence: [
      seen("backend", "app/reports/views.py", 88, "request.GET reaches cursor.execute without a parameter.", 86, [
        "def report(request):",
        '    month = request.GET.get("month", "")',
        "    rows = cursor.execute(f\"SELECT * FROM invoices WHERE month = '{month}'\")",
        '    return render(request, "report.html", {"rows": rows})',
      ]),
    ],
    fix: [
      { text: "Pass the value as a parameter, so the driver keeps it apart from the statement.", command: 'rows = cursor.execute("SELECT * FROM invoices WHERE month = %s", [month])' },
      { text: "Check that the month is a month before it is used.", command: null },
    ],
    links: [{ label: "CWE-89", url: "https://example.com/cwe/89" }],
  },
  {
    id: "8a40e1f5c3d7",
    kind: "dependency",
    severity: "high",
    state: "new",
    title: "A crafted Accept-Language header stalls golang.org/x/text",
    cve: "CVE-2022-32149",
    names: ["GHSA-69ch-w2m2-3vjp", "GO-2022-1059", "CWE-772"],
    score: 7.5,
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H",
    exploited: false,
    package: { ecosystem: "Go", name: "golang.org/x/text", found: "0.3.7", fixed: "0.3.8" },
    repo: "edge-gateway",
    path: "go.mod",
    line: 12,
    sources: [OSV],
    found: 27 * DAY,
    summary: "A crafted Accept-Language header makes ParseAcceptLanguage take a very long time, which can stop a server from answering.",
    why: "edge-gateway parses Accept-Language on every request to pick a language, in internal/locale/negotiate.go. Anyone can send the header.",
    evidence: [seen("edge-gateway", "go.mod", 12, "golang.org/x/text v0.3.7, required directly.", 11, ["\tgolang.org/x/net v0.17.0", "\tgolang.org/x/text v0.3.7"])],
    fix: [
      { text: "Raise golang.org/x/text to 0.3.8 or later.", command: "go get golang.org/x/text@v0.3.8" },
      { text: "Tidy the module file, then build.", command: "go mod tidy" },
    ],
    refs: { [OSV.key]: { ref: "GO-2022-1059", url: "https://example.com/osv/GO-2022-1059" } },
    links: advisory("GHSA-69ch-w2m2-3vjp", "CVE-2022-32149"),
  },
  {
    id: "41c7d2a9b0e8",
    kind: "dependency",
    severity: "high",
    state: "new",
    title: "A crafted version range stalls semver",
    cve: "CVE-2022-25883",
    names: ["GHSA-c2qf-rxjj-qqgw", "CWE-1333"],
    score: 7.5,
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H",
    exploited: false,
    package: { ecosystem: "npm", name: "semver", found: "7.3.8", fixed: "7.5.2" },
    repo: "mobile",
    path: "yarn.lock",
    line: 8841,
    sources: [OSV, GITHUB],
    found: 26 * HOUR,
    summary: "A crafted version range makes semver's range parsing take a very long time.",
    why: null,
    evidence: [seen("mobile", "yarn.lock", 8841, "semver 7.3.8, brought in by react-native.", 8840, ["semver@^7.3.5, semver@^7.3.7:", '  version "7.3.8"'])],
    fix: [{ text: "Raise semver to 7.5.2 or later. It comes in through another package, so set it as a resolution.", command: '"resolutions": { "semver": "7.5.2" }' }],
    refs: {
      [OSV.key]: { ref: "GHSA-c2qf-rxjj-qqgw", url: "https://example.com/osv/GHSA-c2qf-rxjj-qqgw" },
      [GITHUB.key]: { ref: "Dependabot alert 12", url: github("mobile", "/security/dependabot/12") },
    },
    links: advisory("GHSA-c2qf-rxjj-qqgw", "CVE-2022-25883"),
  },
  {
    id: "6d93b0f2a71c",
    kind: "workflow",
    severity: "high",
    state: "new",
    title: "A pull request from outside can run with the workflow's secrets",
    names: ["dangerous-triggers", "CWE-829"],
    repo: "backend",
    path: ".github/workflows/preview.yml",
    line: 3,
    sources: [ZIZMOR],
    found: 19 * DAY,
    summary:
      "The workflow starts on pull_request_target, which runs with the repository's secrets, and then checks out and runs the pull request's own code.",
    why: "backend is a private repository, so only people with access can open a pull request. One of them could still read the deploy key this way without anyone reviewing the change.",
    evidence: [
      seen("backend", ".github/workflows/preview.yml", 3, "pull_request_target, followed by a checkout of the pull request's head.", 2, [
        "on:",
        "  pull_request_target:",
        "    types: [opened, synchronize]",
      ]),
    ],
    fix: [
      { text: "Start the workflow on pull_request. It runs the same code without the secrets.", command: "on:\n  pull_request:" },
      { text: "If the preview needs a secret, do that part in a second workflow that runs after review and does not check out the pull request's code.", command: null },
    ],
    refs: { [ZIZMOR.key]: { ref: "dangerous-triggers", url: null } },
    links: [{ label: "GitHub: keeping Actions secure", url: "https://example.com/github-docs/actions-hardening" }],
  },
  {
    id: "30e5c8a14f9b",
    kind: "dependency",
    severity: "high",
    state: "fixed",
    title: "Command injection in lodash's template",
    cve: "CVE-2021-23337",
    names: ["GHSA-35jh-r3h4-6jhm", "CWE-94"],
    score: 7.2,
    vector: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H",
    exploited: false,
    epss: { probability: 0.0068, percentile: 0.71 },
    package: { ecosystem: "npm", name: "lodash", found: "4.17.20", fixed: "4.17.21" },
    repo: "mobile",
    path: "yarn.lock",
    line: 5604,
    sources: [OSV, GITHUB],
    found: 33 * DAY,
    since: 3 * DAY,
    ticketAt: 10 * DAY,
    pullAt: 9 * DAY,
    mergedAt: 4 * DAY,
    ticket: ticket("ENG-938", "merged"),
    pull: pull("mobile", 88, "merged"),
    summary: "lodash's template function can be made to run commands through the options it is given.",
    why: "mobile builds its email previews with lodash's template, from options that are fixed in the code. It was raised all the same.",
    evidence: [seen("mobile", "yarn.lock", 5604, "lodash 4.17.20, named directly in package.json.", 5603, ["lodash@^4.17.20:", '  version "4.17.20"'])],
    fix: [{ text: "Raise lodash to 4.17.21 or later.", command: "yarn upgrade lodash@4.17.21" }],
    refs: {
      [OSV.key]: { ref: "GHSA-35jh-r3h4-6jhm", url: "https://example.com/osv/GHSA-35jh-r3h4-6jhm" },
      [GITHUB.key]: { ref: "Dependabot alert 4", url: github("mobile", "/security/dependabot/4") },
    },
    links: advisory("GHSA-35jh-r3h4-6jhm", "CVE-2021-23337"),
  },
  {
    id: "92af6e3d5b08",
    kind: "secret",
    severity: "high",
    state: "fixed",
    title: "Slack webhook address in .github/workflows/notify.yml",
    names: ["slack-webhook-url", "CWE-798"],
    repo: "web",
    path: ".github/workflows/notify.yml",
    line: 18,
    sources: [GITLEAKS],
    found: 30 * DAY,
    since: 9 * DAY,
    ticketAt: 29 * DAY,
    pullAt: 28 * DAY,
    mergedAt: 10 * DAY,
    ticket: ticket("ENG-931", "merged"),
    pull: pull("web", 402, "merged"),
    summary: "A Slack webhook's address is written in a workflow file. Anyone with the address can post to the channel as the integration.",
    why: "The address posted to the team's release channel. It was replaced in Slack, and the workflow now reads the new one from the repository's secrets.",
    evidence: [
      {
        place: { path: ".github/workflows/notify.yml", line: 18, url: null },
        note: "A Slack webhook address, on line 18.",
        lines: null,
      },
    ],
    fix: [
      { text: "Make a new webhook in Slack and delete the old one.", command: null },
      { text: "Keep the new address as a secret of the repository, and read it in the workflow.", command: "url: ${{ secrets.SLACK_WEBHOOK }}" },
    ],
    refs: { [GITLEAKS.key]: { ref: "slack-webhook-url", url: null } },
  },
  {
    id: "bd04f71a2c65",
    kind: "dependency",
    severity: "medium",
    state: "new",
    title: "axios sends the XSRF token to other hosts",
    cve: "CVE-2023-45857",
    names: ["GHSA-wf5p-g6vw-rhxx", "CWE-352"],
    score: 6.5,
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:U/C:H/I:N/A:N",
    exploited: false,
    epss: { probability: 0.0007, percentile: 0.29 },
    package: { ecosystem: "npm", name: "axios", found: "1.5.1", fixed: "1.6.0" },
    repo: "web",
    path: "package-lock.json",
    line: 1893,
    sources: [OSV, GITHUB],
    found: 20 * DAY,
    summary:
      "axios puts the value of the XSRF-TOKEN cookie in the X-XSRF-TOKEN header of every request, to other hosts too. A third party it calls can read the token.",
    why: "web calls the maps provider and the analytics host with the same axios instance it uses for its own API, so both are sent the token.",
    evidence: [seen("web", "package-lock.json", 1893, "axios 1.5.1, named directly in package.json.", 1892, ['    "node_modules/axios": {', '      "version": "1.5.1",'])],
    fix: [{ text: "Raise axios to 1.6.0 or later.", command: "npm install axios@1.6.0" }],
    refs: {
      [OSV.key]: { ref: "GHSA-wf5p-g6vw-rhxx", url: "https://example.com/osv/GHSA-wf5p-g6vw-rhxx" },
      [GITHUB.key]: { ref: "Dependabot alert 22", url: github("web", "/security/dependabot/22") },
    },
    links: advisory("GHSA-wf5p-g6vw-rhxx", "CVE-2023-45857"),
  },
  {
    id: "c61b9d40e7f3",
    kind: "dependency",
    severity: "medium",
    state: "ticket",
    title: "requests can leak the proxy's password to the server it calls",
    cve: "CVE-2023-32681",
    names: ["GHSA-j8r2-6x86-q33q", "PYSEC-2023-74", "CWE-200"],
    score: 6.1,
    vector: "CVSS:3.1/AV:N/AC:H/PR:N/UI:R/S:C/C:H/I:N/A:N",
    exploited: false,
    package: { ecosystem: "PyPI", name: "requests", found: "2.28.2", fixed: "2.31.0" },
    repo: "backend",
    path: "requirements.txt",
    line: 15,
    sources: [OSV, GITHUB],
    found: 19 * DAY,
    since: 4 * DAY,
    ticket: ticket("ENG-949", "queued"),
    summary:
      "When requests follows a redirect to an HTTPS address through a proxy, it can send the Proxy-Authorization header to the server at the end, which then has the proxy's password.",
    why: "backend's outgoing calls go through the company proxy with a password, and the webhook sender follows redirects.",
    evidence: [seen("backend", "requirements.txt", 15, "requests 2.28.2, pinned.", 14, ["PyYAML==5.3.1", "requests==2.28.2"])],
    fix: [{ text: "Raise requests to 2.31.0 or later.", command: "requests==2.31.0" }],
    refs: {
      [OSV.key]: { ref: "GHSA-j8r2-6x86-q33q", url: "https://example.com/osv/GHSA-j8r2-6x86-q33q" },
      [GITHUB.key]: { ref: "Dependabot alert 5", url: github("backend", "/security/dependabot/5") },
    },
    links: advisory("GHSA-j8r2-6x86-q33q", "CVE-2023-32681"),
  },
  {
    id: "f4a82c06d9e1",
    kind: "code",
    severity: "medium",
    state: "new",
    title: "A file's path comes from the request",
    names: ["CWE-22"],
    repo: "web",
    path: "src/pages/api/download.ts",
    line: 17,
    sources: [OPENGREP],
    found: 20 * DAY,
    summary: "A path from the request is joined to a folder and read. With ../ in it, a caller can read files outside that folder.",
    why: "The download route reads from the exports folder on the server's disk. The same disk holds the server's configuration.",
    evidence: [
      seen("web", "src/pages/api/download.ts", 17, "req.query.file reaches readFile.", 16, [
        "  const name = String(req.query.file);",
        '  const data = await readFile(path.join(EXPORTS, name));',
        "  res.send(data);",
      ]),
    ],
    fix: [
      { text: "Take the file's name only, and check that the path stays inside the folder.", command: "const safe = path.join(EXPORTS, path.basename(name));" },
    ],
    links: [{ label: "CWE-22", url: "https://example.com/cwe/22" }],
  },
  {
    id: "4c8e2a71f0b9",
    kind: "image",
    severity: "high",
    state: "new",
    title: "Buffer overflow in glibc's loader through GLIBC_TUNABLES (Looney Tunables)",
    cve: "CVE-2023-4911",
    names: ["DEBIAN-CVE-2023-4911", "CWE-122"],
    score: 7.8,
    vector: "CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H",
    exploited: true,
    epss: { probability: 0.584, percentile: 0.9915 },
    package: { ecosystem: "Debian 12", name: "libc6", found: "2.36-9+deb12u1", fixed: "2.36-9+deb12u3" },
    repo: "backend",
    path: "Dockerfile",
    line: 1,
    sources: [BASE_IMAGES],
    found: 3 * DAY,
    base: { image: "python:3.11-slim-bookworm", platform: "linux/amd64", digest: "5d2f8a61c0e4", pinned: true, latest: "a81c3e9f27b0", fix: "move-pin" },
    summary:
      "glibc's dynamic loader overflows a buffer while it reads the GLIBC_TUNABLES environment variable. A local user can use it to run code as root through any program that is set-user-ID.",
    why: "backend's image runs its workers as a user without privileges. A flaw in the app that lets a caller run a command would let them become root inside the container through this one.",
    evidence: [
      seen("backend", "Dockerfile", 1, "python:3.11-slim-bookworm, pinned to build 5d2f8a61c0e4. libc6 2.36-9+deb12u1 is inside it.", 1, [
        "FROM python:3.11-slim-bookworm@sha256:5d2f8a61c0e4b7a39d1c6e05f8a2b4c7d90e13f6a8b25c4d7e0f19a3b6c8d2e4",
        "",
        "WORKDIR /app",
      ]),
    ],
    fix: [
      {
        text: "Move the pin to today's build of python:3.11-slim-bookworm. It has libc6 2.36-9+deb12u3 or later, which closes this CVE.",
        command: "FROM python:3.11-slim-bookworm@sha256:a81c3e9f27b04d6c1e8f5a2b9c3d7e60f4a1b8c25d9e3f70a6b4c1d8e2f5a9b3",
      },
      { text: "Build and deploy. The next scan confirms it: the finding goes to Fixed when the base no longer has it.", command: null },
    ],
    refs: { [BASE_IMAGES.key]: { ref: "DEBIAN-CVE-2023-4911", url: "https://example.com/osv/DEBIAN-CVE-2023-4911" } },
    links: [
      { label: "Debian's security tracker", url: "https://example.com/debian/CVE-2023-4911" },
      { label: "NVD", url: "https://example.com/nvd/CVE-2023-4911" },
      KEV,
    ],
  },
  {
    id: "b6f1d3a80e27",
    kind: "image",
    severity: "high",
    state: "new",
    title: "Out-of-bounds write in glibc's iconv when converting to ISO-2022-CN-EXT",
    cve: "CVE-2024-2961",
    names: ["DEBIAN-CVE-2024-2961", "CWE-787"],
    score: 7.3,
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:L/I:L/A:L",
    exploited: false,
    epss: { probability: 0.021, percentile: 0.83 },
    package: { ecosystem: "Debian 12", name: "libc6", found: "2.36-9+deb12u4", fixed: "2.36-9+deb12u6" },
    repo: "edge-gateway",
    path: "Dockerfile",
    line: 9,
    sources: [BASE_IMAGES],
    found: 26 * HOUR,
    base: { image: "debian:bookworm-slim", platform: "linux/amd64", digest: "c47e19a0b3d5", pinned: false, latest: null, fix: "upgrade" },
    summary:
      "iconv() in glibc can write up to 4 bytes past the end of its output buffer when it converts to the ISO-2022-CN-EXT character set. That can crash a program or overwrite a value next to the buffer.",
    why: "edge-gateway is a Go binary and does not call iconv itself, but libc6 is in the image it ships, and anything else run in the container could.",
    evidence: [
      seen("edge-gateway", "Dockerfile", 9, "debian:bookworm-slim, not pinned: today's build of the tag was read. libc6 2.36-9+deb12u4 is inside it.", 8, [
        "",
        "FROM debian:bookworm-slim",
        "COPY --from=build /out/gateway /usr/local/bin/gateway",
      ]),
      seen("edge-gateway", "tools/Dockerfile", 1, "The same base, for the tools image.", 1, ["FROM debian:bookworm-slim", "RUN apt-get update"]),
    ],
    fix: [
      {
        text: "Debian has fixed it in libc6 2.36-9+deb12u6; today's build of debian:bookworm-slim does not have that yet. Upgrade the package in the Dockerfile, after the FROM.",
        command: "RUN apt-get update \\\n && apt-get install -y --only-upgrade libc6 \\\n && rm -rf /var/lib/apt/lists/*",
      },
      { text: "Build and deploy. The next scan confirms it: the finding goes to Fixed when the image no longer has it.", command: null },
    ],
    refs: { [BASE_IMAGES.key]: { ref: "DEBIAN-CVE-2024-2961", url: "https://example.com/osv/DEBIAN-CVE-2024-2961" } },
    links: [
      { label: "Debian's security tracker", url: "https://example.com/debian/CVE-2024-2961" },
      { label: "NVD", url: "https://example.com/nvd/CVE-2024-2961" },
    ],
  },
  {
    id: "3a9c5e71d4b2",
    kind: "image",
    severity: "medium",
    state: "new",
    title: "GnuTLS is slow on crafted certificates, which can deny service",
    cve: "CVE-2024-12243",
    names: ["DEBIAN-CVE-2024-12243", "CWE-407"],
    score: 5.3,
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:L",
    exploited: false,
    package: { ecosystem: "Debian 12", name: "libgnutls30", found: "3.7.9-2+deb12u3", fixed: "3.7.9-2+deb12u4" },
    repo: "edge-gateway",
    path: "Dockerfile",
    line: 9,
    sources: [BASE_IMAGES],
    found: 26 * HOUR,
    base: { image: "debian:bookworm-slim", platform: "linux/amd64", digest: "c47e19a0b3d5", pinned: false, latest: null, fix: "upgrade" },
    summary:
      "GnuTLS leans on libtasn1 to read DER-encoded certificates, and a crafted one takes it a very long time. A remote sender can use that to tie a service up.",
    why: "edge-gateway does its TLS in Go, not through GnuTLS. apt in the image uses GnuTLS for downloads, so it matters only while the image is being built.",
    evidence: [
      seen("edge-gateway", "Dockerfile", 9, "debian:bookworm-slim, not pinned: today's build of the tag was read. libgnutls30 3.7.9-2+deb12u3 is inside it.", 8, [
        "",
        "FROM debian:bookworm-slim",
        "COPY --from=build /out/gateway /usr/local/bin/gateway",
      ]),
    ],
    fix: [
      {
        text: "Debian has fixed it in libgnutls30 3.7.9-2+deb12u4; today's build of debian:bookworm-slim does not have that yet. Upgrade the package in the Dockerfile, after the FROM.",
        command: "RUN apt-get update \\\n && apt-get install -y --only-upgrade libgnutls30 \\\n && rm -rf /var/lib/apt/lists/*",
      },
      { text: "Build and deploy. The next scan confirms it: the finding goes to Fixed when the image no longer has it.", command: null },
    ],
    refs: { [BASE_IMAGES.key]: { ref: "DEBIAN-CVE-2024-12243", url: "https://example.com/osv/DEBIAN-CVE-2024-12243" } },
    links: [
      { label: "Debian's security tracker", url: "https://example.com/debian/CVE-2024-12243" },
      { label: "NVD", url: "https://example.com/nvd/CVE-2024-12243" },
    ],
  },
  {
    id: "17d5e9b3a60c",
    kind: "image",
    severity: "medium",
    state: "new",
    title: "The container runs as root",
    names: ["CWE-250"],
    repo: "payments-service",
    path: "Dockerfile",
    line: 14,
    sources: [TRIVY],
    found: 6 * DAY,
    summary: "The Dockerfile names no user, so the service runs as root inside its container. A flaw in the service then gives root there.",
    why: "payments-service has two open findings that let a caller run code. As root, that code can change anything in the container.",
    evidence: [
      seen("payments-service", "Dockerfile", 14, "No USER before the service starts.", 12, [
        "COPY target/payments.war /usr/local/tomcat/webapps/ROOT.war",
        "EXPOSE 8080",
        'CMD ["catalina.sh", "run"]',
      ]),
    ],
    fix: [{ text: "Make a user without privileges and switch to it before the service starts.", command: "RUN useradd --system --no-create-home app\nUSER app" }],
  },
  {
    id: "e2c09a57f1b4",
    kind: "workflow",
    severity: "medium",
    state: "new",
    title: "The workflow's token can write to everything",
    names: ["excessive-permissions", "CWE-732"],
    repo: "edge-gateway",
    path: ".github/workflows/deploy.yml",
    line: 8,
    sources: [ZIZMOR],
    found: 27 * DAY,
    summary: "The workflow gives its token write access to the whole repository. A step that goes wrong, or an action that turns bad, can then change code, releases and packages.",
    why: "deploy.yml only needs to read the code and to ask AWS for a role. Nothing in it writes to the repository.",
    evidence: [seen("edge-gateway", ".github/workflows/deploy.yml", 8, "permissions: write-all", 7, ["    runs-on: ubuntu-latest", "    permissions: write-all"])],
    fix: [{ text: "Give the job only what it uses.", command: "permissions:\n  contents: read\n  id-token: write" }],
    refs: { [ZIZMOR.key]: { ref: "excessive-permissions", url: null } },
  },
  {
    id: "58f3b1c7d2a6",
    kind: "dependency",
    severity: "medium",
    state: "dismissed",
    title: "Open redirect in express",
    cve: "CVE-2024-29041",
    names: ["GHSA-rv95-896h-c2vc", "CWE-601"],
    score: 6.1,
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N",
    exploited: false,
    package: { ecosystem: "npm", name: "express", found: "4.18.2", fixed: "4.19.2" },
    repo: "web",
    path: "package-lock.json",
    line: 3310,
    sources: [OSV, GITHUB],
    found: 20 * DAY,
    since: 15 * DAY,
    reason: "express is only in the mock server the tests start. Nothing that ships uses it.",
    by: "sample-admin",
    summary: "express's res.location and res.redirect can be made to send a person to an address that gets past an allow list, through a malformed URL.",
    why: null,
    evidence: [seen("web", "package-lock.json", 3310, "express 4.18.2, a development dependency.", 3309, ['    "node_modules/express": {', '      "version": "4.18.2",'])],
    fix: [{ text: "Raise express to 4.19.2 or later.", command: "npm install --save-dev express@4.19.2" }],
    refs: {
      [OSV.key]: { ref: "GHSA-rv95-896h-c2vc", url: "https://example.com/osv/GHSA-rv95-896h-c2vc" },
      [GITHUB.key]: { ref: "Dependabot alert 25", url: github("web", "/security/dependabot/25") },
    },
    links: advisory("GHSA-rv95-896h-c2vc", "CVE-2024-29041"),
  },
  {
    id: "a7e41d0c93f5",
    kind: "code",
    severity: "low",
    state: "new",
    title: "Request headers are written to the log",
    names: ["CWE-532"],
    repo: "payments-service",
    path: "src/main/java/com/example/payments/web/RequestLogFilter.java",
    line: 41,
    sources: [OPENGREP],
    found: 6 * DAY,
    summary: "Every header of a request is logged when debug logging is on. The Authorization header is among them.",
    why: "Debug logging is off in production, and the log group is readable by the team only.",
    evidence: [
      seen("payments-service", "src/main/java/com/example/payments/web/RequestLogFilter.java", 41, "All headers go to the debug log.", 40, [
        "    if (log.isDebugEnabled()) {",
        '      log.debug("headers {}", Collections.list(request.getHeaderNames()));',
        "    }",
      ]),
    ],
    fix: [{ text: "Log the names you need, and leave Authorization and Cookie out.", command: null }],
  },
  {
    id: "3b96c2e8d074",
    kind: "workflow",
    severity: "low",
    state: "new",
    title: "An action is named by a tag, not by a commit",
    names: ["unpinned-uses"],
    repo: "mobile",
    path: ".github/workflows/release.yml",
    line: 14,
    sources: [ZIZMOR],
    found: 33 * DAY,
    summary: "A tag can be moved to another commit by whoever owns the action. Naming the action by its commit means it runs what was reviewed.",
    why: "release.yml signs the app, so the action it runs has the signing key in reach.",
    evidence: [seen("mobile", ".github/workflows/release.yml", 14, "ruby/setup-ruby is named by v1.", 13, ["      - name: Ruby", "        uses: ruby/setup-ruby@v1"])],
    fix: [{ text: "Name the action by the full commit SHA of the release you reviewed, with the version as a comment.", command: null }],
    refs: { [ZIZMOR.key]: { ref: "unpinned-uses", url: null } },
  },
  {
    id: "d0a65f29b8e7",
    kind: "image",
    severity: "low",
    state: "new",
    title: "The base image is not pinned to a version",
    names: [],
    repo: "payments-service",
    path: "Dockerfile",
    line: 1,
    sources: [TRIVY],
    found: 6 * DAY,
    summary: "The image is built on a tag that moves. Two builds of the same commit can come out different, and a scan of one says nothing about the other.",
    why: null,
    evidence: [seen("payments-service", "Dockerfile", 1, "tomcat:latest", 1, ["FROM tomcat:latest"])],
    fix: [{ text: "Name a version, and better its digest too.", command: "FROM tomcat:<version>@sha256:<digest>" }],
  },
  {
    id: "64b0e7d3a1c9",
    kind: "image",
    severity: "info",
    state: "new",
    title: "The image has no health check",
    names: [],
    repo: "payments-service",
    path: "Dockerfile",
    sources: [TRIVY],
    found: 6 * DAY,
    summary: "The Dockerfile has no HEALTHCHECK, so Docker cannot tell a container that hangs from one that works.",
    why: "The service runs on ECS, which has its own health check on the load balancer. This matters only where the image is run by Docker alone.",
    evidence: [],
    fix: [{ text: "Add a health check that calls the service's status address.", command: "HEALTHCHECK CMD wget -q --spider localhost:8080/status || exit 1" }],
  },
  // How far a ticket can be, beside the ones above: a fix merged that the next scan confirms, a
  // run that stopped, and a fix that was merged while the scan after it still sees the finding.
  {
    id: "2f7a9c1e5b83",
    kind: "workflow",
    severity: "high",
    state: "fixing",
    title: "A pull request's title goes into a shell command",
    names: ["template-injection", "CWE-78"],
    repo: "mobile",
    path: ".github/workflows/label.yml",
    line: 21,
    sources: [ZIZMOR],
    found: 9 * DAY,
    since: 2 * DAY,
    ticketAt: 8 * DAY,
    pullAt: 2 * DAY,
    mergedAt: 3 * HOUR,
    ticket: ticket("ENG-944", "merged"),
    pull: pull("mobile", 91, "merged"),
    summary: "The workflow writes the pull request's title straight into a run step. A title with shell syntax in it runs as a command.",
    why: "Anyone who can open a pull request in mobile chooses its title, and the step runs with a token that can write labels and comments.",
    evidence: [
      seen("mobile", ".github/workflows/label.yml", 21, "The title is put into the script, not passed to it.", 19, [
        "      - name: Label by title",
        "        run: |",
        '          echo "${{ github.event.pull_request.title }}" | ./scripts/label.sh',
      ]),
    ],
    fix: [
      { text: "Pass the title in an environment variable and read it from there.", command: "env:\n  TITLE: ${{ github.event.pull_request.title }}" },
      { text: "Quote the variable where the script uses it.", command: 'echo "$TITLE" | ./scripts/label.sh' },
    ],
    refs: { [ZIZMOR.key]: { ref: "template-injection", url: null } },
    links: [{ label: "GitHub: keeping Actions secure", url: "https://example.com/github-docs/actions-hardening" }],
  },
  {
    id: "9d2b6e40c1f7",
    kind: "code",
    severity: "high",
    state: "ticket",
    title: "The server fetches an address the request names",
    names: ["CWE-918"],
    repo: "backend",
    path: "app/imports/fetch.py",
    line: 42,
    sources: [OPENGREP],
    found: 12 * DAY,
    since: 4 * DAY,
    ticket: ticket("ENG-945", "blocked"),
    summary: "A URL from the request is fetched by the server as it is. A caller can make the server call addresses inside the network.",
    why: "The import view takes a feed URL from the form and downloads it from inside the private network, where the metadata service and the admin API answer.",
    evidence: [
      seen("backend", "app/imports/fetch.py", 42, "request.POST reaches requests.get without a check.", 40, [
        "def import_feed(request):",
        '    url = request.POST["feed_url"]',
        "    body = requests.get(url, timeout=10).text",
      ]),
    ],
    fix: [
      { text: "Allow only https addresses on hosts in a list the service keeps.", command: null },
      { text: "Refuse addresses that resolve to private, loopback or link-local ranges.", command: null },
    ],
    links: [{ label: "CWE-918", url: "https://example.com/cwe/918" }],
  },
  {
    id: "c8e15a3f7b20",
    kind: "code",
    severity: "high",
    state: "ticket",
    title: "A link's address comes from the page's own address",
    names: ["CWE-79"],
    repo: "web",
    path: "src/pages/search.tsx",
    line: 17,
    sources: [OPENGREP],
    found: 15 * DAY,
    since: 20 * HOUR,
    ticketAt: 14 * DAY,
    pullAt: 10 * DAY,
    mergedAt: 2 * DAY,
    ticket: ticket("ENG-940", "merged"),
    pull: pull("web", 398, "merged"),
    summary: "The search page makes its Back link from the address's next value. A link whose next starts with javascript: runs a script for whoever clicks Back.",
    why: "The fix in pull request 398 checked the link on the results, but the scan after it still sees the same value reach the empty page's Back link.",
    evidence: [
      seen("web", "src/pages/search.tsx", 17, "The address's next value becomes a link's href.", 15, [
        "  const next = params.get(\"next\") ?? \"/\";",
        "  return (",
        "    <a href={next}>Back</a>",
      ]),
    ],
    fix: [{ text: "Accept only a path on this site for the Back link.", command: "const safe = next.startsWith(\"/\") && !next.startsWith(\"//\") ? next : \"/\";" }],
    links: [{ label: "CWE-79", url: "https://example.com/cwe/79" }],
  },
];

const short = (sources: readonly FindingSource[]) => sources.map((source) => source.name).join(" and ");

/** A finding's history, as its state tells it. */
function historyOf(seed: Seed): FindingEvent[] {
  const events: FindingEvent[] = [
    { at: ago(seed.found), kind: "found", text: `Found by ${short(seed.sources)} in ${full(seed.repo)}.`, by: null, url: null },
  ];
  const since = seed.since ?? seed.found;
  if (seed.ticket) {
    events.push({
      at: ago(seed.ticketAt ?? since),
      kind: "ticket",
      text: seed.ticket.sent !== false ? `Ticket ${seed.ticket.key} made and sent to Autopilot.` : `Ticket ${seed.ticket.key} made.`,
      by: ME,
      url: seed.ticket.url,
    });
  }
  if (seed.pull) {
    events.push({ at: ago(seed.pullAt ?? since), kind: "pull", text: `Pull request #${seed.pull.number} opened.`, by: null, url: seed.pull.url });
    if (seed.pull.state === "merged") {
      events.push({ at: ago(seed.mergedAt ?? since), kind: "merged", text: `Pull request #${seed.pull.number} merged.`, by: ME, url: seed.pull.url });
    }
    if (seed.pull.state === "merged" && seed.state === "ticket") {
      const commit = REPO_SEEDS.find((one) => one.name === seed.repo)?.last?.commit ?? "main";
      events.push({
        at: ago(since),
        kind: "pull",
        text: `The scan of ${commit} after pull request #${seed.pull.number} was merged still sees it.`,
        by: null,
        url: seed.pull.url,
      });
    }
  }
  if (seed.state === "fixed") {
    const commit = REPO_SEEDS.find((one) => one.name === seed.repo)?.last?.commit ?? "main";
    events.push({ at: ago(since), kind: "fixed", text: `Fixed and verified: the scan of ${commit} no longer sees it.`, by: null, url: null });
  }
  if (seed.state === "accepted") {
    events.push({ at: ago(since), kind: "accepted", text: `Risk accepted until ${dayFrom(seed.until ?? 30 * DAY)}.`, by: seed.by ?? ME, url: null });
  }
  if (seed.state === "dismissed") {
    events.push({ at: ago(since), kind: "dismissed", text: "Dismissed: not a problem.", by: seed.by ?? ME, url: null });
  }
  return events.sort((a, b) => a.at.localeCompare(b.at));
}

function reportsOf(seed: Seed): FindingReport[] {
  return seed.sources.map((source, index) => {
    const own = seed.refs?.[source.key];
    // The second source to see it saw it a little later.
    return { source, ref: own?.ref ?? null, url: own?.url ?? null, at: ago(Math.max(0, seed.found - index * 3 * HOUR)) };
  });
}

/** Whether a finding's ticket is done with it: its pull request was merged, and the scan after still saw it. */
const ticketDone = (finding: { state: FindingState; ticket: FindingTicket | null; pull: PullRef | null }) =>
  finding.ticket !== null && finding.state === "ticket" && finding.pull?.state === "merged";

/** What may be done with a finding in the state it is in. `free`: it has no ticket at work on it. */
function canOf(state: FindingState, free: boolean): FindingCan {
  const open = isOpenState(state);
  const setAside = state === "accepted" || state === "dismissed";
  return {
    ticket: open && free,
    start: open && free,
    accept: open,
    dismiss: open,
    reopen: setAside,
    whyNot: state === "fixed" ? "It is fixed: a scan no longer sees it." : null,
  };
}

function detailOf(seed: Seed): FindingDetail {
  const commit = REPO_SEEDS.find((one) => one.name === seed.repo)?.last?.commit || null;
  const since = seed.since ?? seed.found;
  const accepted = seed.state === "accepted";
  const setAside = accepted || seed.state === "dismissed";
  return {
    id: seed.id,
    kind: seed.kind,
    severity: seed.severity,
    state: seed.state,
    title: seed.title,
    cve: seed.cve ?? null,
    names: seed.names ?? [],
    score: seed.score ?? null,
    exploited: seed.exploited ?? null,
    ...(seed.epss ? { epss: seed.epss } : {}),
    package: seed.package ?? null,
    repo: full(seed.repo),
    place:
      seed.path === undefined
        ? null
        : { path: seed.path, line: seed.line ?? null, url: commit === null ? null : blob(seed.repo, commit, seed.path, seed.line ?? null) },
    sources: seed.sources,
    firstSeenAt: ago(seed.found),
    // A fixed finding was last seen by the scan before the one that missed it.
    lastSeenAt: ago(seed.state === "fixed" ? since + DAY : Math.min(seed.found, 2 * HOUR)),
    stateAt: ago(since),
    ticket: seed.ticket ?? null,
    pull: seed.pull ?? null,
    acceptedUntil: accepted ? dayFrom(seed.until ?? 30 * DAY) : null,
    generatedAt: new Date().toISOString(),
    summary: seed.summary,
    why: seed.why,
    vector: seed.vector ?? null,
    commit,
    evidence: seed.evidence ?? [],
    fix: seed.fix,
    reports: reportsOf(seed),
    history: historyOf(seed),
    decision: setAside
      ? { until: accepted ? dayFrom(seed.until ?? 30 * DAY) : null, reason: seed.reason ?? "No reason was given.", by: seed.by ?? ME, at: ago(since) }
      : null,
    links: seed.links ?? [],
    can: canOf(seed.state, seed.ticket === undefined || ticketDone({ state: seed.state, ticket: seed.ticket, pull: seed.pull ?? null })),
    ...(seed.base ? { base: seed.base } : {}),
  };
}

/** The findings as they are now in this page. */
const findings: FindingDetail[] = SEEDS.map(detailOf);

/** What the list shows of a finding: its page's extras are left out. */
function rowOf(detail: FindingDetail): FindingRow {
  const { id, kind, severity, state, title, cve, names, score, exploited, repo, place, sources } = detail;
  const { firstSeenAt, lastSeenAt, stateAt, ticket: made, pull: opened, acceptedUntil } = detail;
  return {
    id,
    kind,
    severity,
    state,
    title,
    cve,
    names,
    score,
    exploited,
    ...(detail.epss ? { epss: detail.epss } : {}),
    package: detail.package,
    repo,
    place,
    sources,
    firstSeenAt,
    lastSeenAt,
    stateAt,
    ticket: made,
    pull: opened,
    acceptedUntil,
    ...(detail.base ? { base: detail.base } : {}),
    ...(canSendNow(detail) ? { send: { fix: fixOf(detail) } } : {}),
  };
}

/** The repositories Autopilot's coding runs work on, in the sample: the others' findings are not sent from the list. */
const WORKED_ON = ["backend", "mobile", "web"].map(full);

/**
 * Whether the list may send a finding to Autopilot: open, without a ticket at work on it (none, or
 * one done with it), in a repository Autopilot works on.
 */
const canSendNow = (finding: FindingDetail) =>
  isOpenState(finding.state) && (finding.ticket === null || ticketDone(finding)) && WORKED_ON.includes(finding.repo);

/** The change that fixes a finding: every CVE of one package in one file has the same, as on a server. */
const fixOf = (finding: FindingDetail): string =>
  finding.package === null
    ? finding.id
    : `${finding.repo}-${finding.package.name}-${finding.place?.path ?? ""}`.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 64);

/**
 * What a Send to Autopilot comes to in the sample. Every agent slot is in use for the mobile
 * app, so its ticket is made and not started; one finding in web is given a ticket by someone
 * else while the person decides, so it is left out. `?sample=linear` is Linear that cannot make
 * a ticket at all.
 */
const LEFT_OUT = "f4a82c06d9e1";
const SAMPLE_FIXES_PER_TICKET = 3;

async function sendSample(call: SampleCall): Promise<SampleAnswer> {
  if (call.scenario === "old") return OLD;
  const asked = checkSendFindings(call.body);
  if (!asked.ok) return refuse(400, asked.why);
  await wait(900);
  const byRepo = new Map<string, FindingDetail[]>();
  const told = new Map<string, SentRepo>();
  const part = (repo: string): SentRepo => {
    const was = told.get(repo) ?? { repo, outcome: "none", ticket: null, findings: 0, fellows: 0, why: null, hasTicket: 0, notOpen: 0, notFit: 0 };
    told.set(repo, was);
    return was;
  };
  for (const id of asked.value.ids) {
    const finding = findings.find((one) => one.id === id);
    if (!finding) continue;
    const repo = part(finding.repo);
    if (id === LEFT_OUT && finding.ticket === null) {
      // Someone else made its ticket a moment ago.
      finding.ticket = { key: "ENG-950", url: linear("ENG-950"), status: null, sent: false };
      move(finding, "ticket", { kind: "ticket", text: "Ticket ENG-950 made.", by: "sample-admin", url: linear("ENG-950") });
    }
    if (!isOpenState(finding.state)) repo.notOpen += 1;
    else if (finding.ticket !== null && !ticketDone(finding)) repo.hasTicket += 1;
    else if (!canSendNow(finding)) repo.why = `Autopilot does not work on ${finding.repo}, so this ticket cannot be started here.`;
    else byRepo.set(finding.repo, [...(byRepo.get(finding.repo) ?? []), finding]);
  }
  for (const [repo, all] of byRepo) {
    // A real ticket names about seventeen fixes before its text is full; the sample's holds
    // three, so what did not fit can be seen. The most severe go in; the rest wait to be sent.
    const order = [...new Set(all.sort((a, b) => compareFindings(a, b)).map(fixOf))];
    const fitting = new Set(order.slice(0, SAMPLE_FIXES_PER_TICKET));
    const ticked = all.filter((one) => fitting.has(fixOf(one)));
    part(repo).notFit = all.length - ticked.length;
    const fixes = new Set(ticked.map(fixOf));
    const fellows = findings.filter((one) => !ticked.includes(one) && canSendNow(one) && one.repo === repo && fixes.has(fixOf(one)));
    const carried = [...ticked, ...fellows];
    const said = part(repo);
    said.findings = carried.length;
    said.fellows = fellows.length;
    if (call.scenario === "linear") {
      said.outcome = "notMade";
      continue;
    }
    const key = `ENG-${nextTicket++}`;
    // Only a limit saved in Settings can be full: then the mobile app's ticket waits for a slot.
    // With no limit, as the sample starts, every ticket is started.
    const slots = sampleRunLimit();
    const started = slots === null || repo !== full("mobile");
    said.ticket = { key, url: linear(key) };
    said.outcome = started ? "sent" : "notStarted";
    said.why = started ? null : `Every agent slot is in use (${slots} of ${slots}). Send it once one is free.`;
    for (const finding of carried) {
      // A ticket done with it goes to its history, with its pull request: the new one takes its place.
      if (ticketDone(finding)) finding.pull = null;
      finding.ticket = { key, url: linear(key), status: started ? "queued" : null, sent: started };
      move(finding, "ticket", {
        kind: "ticket",
        text: started ? `Ticket ${key} made and sent to Autopilot.` : `Ticket ${key} made.`,
        by: ME,
        url: linear(key),
      });
    }
  }
  return { status: 200, body: { repos: [...told.values()] } };
}

/**
 * What changed on which day, counted back from today: found, fixed, or set aside (accepted or
 * dismissed). The trend is today's open findings with these undone day by day.
 */
const CHANGES: readonly [daysAgo: number, severity: Severity, what: "found" | "fixed" | "aside"][] = [
  [0, "critical", "found"],
  [0, "high", "found"],
  [0, "medium", "found"],
  [1, "critical", "found"],
  [1, "high", "found"],
  [3, "high", "found"],
  [3, "high", "fixed"],
  [6, "critical", "found"],
  [6, "critical", "found"],
  [6, "medium", "found"],
  [6, "low", "found"],
  [6, "low", "found"],
  [6, "info", "found"],
  [9, "high", "fixed"],
  [12, "critical", "aside"],
  [13, "medium", "fixed"],
  [15, "medium", "aside"],
  [17, "high", "fixed"],
  [17, "critical", "fixed"],
  [20, "high", "found"],
  [20, "medium", "found"],
  [20, "medium", "found"],
  [23, "medium", "fixed"],
  [24, "low", "fixed"],
  [27, "critical", "found"],
  [27, "high", "found"],
  [27, "medium", "found"],
  [30, "high", "fixed"],
  [30, "high", "fixed"],
  [31, "medium", "fixed"],
  [35, "low", "fixed"],
  [38, "high", "fixed"],
  [38, "critical", "fixed"],
  [41, "medium", "fixed"],
];

/** How far back the sample's trend goes: Security was turned on then. */
const TREND_DAYS = 45;

function trendOf(rows: readonly FindingRow[]): TrendPoint[] {
  const open = { ...totalsOf(rows).open };
  const points: TrendPoint[] = [];
  for (let back = 0; back < TREND_DAYS; back++) {
    const today = CHANGES.filter(([days]) => days === back);
    points.push({
      day: new Date(Date.now() - back * DAY).toISOString().slice(0, 10),
      open: { ...open },
      found: today.filter(([, , what]) => what === "found").length,
      fixed: today.filter(([, , what]) => what === "fixed").length,
    });
    // A day further back, what this day changed had not happened yet.
    for (const [, severity, what] of today) open[severity] = Math.max(0, open[severity] + (what === "found" ? -1 : 1));
  }
  const first = points[points.length - 1];
  // The first scan found everything that was open that day.
  if (first) first.found = SEVERITIES.reduce((sum, severity) => sum + first.open[severity], 0);
  return points.reverse();
}

function findingsData(scenario: string | null): FindingsData {
  if (scenario === "empty") {
    return {
      generatedAt: new Date().toISOString(),
      findings: [],
      more: false,
      totals: totalsOf([]),
      lastScanAt: null,
      trend: [],
    };
  }
  const rows = findings.map(rowOf).sort(compareFindings);
  return {
    generatedAt: new Date().toISOString(),
    findings: rows,
    more: false,
    totals: totalsOf(rows),
    lastScanAt: newestScan(),
    trend: trendOf(rows),
  };
}

/** What the sidebar counts in the sample. Undefined: a server from before Security says nothing. */
export function sampleUrgentFindings(scenario: string | null): number | undefined {
  if (scenario === "old" || scenario === "empty") return undefined;
  // None open: no badge.
  return urgentCount(totalsOf(findings)) || undefined;
}

/**
 * Home's Security card in the sample: the findings that wait on a decision (needsDecision), the
 * part of them known to be exploited, and their repositories. Undefined with none, and before
 * anything is scanned.
 */
export function sampleHomeSecurity(scenario: string | null): HomeData["security"] {
  if (scenario === "old" || scenario === "empty" || scenario === "error") return undefined;
  const waiting = findings.filter(needsDecision);
  const count = waiting.length;
  const exploited = waiting.filter((finding) => finding.exploited === true).length;
  return count > 0 ? { count, exploited, repos: new Set(waiting.map((finding) => finding.repo)).size } : undefined;
}

/**
 * The scans going: when each began and when it ends. One is under way when the page loads, to
 * show what that looks like, and ends a little later. `finished` has the scans that ended here.
 */
const going = new Map<string, { since: number; until: number }>([["edge-gateway", { since: BOOT - 4 * MINUTE, until: BOOT + 25_000 }]]);
const finished = new Map<string, RepoScan>();

/** Ends the scans that have run their time: each leaves a scan that finished. */
function settleScans(): void {
  for (const [name, { until }] of going) {
    if (Date.now() < until) continue;
    going.delete(name);
    const seed = REPO_SEEDS.find((one) => one.name === name);
    finished.set(name, {
      at: new Date(until).toISOString(),
      commit: seed?.last?.commit || "c0ffee1",
      ok: true,
      detail: null,
      looked: seed && seed.looked.length > 0 ? seed.looked : ["dependency", "code", "secret", "workflow"],
      trigger: "person",
      by: ME,
    });
  }
}

function lastScanOf(seed: RepoSeed): RepoScan | null {
  const own = finished.get(seed.name);
  if (own) return own;
  if (seed.last === null) return null;
  return {
    at: ago(seed.last.ms),
    commit: seed.last.commit || null,
    ok: seed.last.ok,
    detail: seed.last.detail,
    looked: seed.looked,
    trigger: "schedule",
    by: null,
  };
}

function newestScan(): string | null {
  settleScans();
  const times = REPO_SEEDS.map((seed) => lastScanOf(seed)?.at ?? null).filter((at): at is string => at !== null);
  return times.sort().at(-1) ?? null;
}

/** When the schedule next scans, from a setting. Null: it is off. */
function nextScan(when: ScanWhen, now: number): string | null {
  const { every, hour, weekday } = when.schedule;
  if (every === "off") return null;
  const next = new Date(now);
  next.setUTCHours(hour, 0, 0, 0);
  if (next.getTime() <= now) next.setUTCDate(next.getUTCDate() + 1);
  if (every === "week") while (next.getUTCDay() !== weekday) next.setUTCDate(next.getUTCDate() + 1);
  return next.toISOString();
}

const whenFor = (repo: string): ScanWhen => settings.each.find((one) => one.repo === repo) ?? settings.when;

function repoOf(seed: RepoSeed, scenario: string | null): SecurityRepo {
  const fresh = scenario === "empty";
  const fullName = full(seed.name);
  const lastScan = fresh ? null : lastScanOf(seed);
  const scan = going.get(seed.name);
  // Before anything was scanned, only a scan started in this page is under way.
  const underWay = scan !== undefined && (!fresh || scan.since >= BOOT) ? scan.since : null;
  const scanned = lastScan?.ok === true;
  const own = findings.filter((finding) => finding.repo === fullName && isOpenState(finding.state));
  const kinds = Object.fromEntries(FINDING_KINDS.map((kind) => [kind, own.filter((one) => one.kind === kind).length])) as Record<FindingKind, number>;
  return {
    fullName,
    url: github(seed.name),
    language: seed.language,
    branch: "main",
    lastScan,
    scanning: underWay === null ? null : { since: new Date(underWay).toISOString(), trigger: "person", by: ME },
    nextScanAt: nextScan(whenFor(fullName), Date.now()),
    open: scanned ? { kinds, severities: totalsOf(own).open } : null,
    ...(!fresh && seed.images ? { images: seed.images } : {}),
  };
}

function reposData(scenario: string | null): SecurityReposData {
  settleScans();
  return {
    generatedAt: new Date().toISOString(),
    repos: REPO_SEEDS.map((seed) => repoOf(seed, scenario)),
    more: false,
    canScan: true,
    whyNot: null,
  };
}

/** The settings as kept in this page. */
let settings: SecuritySettingsData = {
  generatedAt: new Date().toISOString(),
  when: { schedule: { every: "day", hour: DEFAULT_SCAN_WHEN.schedule.hour, weekday: 1 }, onPull: true },
  each: [
    { repo: full("docs-site"), schedule: { every: "week", hour: 6, weekday: 1 }, onPull: false },
    { repo: full("ops-scripts"), schedule: { every: "off", hour: 6, weekday: 1 }, onPull: false },
  ],
  autoTicket: { on: false },
  sources: SOURCES,
  repos: REPO_SEEDS.map((seed) => full(seed.name)),
  changedBy: "sample-admin",
  changedAt: ago(9 * DAY),
  canSave: true,
  whyNot: null,
};

const OLD: SampleAnswer = { status: 404, body: { error: "not found" } };
const DOWN: SampleAnswer = { status: 502, body: { error: "upstream", connector: "GitHub" } };

/** What every read does first: the cases that answer for the whole area. Null: go on. */
async function before(scenario: string | null): Promise<SampleAnswer | null> {
  if (scenario === "old") return OLD;
  if (scenario === "slow") await wait(SLOW_MS);
  if (scenario === "error") return DOWN;
  return null;
}

const refuse = (status: number, error: string): SampleAnswer => ({ status, body: { error } });

const find = (call: SampleCall) => findings.find((finding) => finding.id === call.params.id);

/** Adds a line to a finding's history and moves it to a state. */
function move(finding: FindingDetail, state: FindingState, event: Omit<FindingEvent, "at">): void {
  const at = new Date().toISOString();
  finding.state = state;
  finding.stateAt = at;
  finding.history = [...finding.history, { ...event, at }];
  finding.can = canOf(state, finding.ticket === null || ticketDone(finding));
  finding.generatedAt = at;
}

/** The next ticket the sample makes. */
let nextTicket = 961;

export const SECURITY_SAMPLES: readonly SampleRoute[] = [
  {
    method: "GET",
    path: "/api/security/findings",
    async answer({ scenario }) {
      return (await before(scenario)) ?? { status: 200, body: findingsData(scenario) };
    },
  },
  {
    method: "GET",
    path: "/api/security/findings/:id",
    async answer(call) {
      const early = await before(call.scenario);
      if (early) return early;
      const finding = call.scenario === "empty" ? undefined : find(call);
      if (!finding) return refuse(404, SECURITY_SAID.noFinding);
      return { status: 200, body: { ...finding, generatedAt: new Date().toISOString() } };
    },
  },
  {
    method: "POST",
    path: "/api/security/findings/:id/ticket",
    async answer(call) {
      if (call.scenario === "old") return OLD;
      const asked = checkFindingTicket(call.body);
      if (!asked.ok) return refuse(400, asked.why);
      const finding = find(call);
      if (!finding) return refuse(404, SECURITY_SAID.noFinding);
      if (!isOpenState(finding.state)) return refuse(409, SECURITY_SAID.notOpen);
      if (finding.ticket !== null && !ticketDone(finding)) return refuse(409, SECURITY_SAID.hasTicket);
      await wait(700);
      const key = `ENG-${nextTicket++}`;
      if (ticketDone(finding)) finding.pull = null;
      finding.ticket = { key, url: linear(key), status: asked.value.start ? "queued" : null, sent: asked.value.start };
      move(finding, "ticket", {
        kind: "ticket",
        text: asked.value.start ? `Ticket ${key} made and sent to Autopilot.` : `Ticket ${key} made.`,
        by: ME,
        url: linear(key),
      });
      return { status: 200, body: { finding, started: asked.value.start, notStarted: null } };
    },
  },
  { method: "POST", path: "/api/security/send", answer: sendSample },
  {
    method: "POST",
    path: "/api/security/findings/:id/state",
    async answer(call) {
      if (call.scenario === "old") return OLD;
      const asked = checkFindingState(call.body, new Date().toISOString().slice(0, 10));
      if (!asked.ok) return refuse(400, asked.why);
      const finding = find(call);
      if (!finding) return refuse(404, SECURITY_SAID.noFinding);
      const wanted = asked.value;
      await wait(500);
      if (wanted.state === "new") {
        if (finding.state !== "accepted" && finding.state !== "dismissed") return refuse(409, SECURITY_SAID.notSetAside);
        finding.decision = null;
        finding.acceptedUntil = null;
        // Back to where it stood: with its ticket, if it has one.
        move(finding, finding.ticket === null ? "new" : "ticket", { kind: "reopened", text: "Taken back to open.", by: ME, url: null });
        return { status: 200, body: finding };
      }
      if (!isOpenState(finding.state)) return refuse(409, SECURITY_SAID.notOpen);
      if (wanted.state === "accepted") {
        finding.acceptedUntil = wanted.until;
        finding.decision = { until: wanted.until, reason: wanted.reason, by: ME, at: new Date().toISOString() };
        move(finding, "accepted", { kind: "accepted", text: `Risk accepted until ${wanted.until}.`, by: ME, url: null });
      } else {
        finding.decision = { until: null, reason: wanted.reason, by: ME, at: new Date().toISOString() };
        move(finding, "dismissed", { kind: "dismissed", text: "Dismissed: not a problem.", by: ME, url: null });
      }
      return { status: 200, body: finding };
    },
  },
  {
    method: "GET",
    path: "/api/security/repositories",
    async answer({ scenario }) {
      return (await before(scenario)) ?? { status: 200, body: reposData(scenario) };
    },
  },
  {
    method: "POST",
    path: "/api/security/scans",
    async answer(call) {
      if (call.scenario === "old") return OLD;
      const asked = checkScan(call.body);
      if (!asked.ok) return refuse(400, asked.why);
      const seed = REPO_SEEDS.find((one) => full(one.name) === asked.value.repo);
      if (!seed) return refuse(404, SECURITY_SAID.noRepo);
      // Twenty or more lost scans' workers that have not stopped hold every scan back.
      if (call.scenario === "stopping") return refuse(409, SECURITY_SAID.lostStopping);
      settleScans();
      if (repoOf(seed, call.scenario).scanning !== null) return refuse(409, SECURITY_SAID.scanning);
      await wait(400);
      going.set(seed.name, { since: Date.now(), until: Date.now() + SAMPLE_SCAN_MS });
      return { status: 200, body: { repo: repoOf(seed, call.scenario) } };
    },
  },
  {
    method: "GET",
    path: "/api/security/settings",
    async answer({ scenario }) {
      return (await before(scenario)) ?? { status: 200, body: { ...settings, generatedAt: new Date().toISOString() } };
    },
  },
  {
    method: "PUT",
    path: "/api/security/settings",
    async answer(call) {
      if (call.scenario === "old") return OLD;
      const asked = checkSecuritySettings(call.body);
      if (!asked.ok) return refuse(400, asked.why);
      const unknown = asked.value.each.find((one) => !settings.repos.includes(one.repo));
      if (unknown) return refuse(404, SECURITY_SAID.noRepo);
      await wait(500);
      const on = new Map(asked.value.sources.map((one) => [one.key, one.on]));
      settings = {
        ...settings,
        when: asked.value.when,
        each: asked.value.each,
        autoTicket: asked.value.autoTicket,
        sources: settings.sources.map((source) => ({ ...source, on: on.get(source.key) ?? source.on })),
        changedBy: ME,
        changedAt: new Date().toISOString(),
        generatedAt: new Date().toISOString(),
      };
      return { status: 200, body: settings };
    },
  },
];
