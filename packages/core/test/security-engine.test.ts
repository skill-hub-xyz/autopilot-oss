import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  SECURITY_LIMITS,
  SECURITY_SAID,
  SOURCE_KEY,
  checkFindingState,
  checkSecuritySettings,
  isFindingDetail,
  isFindingRow,
  isFindingsData,
  isSecurityRepo,
  isSecuritySettingsData,
  urgentCount,
} from "../src/screens";
import {
  CVE_INDEX,
  GITHUB_ALERTS,
  KEPT_FINDING_ID,
  MAX_REPORT_BYTES,
  OSV,
  PIECE_NAME,
  SECURITY_KEYS,
  SECURITY_SOURCES,
  advisoryId,
  anyScheduled,
  bestCvss,
  canOf,
  LINE_TOO_LONG,
  cleanCodeLine,
  cleanCommand,
  countFindings,
  dataVersion,
  defaultSettings,
  ecosystemName,
  emptyGathering,
  GATHERING_LOST_MINUTES,
  isGathering,
  isGoing,
  matchesName,
  moveByPerson,
  nextScan,
  orderIds,
  osvPieceName,
  packageKey,
  canSend,
  pullEnded,
  readAdvisoriesNote,
  readAdvisoriesUpload,
  readDataManifest,
  readFindingsDoc,
  readGatheringDoc,
  readInventory,
  readKeptSettings,
  readRematch,
  readReportedFinding,
  readScanReport,
  readScanUpload,
  readSummaryDoc,
  repoPath,
  savedSettings,
  scanIsDue,
  severityOfScore,
  sourceIsOn,
  stateNow,
  toDetail,
  toFindingsData,
  toRepo,
  toRow,
  toSettingsData,
  whenFor,
  withPull,
  withTicket,
  type KeptFinding,
  type KeptScan,
  type MayAct,
  type SeenRepository,
} from "../src/security";
import { fitFindings, identifiedReport, identityOf, mergeFindings, notKeptOpen, secretHash, type MergePass } from "../src/security/node";
import { STATUS_ORDER } from "../src/web";

const REPO = "acme/shop";
const REPO_ID = 4711;
const COMMIT_1 = "1".repeat(40);
const COMMIT_2 = "2".repeat(40);
const DAY_1 = "2026-03-02T06:00:00.000Z";
const DAY_2 = "2026-03-03T06:00:00.000Z";
const DAY_3 = "2026-03-04T06:00:00.000Z";
const NOW = Date.parse("2026-03-04T12:00:00.000Z");
const MAY: MayAct = { act: true, start: true, whyNot: null };

/** A vulnerable package as one source reports it. */
function lodash(over: Record<string, unknown> = {}, vulnerability: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "dependency",
    severity: "low",
    title: "Prototype pollution in lodash",
    detail: "Versions of lodash before 4.17.21 let an attacker change Object.prototype.",
    place: { path: "package-lock.json", line: 812, commit: COMMIT_1, note: "lodash 4.17.15 is locked here." },
    vulnerability: {
      id: "GHSA-35JH-R3H4-6JHM",
      aliases: ["cve-2021-23337"],
      cvss: [{ score: 7.2, vector: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H", version: "3.1", by: "nvd" }],
      exploited: false,
      package: { ecosystem: "npm", name: "lodash" },
      versions: ["4.17.15"],
      fixedIn: "4.17.21",
      cwes: ["cwe-94"],
      references: ["https://nvd.nist.gov/vuln/detail/CVE-2021-23337", "http://insecure.example/x"],
      ...vulnerability,
    },
    anchor: "",
    source: { key: OSV, ref: "GHSA-35jh-r3h4-6jhm", url: "https://osv.dev/vulnerability/GHSA-35jh-r3h4-6jhm" },
    ...over,
  };
}

/** A hard-coded key as a secret scanner reports it. The worker has already hashed the value. */
function leakedKey(path: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "secret",
    severity: "high",
    title: "AKIA… found in config",
    detail: "the line that holds the key",
    place: { path, line: 3, commit: COMMIT_1, note: "aws_secret = …", lines: [{ n: 3, text: "aws_secret = …", hit: true }] },
    rule: { id: "aws-access-token", name: "AWS access key", url: "https://example.com/rules/aws" },
    anchor: secretHash("ab".repeat(32), "the value itself"),
    source: { key: "gitleaks", ref: "aws-access-token" },
    ...over,
  };
}

function codeFinding(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: "code",
    severity: "medium",
    title: "SQL built from a request's text",
    detail: "The query is put together from what the caller sent.",
    place: {
      path: "src/orders.ts",
      line: 40,
      commit: COMMIT_1,
      lines: [
        { n: 39, text: "  const id = req.query.id;", hit: false },
        { n: 40, text: "  db.query(`select * from orders where id = ${id}`);", hit: true },
      ],
    },
    rule: { id: "javascript.sql-injection", name: "SQL injection", cwes: ["CWE-89"] },
    anchor: "h:0f3a",
    source: { key: "opengrep", ref: "javascript.sql-injection" },
    ...over,
  };
}

const read = (value: unknown) => {
  const finding = readReportedFinding(value);
  if (typeof finding === "string") throw new Error(finding);
  return finding;
};

function pass(findings: unknown[], over: Partial<MergePass> = {}): MergePass {
  return {
    repoId: REPO_ID,
    repo: REPO,
    at: DAY_1,
    commit: COMMIT_1,
    scan: "0123456789ab",
    speaksFor: [OSV, "gitleaks", "opengrep", "trivy"],
    findings: findings.map(read),
    ...over,
  };
}

const kept = (findings: unknown[], over: Partial<MergePass> = {}): KeptFinding[] => mergeFindings([], pass(findings, over)).findings;

describe("the names things go by", () => {
  it("spells an id one way, and orders a vulnerability's ids with the CVE first", () => {
    expect(advisoryId(" cve-2021-23337 ")).toBe("CVE-2021-23337");
    expect(advisoryId("ghsa-35JH-r3h4-6jhm")).toBe("GHSA-35jh-r3h4-6jhm");
    expect(advisoryId("GO-2024-2611")).toBe("GO-2024-2611");
    // One that is not a CVE id as the contract reads one is kept as another name, never as the CVE.
    expect(advisoryId("CVE-2021-123")).toBe("CVE-2021-123");
    expect(orderIds(["CVE-2021-123", "GHSA-35jh-r3h4-6jhm"])).toEqual(["GHSA-35jh-r3h4-6jhm", "CVE-2021-123"]);
    expect(advisoryId("not an id")).toBeNull();
    expect(orderIds(["PYSEC-2021-1", "GHSA-35jh-r3h4-6jhm", "CVE-2021-23337", "cve-2021-23337"])).toEqual([
      "CVE-2021-23337",
      "GHSA-35jh-r3h4-6jhm",
      "PYSEC-2021-1",
    ]);
  });

  it("names an ecosystem as OSV does, and compares packages as their ecosystem does", () => {
    expect(ecosystemName("pip")).toBe("PyPI");
    expect(ecosystemName("alpine:v3.18")).toBe("Alpine:v3.18");
    expect(ecosystemName("Conan")).toBe("Conan");
    expect(packageKey("poetry", "Flask_Login")).toBe(packageKey("PyPI", "flask-login"));
    expect(packageKey("npm", "Lodash")).toBe(packageKey("npm", "lodash"));
    expect(packageKey("Go", "github.com/Foo/bar")).not.toBe(packageKey("Go", "github.com/foo/bar"));
  });

  it("takes a path from the repository's root and nothing that leaves it", () => {
    expect(repoPath("./apps\\web/package.json")).toBe("apps/web/package.json");
    expect(repoPath("../outside")).toBeNull();
    expect(repoPath("/etc/passwd")).toBeNull();
    expect(repoPath("a/‮b")).toBeNull();
    expect(repoPath("")).toBeNull();
  });

  it("goes by NVD's score before anyone else's, and by the newest version of two", () => {
    const nvd = { score: 7.2, vector: "CVSS:3.1/AV:N", version: "3.1", by: "nvd" };
    const ghsa = { score: 9.1, vector: "CVSS:3.1/AV:N", version: "3.1", by: "ghsa" };
    expect(bestCvss([ghsa, nvd])).toEqual(nvd);
    expect(bestCvss([{ ...ghsa, version: "3.0" }, ghsa])).toEqual(ghsa);
    expect(bestCvss([])).toBeNull();
    expect([9.8, 7.0, 4.0, 0.1, 0].map(severityOfScore)).toEqual(["critical", "high", "medium", "low", "info"]);
  });
});

describe("what a scan reports, as it is read", () => {
  it("reads a vulnerability with its real identifiers, and takes the severity of its score", () => {
    const finding = read(lodash());
    expect(finding.vulnerability).toMatchObject({
      id: "CVE-2021-23337",
      cve: "CVE-2021-23337",
      aliases: ["GHSA-35jh-r3h4-6jhm"],
      exploited: false,
      package: { ecosystem: "npm", name: "lodash" },
      versions: ["4.17.15"],
      fixedIn: "4.17.21",
      cwes: ["CWE-94"],
      // Only https is ever a link.
      references: ["https://nvd.nist.gov/vuln/detail/CVE-2021-23337"],
    });
    expect(finding.vulnerability?.cvss?.score).toBe(7.2);
    expect(finding.severity).toBe("high");
    expect(finding.rule).toBeNull();
  });

  it("reads a CVE's EPSS score as two shares from 0 to 1, or as none", () => {
    expect(read(lodash({}, { epss: { score: 0.0123, percentile: 0.851 } })).vulnerability?.epss).toEqual({ score: 0.0123, percentile: 0.851 });
    expect(read(lodash()).vulnerability?.epss).toBeNull();
    // A percentage is not a share, and half a score is no score.
    for (const epss of [{ score: 1.23, percentile: 0.851 }, { score: 0.0123, percentile: 85.1 }, { score: 0.0123 }, { score: "0.01", percentile: 0.5 }, 0.5]) {
      expect(read(lodash({}, { epss })).vulnerability?.epss, JSON.stringify(epss)).toBeNull();
    }
  });

  it("does not say an advisory without a CVE id is on CISA's list or off it", () => {
    const finding = read(lodash({}, { id: "GHSA-35jh-r3h4-6jhm", aliases: [], exploited: { since: "2024-01-02" } }));
    expect(finding.vulnerability?.cve).toBeNull();
    expect(finding.vulnerability?.exploited).toBeNull();
  });

  it("keeps nothing a scanner read from the file for a secret", () => {
    const finding = read(leakedKey("config/prod.env.example"));
    expect(finding.title).toBe("AWS access key");
    expect(finding.detail).toBe("");
    expect(finding.why).toBeNull();
    expect(finding.place).toEqual({ path: "config/prod.env.example", line: 3, commit: COMMIT_1, note: null, lines: null });
    expect(JSON.stringify(finding)).not.toContain("aws_secret");
  });

  it("refuses what cannot be a finding, and says why", () => {
    expect(readReportedFinding(lodash({ vulnerability: null }))).toBe("a dependency finding names its vulnerability");
    expect(readReportedFinding(codeFinding({ vulnerability: lodash().vulnerability }))).toBe(
      "a code finding is not a package's vulnerability",
    );
    expect(readReportedFinding(codeFinding({ place: { path: "../../etc/passwd" } }))).toBe("its place has no usable path");
    expect(readReportedFinding(codeFinding({ rule: null }))).toBe("it names neither a vulnerability nor a rule");
    expect(readReportedFinding(codeFinding({ source: { key: "Not A Key" } }))).toBe("it names no source");
    expect(readReportedFinding(codeFinding({ severity: "urgent" }))).toBe("it has no severity");
  });

  const report = (over: Record<string, unknown> = {}) => ({
    v: 1,
    repo: REPO,
    commit: COMMIT_1,
    startedAt: DAY_1,
    endedAt: DAY_1,
    data: "20260302T050000Z",
    scanners: [
      { key: OSV, version: "1", ok: true, note: "", seconds: 3 },
      { key: "opengrep", version: "1.2.0", ok: true, note: "", seconds: 40 },
    ],
    looked: ["dependency", "code", "nonsense"],
    findings: [lodash(), codeFinding()],
    leftOut: 0,
    ...over,
  });

  it("reads a whole report", () => {
    const result = readScanReport(report());
    if (typeof result === "string") throw new Error(result);
    expect(result.refused).toEqual([]);
    expect(result.report.findings).toHaveLength(2);
    expect(result.report.looked).toEqual(["dependency", "code"]);
    expect(result.report.scanners.every((scanner) => scanner.ok)).toBe(true);
  });

  it("does not speak for a scanner one of whose findings could not be read", () => {
    const result = readScanReport(report({ findings: [lodash(), codeFinding({ rule: null })] }));
    if (typeof result === "string") throw new Error(result);
    expect(result.report.findings).toHaveLength(1);
    expect(result.refused).toEqual(["opengrep: it names neither a vulnerability nor a rule"]);
    expect(result.report.scanners.map((scanner) => [scanner.key, scanner.ok])).toEqual([
      [OSV, true],
      ["opengrep", false],
    ]);
  });

  it("speaks for no scanner when a finding is from a source the report does not list", () => {
    const result = readScanReport(report({ findings: [lodash(), codeFinding({ source: { key: "trivy" } })] }));
    if (typeof result === "string") throw new Error(result);
    expect(result.report.findings).toHaveLength(1);
    expect(result.report.scanners.some((scanner) => scanner.ok)).toBe(false);
  });

  it("never lets a worker speak in the name of GitHub's alerts", () => {
    expect(readScanReport(report({ scanners: [{ key: GITHUB_ALERTS, version: "", ok: true }] }))).toBe(
      "one of its scanners cannot be read",
    );
  });

  it("refuses a report that names no repository or commit", () => {
    expect(readScanReport(report({ repo: "acme" }))).toBe("it names no repository");
    expect(readScanReport(report({ commit: "abc123" }))).toBe("it names no commit");
    expect(readScanReport({})).toBe("it is not a scan report");
  });

  it("reads an inventory, and counts what is no package", () => {
    const result = readInventory({
      v: 1,
      repo: REPO,
      commit: COMMIT_1,
      at: DAY_1,
      packages: [
        { ecosystem: "pip", name: "requests", version: "2.19.0", path: "requirements.txt", direct: true },
        { ecosystem: "deb", name: "openssl", version: "3.0.2", path: "Dockerfile", image: "ubuntu:22.04" },
        { ecosystem: "npm", name: "left pad", version: "1.0.0", path: "package.json" },
        "junk",
      ],
    });
    if (typeof result === "string") throw new Error(result);
    expect(result.skipped).toBe(2);
    expect(result.inventory.packages).toEqual([
      { ecosystem: "PyPI", name: "requests", version: "2.19.0", path: "requirements.txt", direct: true, image: null },
      { ecosystem: "deb", name: "openssl", version: "3.0.2", path: "Dockerfile", direct: null, image: "ubuntu:22.04" },
    ]);
  });
});

describe("a line of code kept as evidence", () => {
  const clean = (line: string) => cleanCodeLine(line, 400);

  it.each([
    ['const encryptionKey = "correcthorsebatterystaple";', 'const encryptionKey = "[redacted]";'],
    ["ENCRYPTION_KEY='correcthorsebatterystaple'", "ENCRYPTION_KEY='[redacted]'"],
    ['  "client_secret": "abc",', '  "client_secret": "[redacted]",'],
    ['db_password := "hunter"', 'db_password := "[redacted]"'],
    ['  Passwd: "x y z",', '  Passwd: "[redacted]",'],
    ['pwd = "letmein"', 'pwd = "[redacted]"'],
    ['authToken = `abcdef`', "authToken = `[redacted]`"],
    ['jwt_signature = "abc"', 'jwt_signature = "[redacted]"'],
    ['HMAC_SALT="pepper"', 'HMAC_SALT="[redacted]"'],
    ['seed: "twelve words of a wallet"', 'seed: "[redacted]"'],
    ['private_key = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC"', 'private_key = "[redacted]"'],
    ['cipherText = "U2FsdGVkX1"', 'cipherText = "[redacted]"'],
    ['credentials => "user:pass"', 'credentials => "[redacted]"'],
    ['headers["Authorization"] = "Basic dXNlcjpwYXNz"', 'headers["Authorization"] = "[redacted]"'],
    ['connect(password="hunter", user="me")', 'connect(password="[redacted]", user="")'],
    ['if (apikey === "letmein") {', 'if (apikey === "[redacted]") {'],
  ])("takes out a quoted value given to a name that reads like a secret: %s", (line, kept) => {
    expect(clean(line)).toBe(kept);
  });

  it.each([
    "const token = getToken();",
    'const monkey = "banana";',
    'const author = "Jane";',
    'const keyboard = "qwerty";',
    'exec("ls " + cmd);',
    'query = "SELECT * FROM users WHERE id = " + id',
    'password = ""',
  ])("keeps code and values that are not given to such a name: %s", (line) => {
    expect(clean(line)).toBe(line);
  });

  it.each([
    ['const db_password: string = "correct horse battery staple";', 'const db_password: string = "";'],
    ['password: str = "correct horse battery staple"', 'password: str = ""'],
    ['var apiKey string = "correct horse battery staple"', 'var apiKey string = ""'],
    ['let token: &str = "correct horse battery staple";', 'let token: &str = "";'],
    ['val secret: String = "correct horse battery staple"', 'val secret: String = ""'],
    ['user.setPassword("correct horse battery staple");', 'user.setPassword("");'],
    ['const login = new Credentials("admin", "correct horse battery staple");', 'const login = new Credentials("", "");'],
    ["private static final String DB_PASS = 'correct horse battery staple'; // the old one", "private static final String DB_PASS = '[redacted]'; // the old one"],
    ['#define DB_PASSWORD "correct horse battery staple"', '#define DB_PASSWORD ""'],
    ['# db_password: str = "correct horse battery staple"', '# db_password: str = ""'],
    ['exec("ls " + cmd); // the token is read later', 'exec("" + cmd); // the token is read later'],
    ['run("x") # password comes from the vault', 'run("") # password comes from the vault'],
    ['const privateKey = loadPem("correct horse battery staple");', 'const privateKey = loadPem("");'],
    ['PRIVATE_PEM = open("correct horse battery staple")', 'PRIVATE_PEM = open("")'],
    ['let pass: string = "correct horse battery staple";', 'let pass: string = "";'],
  ])("takes out every string on a line where a name reads like a secret's: %s", (line, kept) => {
    expect(clean(line)).toBe(kept);
    expect(clean(line)).not.toContain("horse");
  });

  it.each([
    'const hash = createHash("md5");',
    'query = "SELECT * FROM users WHERE id = " + id',
    'private readonly table = "orders";',
    'private static final String URL = "https://example.com";',
  ])("keeps the strings of a line that names no secret, or that is only private: %s", (line) => {
    expect(clean(line)).toBe(line);
  });

  // A quote character is not always a string's: read with its strings left aside, such a line hid
  // the name that follows the quote, and its value was kept.
  it.each([
    ['// user\'s password is "correct horse battery staple"', "// user'"],
    ['// the user\'s password isn\'t "correct horse battery staple"', "// the user''t \"\""],
    ["# 5\" screen: password is 'correct horse battery staple'", '# 5"'],
    ["fn f<'a>(password: &'a str) -> &'static str { \"correct horse battery staple\" }", "fn f<''a str) -> &'"],
  ])("takes out every string when a stray quote stands before the secret's name: %s", (line, kept) => {
    expect(clean(line)).toBe(kept);
    expect(clean(line)).not.toContain("horse");
    expect(clean(clean(line))).toBe(kept);
  });

  // A string often carries both the name and the value, and a short value is not shaped like a credential.
  it.each([
    ['conn = "Server=db;User=sa;Password=hunter2"', 'conn = ""'],
    ["dsn = 'host=db password=hunter2 dbname=app'", "dsn = ''"],
    ['log.info("token refreshed")', 'log.info("")'],
    [' * returns the "token" as "text"', ' * returns the "" as ""'],
  ])("takes out every string when the secret's name is inside one: %s", (line, kept) => {
    expect(clean(line)).toBe(kept);
    expect(clean(line)).not.toContain("hunter2");
  });

  // On such a line one string stays: the quoted name of a value already taken out.
  it.each([
    ['{"token": "abc", "note": "call me"}', '{"token": "[redacted]", "": ""}'],
    ['  "client_secret": "abc", // see "the docs"', '  "client_secret": "[redacted]", // see ""'],
    ['audit("my_password")', 'audit("")'],
    ['notes = ["api_key", "is set elsewhere"]', 'notes = ["", ""]'],
    // A name outside the strings as well: no string at all is kept, as before.
    ['tokens["live_token_x"] = "user-42"', 'tokens[""] = "[redacted]"'],
  ])("keeps no other string beside a secret's quoted name: %s", (line, kept) => {
    expect(clean(line)).toBe(kept);
    expect(clean(clean(line))).toBe(kept);
  });

  // What is read of a line is cut well past what is kept of it (2,000 characters and four times
  // the kept length). A name past that cut was never looked for, and an unquoted value has no
  // string to take out: nothing of such a line is kept, a sentence stands in its place.
  it("keeps nothing of a line too long to be read whole: a secret's name may stand past the cut", () => {
    const filler = "a=1;".repeat(1_000);
    const named = `note = "correct horse battery staple";${filler}password=x`;
    expect(named.length).toBeGreaterThan(400 * 4 + 2_000);
    expect(clean(named)).toBe(LINE_TOO_LONG);
    expect(clean(clean(named))).toBe(LINE_TOO_LONG);
    // No name anywhere on it, and a value taken out already: the same.
    expect(clean(`label = "open sesame";${filler}`)).toBe(LINE_TOO_LONG);
    expect(clean(`api_key = "abcdef";${filler}`)).toBe(LINE_TOO_LONG);
  });

  it("keeps no part of an unquoted value whose secret's name stands past the cut", () => {
    const line = `VALUE=correcthorsebatterystaple; ${"echo ok; ".repeat(400)}PASSWORD=$VALUE`;
    expect(line.length).toBeGreaterThan(400 * 4 + 2_000);
    expect(clean(line)).toBe(LINE_TOO_LONG);
    expect(clean(line)).not.toContain("correcthorse");
  });

  it("gives the sentence back as itself, whatever the length kept, and empty for what is not text", () => {
    expect(clean(LINE_TOO_LONG)).toBe(LINE_TOO_LONG);
    expect(cleanCodeLine(LINE_TOO_LONG, 10)).toBe(LINE_TOO_LONG);
    expect(cleanCodeLine("x".repeat(2_100), 10)).toBe(LINE_TOO_LONG);
    expect(cleanCodeLine(42, 400)).toBe("");
    expect(cleanCodeLine(null, 400)).toBe("");
  });

  it("reads and cleans a line just at the bound as before", () => {
    const head = 'label = "open sesame";';
    const line = `${head}${"b".repeat(400 * 4 + 2_000 - head.length)}`;
    expect(line.length).toBe(400 * 4 + 2_000);
    expect(clean(line)).toBe(line.slice(0, 400));
    expect(clean(clean(line))).toBe(clean(line));
    const secret = `password = "hunter2";${"b".repeat(400 * 4 + 2_000 - 21)}`;
    expect(secret.length).toBe(400 * 4 + 2_000);
    expect(clean(secret).startsWith('password = "[redacted]";bbb')).toBe(true);
    expect(clean(`${line}b`)).toBe(LINE_TOO_LONG);
  });

  it("reads a long line whole when it is within what is read, and keeps its strings when it names no secret", () => {
    const filler = "a=1;".repeat(800);
    const line = `label = "open sesame";${filler}`;
    expect(line.length).toBeLessThanOrEqual(400 * 4 + 2_000);
    expect(clean(line).startsWith('label = "open sesame";')).toBe(true);
    // The name is past what is kept and within what is read: found, so no string stays.
    expect(clean(`${line}password=x`).startsWith('label = "";')).toBe(true);
  });

  it("keeps a fix's command as written: it is the change to make, not evidence", () => {
    const from = 'FROM --platform="linux/amd64" debian:12-slim AS auth';
    expect(cleanCommand(from, 400)).toBe(from);
    expect(clean(from)).toBe('FROM --platform="" debian:12-slim AS auth');
    expect(cleanCommand('RUN echo "x" && export DB_PASSWORD="hunter"', 400)).toBe('RUN echo "x" && export DB_PASSWORD="[redacted]"');
  });

  it.each([
    'const db_password: string = "correct horse battery staple";',
    'const encryptionKey = "correcthorsebatterystaple";',
    'user.setPassword("a \\" b", \'c\');',
    'const label: string = "open',
    'const hash = createHash("md5");',
  ])("changes nothing on a line cleaned already: %s", (line) => {
    expect(clean(clean(line))).toBe(clean(line));
  });
});

describe("one look, merged into what is kept", () => {
  it("keeps one finding for one vulnerability in one place, whatever number of sources report it", () => {
    const byGitHub = lodash(
      { source: { key: GITHUB_ALERTS, ref: "Alert 12", url: "https://github.com/acme/shop/security/dependabot/12" } },
      { id: "CVE-2021-23337", aliases: [], versions: [], cvss: [] },
    );
    const result = mergeFindings([], pass([lodash(), byGitHub], { speaksFor: [OSV] }));
    expect(result.findings).toHaveLength(1);
    expect(result.fresh).toHaveLength(1);
    const finding = result.findings[0]!;
    expect(finding.id).toMatch(KEPT_FINDING_ID);
    expect(finding.id.startsWith(`${REPO_ID}-`)).toBe(true);
    expect(finding.sources.map((source) => source.key)).toEqual([OSV, GITHUB_ALERTS]);
    expect(finding.vulnerability).toMatchObject({ id: "CVE-2021-23337", aliases: ["GHSA-35jh-r3h4-6jhm"], versions: ["4.17.15"] });
    expect(finding.history).toEqual([{ at: DAY_1, kind: "found", text: "Found by OSV and GitHub alerts", by: null, url: null }]);
    expect(finding.state).toBe("new");
  });

  it("keeps a finding's id when its advisory gains a CVE id later", () => {
    const early = lodash({}, { id: "GHSA-35jh-r3h4-6jhm", aliases: [] });
    const first = kept([early]);
    expect(first[0]!.vulnerability?.cve).toBeNull();
    const second = mergeFindings(first, pass([lodash()], { at: DAY_2 }));
    expect(second.findings).toHaveLength(1);
    expect(second.fresh).toEqual([]);
    expect(second.findings[0]!.id).toBe(first[0]!.id);
    expect(second.findings[0]!.vulnerability?.cve).toBe("CVE-2021-23337");
  });

  it("keeps a CVE's EPSS score as the latest look gives it, and through a look that has none", () => {
    const first = kept([lodash({}, { epss: { score: 0.01, percentile: 0.6 } })]);
    expect(first[0]!.vulnerability?.epss).toEqual({ score: 0.01, percentile: 0.6 });

    // The data was gathered again: the score moved, with nobody touching the repository.
    const second = mergeFindings(first, pass([lodash({}, { epss: { score: 0.42, percentile: 0.97 } })], { at: DAY_2, speaksFor: [] }));
    expect(second.findings).toHaveLength(1);
    expect(second.findings[0]!.id).toBe(first[0]!.id);
    expect(second.findings[0]!.vulnerability?.epss).toEqual({ score: 0.42, percentile: 0.97 });

    // GitHub's alert for it says nothing of EPSS: the score stays.
    const byGitHub = lodash({ source: { key: GITHUB_ALERTS, ref: "Alert 12" } }, { id: "CVE-2021-23337", aliases: [], cvss: [] });
    const third = mergeFindings(second.findings, pass([byGitHub], { at: DAY_2, speaksFor: [GITHUB_ALERTS] }));
    expect(third.findings).toHaveLength(1);
    expect(third.findings[0]!.vulnerability?.epss).toEqual({ score: 0.42, percentile: 0.97 });

    // Two sources in one look, of which one has it.
    const both = kept([lodash(), lodash({ source: { key: "trivy" } }, { epss: { score: 0.3, percentile: 0.9 } })]);
    expect(both).toHaveLength(1);
    expect(both[0]!.vulnerability?.epss).toEqual({ score: 0.3, percentile: 0.9 });
  });

  it("makes one of two kept apart so far when a report shares an id with both", () => {
    const one = lodash({}, { id: "GHSA-35jh-r3h4-6jhm", aliases: [] });
    const other = lodash({ source: { key: "trivy" } }, { id: "CVE-2021-23337", aliases: [] });
    const result = mergeFindings([], pass([one, other, lodash()]));
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.sources.map((source) => source.key).sort()).toEqual([OSV, "trivy"]);
  });

  it("tells the same vulnerability in two files apart, and two vulnerabilities of one package", () => {
    const elsewhere = lodash({ place: { path: "apps/admin/package-lock.json" } });
    const another = lodash({}, { id: "CVE-2020-8203", aliases: ["GHSA-p6mc-m468-83gw"] });
    const findings = kept([lodash(), elsewhere, another]);
    expect(findings).toHaveLength(3);
    expect(new Set(findings.map((finding) => finding.id)).size).toBe(3);
    // One upgrade fixes every vulnerability of a package in a file, so one ticket covers them.
    expect(findings[0]!.fixKey).toBe(findings[2]!.fixKey);
    expect(findings[0]!.fixKey).not.toBe(findings[1]!.fixKey);
  });

  it("closes a finding only at the sources a look speaks for, and fixes it once none reports it", () => {
    const byGitHub = lodash({ source: { key: GITHUB_ALERTS, ref: "Alert 12" } });
    const first = kept([lodash(), byGitHub]);

    // The scan no longer sees it, and speaks for its own scanners only.
    const second = mergeFindings(first, pass([], { at: DAY_2, commit: COMMIT_2 }));
    expect(second.fixed).toEqual([]);
    expect(second.findings[0]!.state).toBe("new");
    expect(second.findings[0]!.sources.map((source) => [source.key, source.open])).toEqual([
      [OSV, false],
      [GITHUB_ALERTS, true],
    ]);

    // GitHub's alert is closed too.
    const third = mergeFindings(second.findings, pass([], { at: DAY_3, commit: null, scan: null, speaksFor: [GITHUB_ALERTS] }));
    expect(third.fixed).toHaveLength(1);
    const finding = third.findings[0]!;
    expect(finding.state).toBe("fixed");
    expect(finding.stateAt).toBe(DAY_3);
    expect(finding.fixed).toEqual({ at: DAY_3, commit: null, scan: null });
    expect(finding.history.at(-1)).toMatchObject({ kind: "fixed", text: "No source reports it any more" });
  });

  it("keeps the line a scan found when a look that names only the file sees the finding too", () => {
    const first = kept([lodash()]);
    const byGitHub = lodash({ place: { path: "package-lock.json" }, source: { key: GITHUB_ALERTS, ref: "Alert 12" } });
    const second = mergeFindings(first, pass([byGitHub], { at: DAY_2, commit: null, scan: null, speaksFor: [GITHUB_ALERTS] }));
    expect(second.findings[0]!.places).toEqual(first[0]!.places);
    expect(second.findings[0]!.sources.map((source) => [source.key, source.open])).toEqual([
      [OSV, true],
      [GITHUB_ALERTS, true],
    ]);
  });

  it("closes nothing when a look speaks for nobody, as the match of kept packages does", () => {
    const first = kept([lodash()]);
    const newlyPublished = lodash({}, { id: "CVE-2026-0001", aliases: [] });
    const result = mergeFindings(first, pass([newlyPublished], { at: DAY_2, commit: COMMIT_1, scan: "ba9876543210", speaksFor: [] }));
    expect(result.fresh).toHaveLength(1);
    expect(result.fixed).toEqual([]);
    expect(result.findings.map((finding) => finding.state)).toEqual(["new", "new"]);
    expect(result.findings[0]!.sources[0]!.open).toBe(true);
  });

  it("does not close what a scanner that did not end well reported", () => {
    const first = kept([lodash(), codeFinding()]);
    const result = mergeFindings(first, pass([lodash()], { at: DAY_2, speaksFor: [OSV] }));
    expect(result.fixed).toEqual([]);
    expect(result.findings.every((finding) => finding.state === "new")).toBe(true);
  });

  it("opens a fixed finding as new when it is seen again, under the id it had", () => {
    const first = kept([lodash()]);
    const ticketed = withTicket(
      first[0]!,
      { id: "t1", key: "ENG-1", url: "https://linear.app/acme/issue/ENG-1", at: DAY_1, by: "ada", started: false },
      Date.parse(DAY_1),
    );
    if (typeof ticketed === "string") throw new Error(ticketed);
    const gone = mergeFindings([ticketed], pass([], { at: DAY_2, commit: COMMIT_2 }));
    expect(gone.findings[0]!.state).toBe("fixed");

    const back = mergeFindings(gone.findings, pass([lodash()], { at: DAY_3 }));
    expect(back.back).toHaveLength(1);
    expect(back.fresh).toEqual([]);
    const finding = back.findings[0]!;
    expect(finding.id).toBe(first[0]!.id);
    expect(finding).toMatchObject({ state: "new", openedAt: DAY_3, ticket: null, fixed: null });
    expect(finding.first.at).toBe(DAY_1);
    expect(finding.history.map((event) => event.kind)).toEqual(["found", "ticket", "fixed", "reopened"]);
    expect(finding.history.at(-1)?.text).toBe("Seen again by the scan of 1111111");
  });

  it("leaves what a person decided alone: a dismissed finding stays dismissed, seen or not", () => {
    const first = kept([codeFinding()]);
    const dismissed = moveByPerson(first[0]!, { state: "dismissed", reason: "The id is a number by then." }, "ada", Date.parse(DAY_1));
    if (typeof dismissed === "string") throw new Error(dismissed);
    const seen = mergeFindings([dismissed], pass([codeFinding()], { at: DAY_2 }));
    expect(seen.findings[0]!.state).toBe("dismissed");
    const gone = mergeFindings(seen.findings, pass([], { at: DAY_3 }));
    expect(gone.fixed).toEqual([]);
    expect(gone.findings[0]!.state).toBe("dismissed");
  });

  it("fixes an accepted finding that is gone", () => {
    const first = kept([lodash()]);
    const accepted = moveByPerson(first[0]!, { state: "accepted", until: "2026-06-01", reason: "Not reachable." }, "ada", Date.parse(DAY_1));
    if (typeof accepted === "string") throw new Error(accepted);
    const gone = mergeFindings([accepted], pass([], { at: DAY_2 }));
    expect(gone.findings[0]).toMatchObject({ state: "fixed", accepted: null });
  });

  it("keeps a finding the same when its line moves, and tells two hits of one rule in one file apart", () => {
    const first = kept([codeFinding()]);
    const moved = codeFinding({ place: { path: "src/orders.ts", line: 55, commit: COMMIT_2 } });
    const second = mergeFindings(first, pass([moved, codeFinding({ anchor: "h:77aa" })], { at: DAY_2, commit: COMMIT_2 }));
    expect(second.findings).toHaveLength(2);
    expect(second.fresh).toHaveLength(1);
    expect(second.findings[0]!.id).toBe(first[0]!.id);
    expect(second.findings[0]!.places[0]).toMatchObject({ line: 55, commit: COMMIT_2 });
  });

  it("keeps one finding for one secret wherever it is, with every place", () => {
    const paths = Array.from({ length: 11 }, (_, index) => `deploy/env-${index}.txt`);
    const findings = kept(paths.map((path) => leakedKey(path)));
    expect(findings).toHaveLength(1);
    expect(findings[0]!.places).toHaveLength(SECURITY_LIMITS.evidence);
    expect(findings[0]!.morePlaces).toBe(3);
    expect(findings[0]!.places.every((place) => place.lines === null && place.note === null)).toBe(true);
    // Another secret of the same kind is another finding.
    const other = leakedKey("deploy/env-0.txt", { anchor: secretHash("ab".repeat(32), "another value") });
    expect(kept([leakedKey("deploy/env-0.txt"), other])).toHaveLength(2);
  });

  it("hashes a secret with the salt, so the hash says nothing of the value", () => {
    const hash = secretHash("ab".repeat(32), "hunter2");
    expect(hash).toMatch(/^[0-9a-f]{32}$/);
    expect(secretHash("cd".repeat(32), "hunter2")).not.toBe(hash);
    expect(identityOf(identifiedReport(read(leakedKey("a.txt")))).scope).toBe(identityOf(identifiedReport(read(leakedKey("b/c.txt")))).scope);
  });

  it("keeps the most pressing when there are too many, and counts the rest", () => {
    const many = Array.from({ length: 6 }, (_, index) =>
      codeFinding({ anchor: `h:${index}`, severity: index < 2 ? "critical" : "low", title: `Finding ${index}` }),
    );
    const result = mergeFindings([], pass(many), { maxFindings: 3 });
    expect(result.findings).toHaveLength(3);
    expect(result.leftOut).toBe(3);
    expect(result.findings.filter((finding) => finding.severity === "critical")).toHaveLength(2);
    expect(result.fresh).toHaveLength(3);
  });

  it("cuts what is kept to a weight: the lines of code first, then the least pressing findings", () => {
    const many = Array.from({ length: 8 }, (_, index) =>
      codeFinding({ anchor: `h:${index}`, severity: index === 0 ? "critical" : "low", title: `Finding ${index}` }),
    );
    const findings = kept(many);
    const weight = Buffer.byteLength(JSON.stringify(findings));
    expect(fitFindings(findings, weight + 10)).toEqual({ findings, cut: 0 });

    const withoutLines = fitFindings(findings, weight - 200);
    expect(withoutLines.cut).toBe(0);
    expect(withoutLines.findings).toHaveLength(8);
    expect(withoutLines.findings.every((finding) => finding.places.every((place) => place.lines === null))).toBe(true);

    const few = fitFindings(findings, Math.floor(weight / 3));
    expect(few.findings.length).toBeLessThan(8);
    expect(few.cut).toBe(8 - few.findings.length);
    expect(few.findings[0]!.severity).toBe("critical");
    expect(Buffer.byteLength(JSON.stringify(few.findings))).toBeLessThanOrEqual(Math.floor(weight / 3));
  });

  it("drops a fixed finding once it has been fixed for 90 days", () => {
    const first = kept([codeFinding()]);
    const gone = mergeFindings(first, pass([], { at: DAY_2 }));
    expect(gone.findings).toHaveLength(1);
    const later = mergeFindings(gone.findings, pass([], { at: "2026-07-01T06:00:00.000Z" }));
    expect(later.findings).toEqual([]);
  });

  it("says what a pull request would bring in: what is not open already", () => {
    const first = kept([lodash(), codeFinding()]);
    const fixed = mergeFindings(first, pass([lodash()], { at: DAY_2 })).findings;
    const brought = notKeptOpen(fixed, [lodash(), codeFinding(), leakedKey("x.txt")].map(read));
    // The package is open already; the code finding was fixed and would be back; the secret is new.
    expect(brought.map((finding) => finding.kind).sort()).toEqual(["code", "secret"]);
  });
});

describe("a finding's states", () => {
  const finding = () => kept([lodash()])[0]!;
  const at = Date.parse(DAY_1);

  it("accepts a risk through its last day, and is open again the day after", () => {
    const accepted = moveByPerson(finding(), { state: "accepted", until: "2026-03-03", reason: "Behind the VPN." }, "ada", at);
    if (typeof accepted === "string") throw new Error(accepted);
    expect(accepted.state).toBe("accepted");
    expect(stateNow(accepted, Date.parse("2026-03-03T23:59:59Z"))).toBe("accepted");
    expect(stateNow(accepted, Date.parse("2026-03-04T00:00:00Z"))).toBe("new");
    const row = toRow(accepted, Date.parse("2026-03-04T00:00:01Z"));
    expect(row).toMatchObject({ state: "new", acceptedUntil: null, stateAt: "2026-03-04T00:00:00.000Z" });
  });

  it("refuses in the contract's own words", () => {
    const one = finding();
    expect(moveByPerson(one, { state: "new" }, "ada", at)).toBe(SECURITY_SAID.notSetAside);
    const dismissed = moveByPerson(one, { state: "dismissed", reason: "A test fixture." }, "ada", at);
    if (typeof dismissed === "string") throw new Error(dismissed);
    expect(moveByPerson(dismissed, { state: "accepted", until: "2026-04-01", reason: "x" }, "ada", at)).toBe(SECURITY_SAID.notOpen);
    const ticket = { id: "t1", key: "ENG-1", url: "https://linear.app/acme/issue/ENG-1", at: DAY_1, by: "ada", started: true };
    expect(withTicket(dismissed, ticket, at)).toBe(SECURITY_SAID.notOpen);
    const ticketed = withTicket(one, ticket, at);
    if (typeof ticketed === "string") throw new Error(ticketed);
    expect(ticketed.state).toBe("ticket");
    expect(withTicket(ticketed, ticket, at)).toBe(SECURITY_SAID.hasTicket);
    const back = moveByPerson(dismissed, { state: "new" }, "ada", at);
    if (typeof back === "string") throw new Error(back);
    expect(back).toMatchObject({ state: "new", dismissed: null });
  });

  it("is fixing while its pull request is open, and back with its ticket when that is closed unmerged", () => {
    const ticketed = withTicket(
      finding(),
      { id: "t1", key: "ENG-1", url: "https://linear.app/acme/issue/ENG-1", at: DAY_1, by: null, started: true },
      at,
    );
    if (typeof ticketed === "string") throw new Error(ticketed);
    const pull = { repo: REPO, number: 7, url: "https://github.com/acme/shop/pull/7", state: "open" as const, at: DAY_2 };
    const fixing = withPull(ticketed, pull);
    expect(fixing.state).toBe("fixing");
    expect(withPull(fixing, pull)).toBe(fixing);
    const merged = pullEnded(fixing, "merged", Date.parse(DAY_3));
    // Merged is not fixed: only a look that no longer sees it says so.
    expect(merged.state).toBe("fixing");
    expect(merged.pull?.state).toBe("merged");
    const closed = pullEnded(fixing, "closed", Date.parse(DAY_3));
    expect(closed.state).toBe("ticket");
    expect(closed.history.at(-1)?.text).toBe("Pull request #7 was closed without being merged");
  });

  it("counts what is open by severity and by kind, and says when the count goes stale", () => {
    const findings = kept([lodash({}, { exploited: { since: "2024-05-01", ransomware: true } }), codeFinding(), leakedKey("a.txt")]);
    const accepted = moveByPerson(findings[1]!, { state: "accepted", until: "2026-03-10", reason: "Later." }, "ada", at);
    if (typeof accepted === "string") throw new Error(accepted);
    const counts = countFindings([findings[0]!, accepted, findings[2]!], at);
    expect(counts.open).toEqual({ critical: 0, high: 2, medium: 0, low: 0, info: 0 });
    expect(counts.kinds).toEqual({ dependency: 1, code: 0, secret: 1, image: 0, workflow: 0 });
    expect(counts).toMatchObject({ exploited: 1, accepted: 1, dismissed: 0, fixed: 0, staleFrom: "2026-03-11T00:00:00.000Z" });
    expect(urgentCount(counts)).toBe(2);
    // Counted after the acceptance ran out, it is open again.
    expect(countFindings([accepted], Date.parse("2026-03-11T00:00:00Z")).open.medium).toBe(1);
  });

  it("takes exactly what the contract's check lets through", () => {
    const checked = checkFindingState({ state: "accepted", until: "2026-03-02", reason: " Until the upgrade. " }, "2026-03-02");
    if (!checked.ok) throw new Error(checked.why);
    const accepted = moveByPerson(finding(), checked.value, "ada", at);
    if (typeof accepted === "string") throw new Error(accepted);
    expect(accepted.accepted).toEqual({ until: "2026-03-02", reason: "Until the upgrade.", by: "ada", at: DAY_1 });
    expect(isFindingDetail(toDetail(accepted, at, MAY))).toBe(true);
  });
});

describe("what is kept, shown through the web app's contract", () => {
  it("shows a vulnerability with its CVE, its other names, its score and where it is", () => {
    const finding = kept([lodash({}, { exploited: { since: "2024-05-01" } })])[0]!;
    const row = toRow(finding, NOW);
    expect(isFindingRow(row)).toBe(true);
    expect(row).toMatchObject({
      cve: "CVE-2021-23337",
      names: ["GHSA-35jh-r3h4-6jhm", "CWE-94"],
      score: 7.2,
      severity: "high",
      exploited: true,
      package: { ecosystem: "npm", name: "lodash", found: "4.17.15", fixed: "4.17.21" },
      repo: REPO,
      place: { path: "package-lock.json", line: 812, url: `https://github.com/acme/shop/blob/${COMMIT_1}/package-lock.json#L812` },
      sources: [{ key: OSV, name: "OSV" }],
      firstSeenAt: DAY_1,
      ticket: null,
      pull: null,
    });
    const detail = toDetail(finding, NOW, MAY);
    expect(isFindingDetail(detail)).toBe(true);
    expect(detail).toMatchObject({
      vector: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H",
      commit: "1111111",
      fix: [{ text: "Upgrade lodash to 4.17.21 or later in package-lock.json.", command: null }],
      reports: [{ source: { key: OSV, name: "OSV" }, ref: "GHSA-35jh-r3h4-6jhm", url: "https://osv.dev/vulnerability/GHSA-35jh-r3h4-6jhm", at: DAY_1 }],
      links: [{ label: "nvd.nist.gov", url: "https://nvd.nist.gov/vuln/detail/CVE-2021-23337" }],
      decision: null,
      can: { ticket: true, start: true, accept: true, dismiss: true, reopen: false, whyNot: null },
    });
    expect(detail.evidence[0]).toMatchObject({ note: "lodash 4.17.15 is locked here.", lines: null });
  });

  it("shows where a finding's ticket stands, in a status the contract reads or in none", () => {
    const ticket = { id: "t1", key: "ENG-1", url: "https://linear.app/acme/issue/ENG-1", at: DAY_1, by: "ada", started: true };
    const ticketed = withTicket(kept([lodash()])[0]!, ticket, Date.parse(DAY_2));
    if (typeof ticketed === "string") throw new Error(ticketed);
    expect(toRow(ticketed, NOW).ticket).toEqual({ key: "ENG-1", url: ticket.url, status: null, sent: true });
    expect(toRow(ticketed, NOW, "agent_working").ticket).toEqual({ key: "ENG-1", url: ticket.url, status: "agent_working", sent: true });
    // Only made, and nothing known of it: not sent. Known to Autopilot: sent, however it was started.
    const made = withTicket(kept([lodash()])[0]!, { ...ticket, started: false }, Date.parse(DAY_2));
    if (typeof made === "string") throw new Error(made);
    expect(toRow(made, NOW).ticket).toEqual({ key: "ENG-1", url: ticket.url, status: null, sent: false });
    expect(toRow(made, NOW, "queued").ticket).toEqual({ key: "ENG-1", url: ticket.url, status: "queued", sent: true });
    // Whichever of Autopilot's statuses a caller passes, the answer reads: one the contract's
    // check does not know yet goes out as no status, never as a field that fails the whole list.
    for (const status of STATUS_ORDER) {
      const row = toRow(ticketed, NOW, status);
      expect(isFindingRow(row), status).toBe(true);
      expect([status, null], status).toContain(row.ticket?.status);
      expect(isFindingDetail(toDetail(ticketed, NOW, MAY, status)), status).toBe(true);
    }
    expect(toRow(ticketed, NOW, "no such status" as never).ticket?.status).toBeNull();
  });

  it("shows the EPSS score of a CVE that has one, and leaves it out of a finding that has none", () => {
    const scored = kept([lodash({}, { epss: { score: 0.0123, percentile: 0.851 } })])[0]!;
    const row = toRow(scored, NOW);
    expect(row.epss).toEqual({ probability: 0.0123, percentile: 0.851 });
    expect(isFindingRow(row)).toBe(true);
    const detail = toDetail(scored, NOW, MAY);
    expect(detail.epss).toEqual({ probability: 0.0123, percentile: 0.851 });
    expect(isFindingDetail(detail)).toBe(true);
    // The two ends of the scale are scores as well.
    expect(toRow(kept([lodash({}, { epss: { score: 0, percentile: 0 } })])[0]!, NOW).epss).toEqual({ probability: 0, percentile: 0 });
    expect(toRow(kept([lodash({}, { epss: { score: 1, percentile: 1 } })])[0]!, NOW).epss).toEqual({ probability: 1, percentile: 1 });

    // FIRST has none for it: the field is not there at all, null least of all.
    const unscored = toRow(kept([lodash()])[0]!, NOW);
    expect("epss" in unscored).toBe(false);
    expect(JSON.stringify(unscored)).not.toContain("epss");
    expect(isFindingRow(unscored)).toBe(true);
    // The score is a CVE's: an advisory without a CVE id has none, nor has a rule's finding.
    const advisory = lodash({}, { id: "GHSA-35jh-r3h4-6jhm", aliases: [], epss: { score: 0.5, percentile: 0.5 } });
    expect("epss" in toRow(kept([advisory])[0]!, NOW)).toBe(false);
    expect("epss" in toRow(kept([codeFinding()])[0]!, NOW)).toBe(false);

    // What is kept is not shown as it is: half a score, or one off the scale, is left out and the finding still reads.
    for (const bad of [{ score: 12, percentile: 0.5 }, { score: 0.5 }, { score: 0.5, percentile: Number.NaN }, "0.5"]) {
      const off = structuredClone(scored);
      (off.vulnerability as unknown as { epss: unknown }).epss = bad;
      const shown = toRow(off, NOW);
      expect("epss" in shown, JSON.stringify(bad)).toBe(false);
      expect(isFindingRow(shown)).toBe(true);
    }
  });

  it("never shows a secret's lines, and says how many places are not listed", () => {
    const finding = kept(Array.from({ length: 10 }, (_, index) => leakedKey(`env/${index}.txt`)))[0]!;
    const detail = toDetail(finding, NOW, MAY);
    expect(isFindingDetail(detail)).toBe(true);
    expect(detail.evidence).toHaveLength(8);
    expect(detail.evidence.every((seen) => seen.lines === null)).toBe(true);
    expect(detail.evidence.at(-1)?.note).toBe("2 more places are not listed.");
    expect(detail.summary).toBe("AWS access key is in the repository. Its value is not kept and not shown here.");
    expect(detail.fix).toHaveLength(3);
    expect(detail.names).toEqual(["aws-access-token"]);
    expect(detail.exploited).toBeNull();
  });

  it("shows code with its lines", () => {
    const detail = toDetail(kept([codeFinding()])[0]!, NOW, { act: false, start: false, whyNot: "Only an approver or an admin can act on a finding." });
    expect(isFindingDetail(detail)).toBe(true);
    expect(detail.evidence[0]?.lines).toHaveLength(2);
    expect(detail.names).toEqual(["javascript.sql-injection", "CWE-89"]);
    expect(detail.can).toEqual({
      ticket: false,
      start: false,
      accept: false,
      dismiss: false,
      reopen: false,
      whyNot: "Only an approver or an admin can act on a finding.",
    });
  });

  it("gives an answer that reads, whatever is kept", () => {
    const finding = kept([codeFinding()])[0]!;
    const long = "x".repeat(5_000);
    const off: KeptFinding = {
      ...finding,
      title: `  ${long}`,
      detail: long,
      why: "   ",
      rule: { id: long, name: long, url: "javascript:alert(1)", cwes: [long, "CWE-1"] },
      places: [
        { path: "src/a file.ts", line: 0, commit: "not a commit", note: long, lines: [{ n: 1, text: long, hit: true }] },
        { path: "", line: 3, commit: null, note: null, lines: null },
      ],
      sources: [
        { key: "Not A Key", ref: long, url: "http://plain.example", firstAt: "never", lastAt: DAY_1, open: true },
        { key: "opengrep", ref: long, url: "https://example.com/a b", firstAt: DAY_1, lastAt: DAY_1, open: true },
      ],
      ticket: { id: "t", key: "ENG-9", url: "ftp://tracker/9", at: DAY_1, by: null, started: false },
      pull: { repo: "not a repo", number: 3, url: "https://github.com/acme/shop/pull/3", state: "open", at: DAY_1 },
      fix: { steps: [{ text: long, command: long }, { text: " ", command: null }], by: "claude" },
      history: [
        { at: DAY_1, kind: "found", text: long, by: long, url: "http://plain.example" },
        { at: "never", kind: "fixed", text: "x", by: null, url: null },
      ],
      first: { at: "never", commit: null, scan: null },
    };
    const detail = toDetail(off, NOW, MAY);
    expect(isFindingDetail(detail)).toBe(true);
    expect(detail.title).toHaveLength(SECURITY_LIMITS.title);
    expect(detail.why).toBeNull();
    expect(detail.ticket).toBeNull();
    expect(detail.pull).toBeNull();
    expect(detail.evidence).toHaveLength(1);
    expect(detail.evidence[0]).toMatchObject({ place: { path: "src/a file.ts", line: null, url: null } });
    expect(detail.reports).toEqual([{ source: { key: "opengrep", name: "Opengrep" }, ref: `${"x".repeat(79)}…`, url: null, at: DAY_1 }]);
    expect(detail.history).toHaveLength(1);
    expect(detail.links).toEqual([]);
    expect(detail.fix).toHaveLength(1);
  });

  it("escapes a path in its link", () => {
    const finding = kept([codeFinding({ place: { path: "src/it's a #file?.ts", line: 2, commit: COMMIT_1 } })])[0]!;
    expect(toRow(finding, NOW).place?.url).toBe(`https://github.com/acme/shop/blob/${COMMIT_1}/src/it%27s%20a%20%23file%3F.ts#L2`);
  });

  it("lists every repository's findings most urgent first, with totals counted before the cut", () => {
    const findings = kept([lodash(), codeFinding(), leakedKey("a.txt")]);
    const data = toFindingsData(findings, { now: NOW, lastScanAt: DAY_1, trend: [] });
    expect(isFindingsData(data)).toBe(true);
    expect(data.findings.map((row) => row.kind)).toEqual(["dependency", "secret", "code"]);
    expect(data.totals.open).toEqual({ critical: 0, high: 2, medium: 1, low: 0, info: 0 });
    expect(data.more).toBe(false);
  });

  const repository: SeenRepository = {
    id: REPO_ID,
    owner: "acme",
    name: "shop",
    fullName: REPO,
    defaultBranch: "main",
    private: true,
    archived: false,
    installationId: 9,
    language: "TypeScript",
    pushedAt: DAY_1,
  };
  const scan: KeptScan = {
    runId: "0123456789ab",
    trigger: "schedule",
    by: null,
    commit: COMMIT_1,
    startedAt: DAY_1,
    endedAt: "2026-03-02T06:04:00.000Z",
    ok: true,
    detail: null,
    looked: ["workflow", "dependency"],
    data: "20260302T050000Z",
  };

  it("shows a repository that was never scanned, one that was, and one being scanned", () => {
    const daily = { schedule: { every: "day" as const, hour: 6, weekday: 1 }, onPull: false };
    const never = toRepo(repository, undefined, daily, NOW);
    expect(isSecurityRepo(never)).toBe(true);
    expect(never).toMatchObject({ fullName: REPO, url: "https://github.com/acme/shop", branch: "main", lastScan: null, scanning: null, open: null });
    expect(never?.nextScanAt).toBe("2026-03-05T06:00:00.000Z");

    const counts = countFindings(kept([lodash(), codeFinding()]), NOW);
    const going: KeptScan = { ...scan, runId: "ba9876543210", trigger: "person", by: "ada", startedAt: "2026-03-04T11:50:00.000Z", endedAt: null, ok: null };
    const shown = toRepo(repository, { repo: REPO, counts, lastScan: scan, going, inventory: null }, { ...daily, schedule: { ...daily.schedule, every: "off" } }, NOW);
    expect(isSecurityRepo(shown)).toBe(true);
    expect(shown).toMatchObject({
      lastScan: { at: "2026-03-02T06:04:00.000Z", commit: "1111111", ok: true, detail: null, looked: ["dependency", "workflow"], trigger: "schedule", by: null },
      scanning: { since: "2026-03-04T11:50:00.000Z", trigger: "person", by: "ada" },
      nextScanAt: null,
      open: { kinds: { dependency: 1, code: 1, secret: 0, image: 0, workflow: 0 }, severities: { critical: 0, high: 1, medium: 1, low: 0, info: 0 } },
    });
    // A scan that never reported is lost after a while, and the repository can be scanned again.
    expect(isGoing(going, NOW)).toBe(true);
    expect(isGoing(going, NOW + 60 * 60_000)).toBe(false);
    expect(isGoing(scan, NOW)).toBe(false);
    expect(toRepo({ ...repository, fullName: "no name" }, undefined, daily, NOW)).toBeNull();
  });

  it("shows the settings with every source, and a repository's own by the name it has now", () => {
    const settings = {
      ...defaultSettings(),
      each: [
        { repoId: REPO_ID, repo: "acme/old-name", schedule: { every: "week" as const, hour: 3, weekday: 0 }, onPull: true },
        { repoId: 1, repo: "acme/gone", schedule: { every: "day" as const, hour: 3, weekday: 0 }, onPull: false },
      ],
      sources: { zizmor: false },
      changedBy: "ada",
      changedAt: DAY_1,
    };
    const data = toSettingsData(settings, [repository], { now: NOW, canSave: true, whyNot: null, notes: { [GITHUB_ALERTS]: "Dependabot alerts are off in 1 repository." } });
    expect(isSecuritySettingsData(data)).toBe(true);
    expect(data.each).toEqual([{ repo: REPO, schedule: { every: "week", hour: 3, weekday: 0 }, onPull: true }]);
    expect(data.when).toEqual({ schedule: { every: "day", hour: 6, weekday: 1 }, onPull: true });
    expect(data.sources.map((source) => source.key)).toEqual(SECURITY_SOURCES.map((source) => source.key));
    expect(data.sources.find((source) => source.key === "zizmor")?.on).toBe(false);
    expect(data.sources.find((source) => source.key === GITHUB_ALERTS)?.note).toBe("Dependabot alerts are off in 1 repository.");
    expect(data.repos).toEqual([REPO]);
    expect(isSecuritySettingsData(toSettingsData(defaultSettings(), [], { now: NOW, canSave: false, whyNot: null }))).toBe(true);
  });
});

describe("the sources", () => {
  it("names each once, within what Settings shows", () => {
    const keys = SECURITY_SOURCES.map((source) => source.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const source of SECURITY_SOURCES) {
      expect(source.key).toMatch(SOURCE_KEY);
      expect(source.name.length).toBeLessThanOrEqual(SECURITY_LIMITS.name);
      expect(source.what.length).toBeLessThanOrEqual(SECURITY_LIMITS.step);
    }
    expect(keys).toContain(OSV);
    expect(keys).toContain(GITHUB_ALERTS);
  });

  it("is on unless a person turned it off", () => {
    expect(sourceIsOn({}, "trivy")).toBe(true);
    expect(sourceIsOn({ trivy: false }, "trivy")).toBe(false);
    expect(sourceIsOn({}, "one-not-listed")).toBe(true);
  });
});

describe("the settings as kept", () => {
  const repositories = [
    { id: REPO_ID, fullName: REPO },
    { id: 12, fullName: "acme/Docs" },
  ];

  it("is the contract's defaults while nothing is kept, and reads past a part that is off", () => {
    expect(readKeptSettings(null)).toEqual(defaultSettings());
    // The default: every day at 06:00 UTC, and each pull request Autopilot opens, from the first day.
    expect(defaultSettings()).toMatchObject({ when: { schedule: { every: "day", hour: 6 }, onPull: true }, autoTicket: { on: false }, each: [] });
    expect(anyScheduled(defaultSettings())).toBe(true);
    const settings = readKeptSettings({
      v: 1,
      when: { schedule: { every: "hourly", hour: 6, weekday: 1 }, onPull: true },
      each: [
        { repoId: REPO_ID, repo: REPO, schedule: { every: "day", hour: 4, weekday: 0 }, onPull: true },
        { repoId: -1, repo: REPO, schedule: { every: "day", hour: 4, weekday: 0 }, onPull: true },
      ],
      autoTicket: { on: true },
      sources: { trivy: false, "Bad Key": true, epss: "no" },
      changedBy: "ada",
      changedAt: DAY_1,
    });
    expect(settings.when).toEqual(defaultSettings().when);
    expect(settings.each).toHaveLength(1);
    expect(settings.autoTicket.on).toBe(true);
    expect(settings.sources).toEqual({ trivy: false });
    expect(whenFor(settings, REPO_ID)).toEqual({ schedule: { every: "day", hour: 4, weekday: 0 }, onPull: true });
    expect(whenFor(settings, 12)).toEqual(settings.when);
  });

  it("saves what the contract's check lets through, each repository by its number", () => {
    const checked = checkSecuritySettings({
      when: { schedule: { every: "day", hour: 5, weekday: 1 }, onPull: true },
      each: [{ repo: "ACME/docs", schedule: { every: "off", hour: 5, weekday: 1 }, onPull: false }],
      autoTicket: { on: true },
      sources: [
        { key: "trivy", on: false },
        { key: "not-a-source", on: false },
      ],
    });
    if (!checked.ok) throw new Error(checked.why);
    const before = { ...defaultSettings(), sources: { zizmor: false } };
    const saved = savedSettings(before, checked.value, repositories, "ada", DAY_1);
    if (typeof saved === "string") throw new Error(saved);
    expect(saved).toEqual({
      v: 1,
      when: { schedule: { every: "day", hour: 5, weekday: 1 }, onPull: true },
      each: [{ repoId: 12, repo: "acme/Docs", schedule: { every: "off", hour: 5, weekday: 1 }, onPull: false }],
      autoTicket: { on: true },
      sources: { zizmor: false, trivy: false },
      changedBy: "ada",
      changedAt: DAY_1,
    });
    expect(readKeptSettings(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    const unknown = { ...checked.value, each: [{ ...checked.value.each[0]!, repo: "acme/elsewhere" }] };
    expect(savedSettings(before, unknown, repositories, "ada", DAY_1)).toBe(SECURITY_SAID.noRepo);
  });

  it("knows when a schedule scans next", () => {
    const at = (text: string) => Date.parse(text);
    const iso = (time: number | null) => (time === null ? null : new Date(time).toISOString());
    const daily = { every: "day" as const, hour: 6, weekday: 1 };
    expect(iso(nextScan(daily, at("2026-03-04T05:59:00Z")))).toBe("2026-03-04T06:00:00.000Z");
    expect(iso(nextScan(daily, at("2026-03-04T06:00:00Z")))).toBe("2026-03-05T06:00:00.000Z");
    // 2026-03-04 is a Wednesday. Sunday is 0.
    const sundays = { every: "week" as const, hour: 2, weekday: 0 };
    expect(iso(nextScan(sundays, at("2026-03-04T12:00:00Z")))).toBe("2026-03-08T02:00:00.000Z");
    expect(iso(nextScan(sundays, at("2026-03-08T02:00:00Z")))).toBe("2026-03-15T02:00:00.000Z");
    expect(iso(nextScan({ every: "week", hour: 13, weekday: 3 }, at("2026-03-04T12:00:00Z")))).toBe("2026-03-04T13:00:00.000Z");
    expect(nextScan({ every: "off", hour: 6, weekday: 1 }, at("2026-03-04T12:00:00Z"))).toBeNull();

    // Turned on at three, a daily scan at six runs at six, and once.
    const since = at("2026-03-04T15:00:00Z");
    expect(scanIsDue(daily, since, at("2026-03-04T23:00:00Z"))).toBe(false);
    expect(scanIsDue(daily, since, at("2026-03-05T06:00:30Z"))).toBe(true);
    expect(scanIsDue(daily, at("2026-03-05T06:00:30Z"), at("2026-03-05T09:00:00Z"))).toBe(false);
    expect(scanIsDue({ ...daily, every: "off" }, since, at("2027-01-01T00:00:00Z"))).toBe(false);
  });
});

describe("the vulnerability data and the tasks' words", () => {
  const manifest = (over: Record<string, unknown> = {}) => ({
    v: 1,
    version: "20260302T050000Z",
    builtAt: "2026-03-02T05:00:00Z",
    runId: "0123456789ab",
    sources: [
      { name: "osv", ok: true, at: "2026-03-02T04:00:00Z", records: 250_000, note: "" },
      { name: "cisa-kev", ok: false, at: null, records: 0, note: "The list could not be reached." },
    ],
    pieces: [
      { name: "osv/npm.zip", ecosystem: "npm", bytes: 120_000_000, sha256: "a".repeat(64), at: "2026-03-02T05:00:00Z" },
      { name: CVE_INDEX, ecosystem: null, bytes: 9_000_000, sha256: "b".repeat(64), at: "2026-03-02T05:00:00Z" },
    ],
    ...over,
  });

  it("reads a manifest, and refuses one that is off", () => {
    const read = readDataManifest(manifest());
    if (typeof read === "string") throw new Error(read);
    expect(read.pieces.map((piece) => piece.name)).toEqual(["osv/npm.zip", CVE_INDEX]);
    expect(read.sources[1]).toMatchObject({ name: "cisa-kev", ok: false });
    expect(readDataManifest(manifest({ version: "today" }))).toBe("it has no version");
    expect(readDataManifest(manifest({ pieces: [{ name: "../settings.json", bytes: 1, sha256: "a".repeat(64), at: DAY_1 }] }))).toBe(
      "one of its pieces cannot be read",
    );
    expect(readDataManifest(manifest({ sources: [{ name: "somewhere-else", ok: true }] }))).toBe("one of its sources cannot be read");
  });

  it("names the pieces and where everything is kept", () => {
    expect(osvPieceName("GitHub Actions")).toBe("osv/github-actions.zip");
    expect(osvPieceName("Alpine:v3.18")).toMatch(PIECE_NAME);
    expect(dataVersion(Date.parse("2026-03-02T05:00:00Z"))).toBe("20260302T050000Z");
    expect(SECURITY_KEYS.findings(REPO_ID)).toBe("config/security/findings/4711.json");
    expect(SECURITY_KEYS.piece("osv/npm.zip")).toBe("config/security/data/osv/npm.zip");
    expect(SECURITY_KEYS.upload("0123456789ab", matchesName(REPO_ID))).toBe("transcripts/security/scans/0123456789ab/matches-4711.json");
  });

  it("takes an upload only of a size a task may send", () => {
    expect(readScanUpload({ what: "report", bytes: 1_024 })).toEqual({ what: "report", bytes: 1_024 });
    expect(readScanUpload({ what: "report", bytes: MAX_REPORT_BYTES + 1 })).toBeNull();
    expect(readScanUpload({ what: "transcript", bytes: 10 })).toBeNull();
    expect(readAdvisoriesUpload({ what: "piece", name: "osv/npm.zip", bytes: 10 })).toEqual({ what: "piece", name: "osv/npm.zip", bytes: 10 });
    expect(readAdvisoriesUpload({ what: "piece", name: "settings.json", bytes: 10 })).toBeNull();
    expect(readAdvisoriesUpload({ what: "matches", repoId: REPO_ID, bytes: 10 })).toEqual({ what: "matches", repoId: REPO_ID, bytes: 10 });
    expect(readAdvisoriesUpload({ what: "matches", repoId: 0, bytes: 10 })).toBeNull();
  });

  it("reads what the advisories task says as it goes", () => {
    expect(readAdvisoriesNote({ what: "data", data: manifest() })).toMatchObject({ what: "data", data: { version: "20260302T050000Z" } });
    expect(readAdvisoriesNote({ what: "data", data: manifest({ runId: "x" }) })).toBe(
      "the data's manifest cannot be read: it does not name its task",
    );
    expect(readAdvisoriesNote({ what: "matches", repoId: REPO_ID, matches: { bytes: 10, sha256: "c".repeat(64) } })).toEqual({
      what: "matches",
      repoId: REPO_ID,
      matches: { bytes: 10, sha256: "c".repeat(64) },
    });
    expect(readAdvisoriesNote({ what: "matches", repoId: REPO_ID })).toBe("it does not say which matches were uploaded");
  });

  it("takes only packages' vulnerabilities, in the matcher's name, from a match of kept packages", () => {
    const matches = readRematch({
      v: 1,
      data: "20260302T050000Z",
      at: DAY_2,
      repoId: REPO_ID,
      repo: REPO,
      commit: COMMIT_1,
      ok: true,
      note: "",
      findings: [lodash(), codeFinding(), lodash({ source: { key: "trivy" } })],
      leftOut: 0,
    });
    if (typeof matches === "string") throw new Error(matches);
    expect(matches.findings).toHaveLength(1);
    expect(matches.ok).toBe(false);
    expect(readRematch({ v: 1, data: "x" })).toBe("it names no data version");
  });

  it("reads the documents it keeps, and nothing else as one", () => {
    const findings = kept([lodash()]);
    const doc = { v: 1, repoId: REPO_ID, repo: REPO, at: DAY_1, findings, leftOut: 0 };
    expect(readFindingsDoc(JSON.parse(JSON.stringify(doc)), REPO_ID)?.findings).toHaveLength(1);
    expect(readFindingsDoc(doc, 12)).toBeNull();
    expect(readFindingsDoc({ ...doc, findings: ["junk"] }, REPO_ID)).toBeNull();
    expect(readSummaryDoc(null).repositories).toEqual({});
    const summary = readSummaryDoc({ v: 1, at: DAY_1, repositories: { "4711": { repo: REPO, counts: null, lastScan: null, going: null }, x: {} } });
    expect(Object.keys(summary.repositories)).toEqual(["4711"]);
    expect(summary.repositories["4711"]).toEqual({ repo: REPO, counts: null, lastScan: null, going: null, inventory: null });
  });
});

describe("what a person may do with a finding", () => {
  it("follows the state the finding is in", () => {
    const finding = kept([lodash()])[0]!;
    const at = Date.parse(DAY_1);
    const dismissed = moveByPerson(finding, { state: "dismissed", reason: "A fixture." }, "ada", at);
    if (typeof dismissed === "string") throw new Error(dismissed);
    expect(canOf(dismissed, at, MAY)).toEqual({ ticket: false, start: false, accept: false, dismiss: false, reopen: true, whyNot: null });
    expect(canOf(finding, at, { act: true, start: false, whyNot: null })).toMatchObject({ ticket: true, start: false });
    const detail = toDetail(dismissed, at, MAY);
    expect(isFindingDetail(detail)).toBe(true);
    expect(detail.decision).toEqual({ until: null, reason: "A fixture.", by: "ada", at: DAY_1 });
  });

  it("leaves accepting, dismissing and taking back to an admin, and says so to a member", () => {
    const finding = kept([lodash()])[0]!;
    const at = Date.parse(DAY_1);
    const member = { ...MAY, settle: false };
    expect(canOf(finding, at, member)).toEqual({
      ticket: true,
      start: true,
      accept: false,
      dismiss: false,
      reopen: false,
      whyNot: null,
      settleWhyNot: "Only an admin can accept a risk or dismiss a finding.",
    });
    const dismissed = moveByPerson(finding, { state: "dismissed", reason: "A fixture." }, "ada", at);
    if (typeof dismissed === "string") throw new Error(dismissed);
    expect(canOf(dismissed, at, member)).toMatchObject({ reopen: false, settleWhyNot: "Only an admin can accept a risk or dismiss a finding." });
    expect(isFindingDetail(toDetail(finding, at, member))).toBe(true);
  });
});

describe("the page offers a ticket exactly when the list offers a tick box", () => {
  const at = Date.parse(DAY_3);
  const ticket = { id: "t1", key: "ENG-1", url: "https://linear.app/acme/issue/ENG-1", at: DAY_1, by: null, started: true };
  const pull = { repo: REPO, number: 7, url: "https://github.com/acme/shop/pull/7", state: "open" as const, at: DAY_2 };
  const ticketed = (): KeptFinding => {
    const one = withTicket(kept([lodash()])[0]!, ticket, Date.parse(DAY_1));
    if (typeof one === "string") throw new Error(one);
    return one;
  };

  it("offers it for a finding with no ticket", () => {
    const none = kept([lodash()])[0]!;
    expect(canSend(none, at)).toBe(true);
    expect(canOf(none, at, MAY)).toMatchObject({ ticket: true, start: true });
  });

  it("does not offer it while a ticket is at work", () => {
    const working = ticketed();
    const fixing = withPull(working, pull);
    for (const one of [working, fixing, pullEnded(fixing, "merged", at)]) {
      expect(canSend(one, at)).toBe(false);
      expect(canOf(one, at, MAY)).toMatchObject({ ticket: false, start: false });
    }
  });

  it("offers it for a finding left over after its ticket's pull request was merged", () => {
    // The scan after the merge still saw it: the fix loop puts it back to its ticket, done with it.
    const left: KeptFinding = { ...pullEnded(withPull(ticketed(), pull), "merged", at), state: "ticket" };
    expect(canSend(left, at)).toBe(true);
    expect(canOf(left, at, MAY)).toMatchObject({ ticket: true, start: true });
    expect(canOf(left, at, { act: true, start: false, whyNot: null })).toMatchObject({ ticket: true, start: false });
  });
});

describe("the gathering of the data", () => {
  const started = "2026-03-04T06:00:00.000Z";
  const going = { runId: "0123456789ab", by: null, startedAt: started, endedAt: null, ok: null, summary: null };

  it("is one at a time, and lost when it never reports", () => {
    expect(isGathering(emptyGathering(), NOW)).toBe(false);
    const doc = readGatheringDoc({ v: 1, going, last: null });
    expect(doc).toEqual({ v: 1, going, last: null });
    expect(isGathering(doc, Date.parse(started) + 74 * 60_000)).toBe(true);
    expect(isGathering(doc, Date.parse(started) + GATHERING_LOST_MINUTES * 60_000)).toBe(false);
    expect(isGathering({ ...doc, going: { ...going, endedAt: started, ok: true, summary: "Gathered 4 sources." } }, NOW)).toBe(false);
  });

  it("reads as none going when nothing is kept, or what is kept is not one", () => {
    for (const value of [null, undefined, "x", { v: 2, going }, { v: 1, going: { runId: 7 } }, { v: 1 }]) {
      expect(readGatheringDoc(value), JSON.stringify(value)).toEqual(emptyGathering());
    }
    expect(SECURITY_KEYS.gathering).toBe("config/security/gathering.json");
  });
});

describe("the engine's files", () => {
  it("can be loaded by a browser, but for the ones that hash", () => {
    const folder = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/security");
    const hashing = ["fingerprint.ts", "merge.ts", "node.ts"];
    const files = readdirSync(folder).filter((name) => name.endsWith(".ts") && !hashing.includes(name));
    expect(files).toContain("index.ts");
    // What they load from outside the folder loads nothing of Node's either: ../bucket is plain arithmetic on a name's bytes.
    expect(readFileSync(path.join(folder, "../bucket.ts"), "utf8")).not.toMatch(/from\s+"/);
    for (const file of files) {
      const text = readFileSync(path.join(folder, file), "utf8");
      for (const match of text.matchAll(/from\s+"([^"]+)"/g)) {
        expect(match[1], `security/${file} imports ${match[1]}`).toMatch(
          /^(?:\.\.\/(?:bucket|redact|web|screens\/security)|\.\/(?:data|guards|images|kept|model|names|pull|report|settings|show|sources|state|tasks|text))$/,
        );
      }
    }
  });
});
