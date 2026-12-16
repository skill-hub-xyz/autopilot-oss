import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { crc32, deflateRawSync, gzipSync } from "node:zlib";
import type { CveRecord, DataManifest } from "@autopilot/core/security";
import { sha256Of } from "../src/security/data-files";

/**
 * Stand-ins for Security's tests: zip archives as OSV publishes them, each scanner's report in
 * its own format (taken from the scanners' documentation), and small programs that play each
 * scanner. Nothing here is a real scanner, and nothing reaches the network.
 */

/** A zip archive of these files, deflated (or stored), as `zip` writes one. */
export function zipOf(files: Record<string, string | Buffer>, method: 0 | 8 = 8): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const packed = method === 8 ? deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** A real advisory, as OSV publishes it: lodash's prototype pollution (CVE-2021-23337's sibling). */
export const LODASH_RECORD = {
  schema_version: "1.6.0",
  id: "GHSA-35jh-r3h4-6jhm",
  modified: "2024-03-14T00:00:00Z",
  published: "2021-02-15T21:20:00Z",
  aliases: ["CVE-2021-23337"],
  summary: "Command Injection in lodash",
  details: "`lodash` versions prior to 4.17.21 are vulnerable to Command Injection via the template function.",
  severity: [{ type: "CVSS_V3", score: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H" }],
  affected: [
    {
      package: { ecosystem: "npm", name: "lodash" },
      ranges: [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }],
    },
  ],
  references: [{ type: "ADVISORY", url: "https://nvd.nist.gov/vuln/detail/CVE-2021-23337" }, { type: "WEB", url: "http://insecure.example" }],
  database_specific: { cwe_ids: ["CWE-77", "CWE-94"], severity: "HIGH", github_reviewed: true },
};

/** A record for a package nobody uses, and one that was withdrawn. */
export const OTHER_RECORDS = {
  "GHSA-xxxx-other.json": JSON.stringify({
    id: "GHSA-8hfj-j24r-96c4",
    aliases: [],
    summary: "Not used here",
    affected: [{ package: { ecosystem: "npm", name: "left-pad" }, ranges: [{ type: "SEMVER", events: [{ introduced: "0" }] }] }],
  }),
  "withdrawn.json": JSON.stringify({
    id: "GHSA-2222-3333-4444",
    withdrawn: "2024-01-01T00:00:00Z",
    affected: [{ package: { ecosystem: "npm", name: "lodash" }, versions: ["4.17.20"] }],
  }),
  "broken.json": "{ not json",
};

/** What NVD, CISA and FIRST say of CVE-2021-23337, as the index keeps it. */
export const LODASH_CVE: CveRecord = {
  id: "CVE-2021-23337",
  cvss: [{ score: 7.2, vector: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H", version: "3.1", by: "nvd" }],
  cwes: ["CWE-94"],
  exploited: { since: "2024-01-10", ransomware: false },
  epss: { score: 0.0123, percentile: 0.85 },
  published: "2021-02-15T13:15:00.000Z",
  modified: "2024-03-14T00:00:00.000Z",
};

export const indexOf = (records: CveRecord[]): Buffer =>
  gzipSync(
    records
      .map(({ id, ...rest }) => `${JSON.stringify({ id, ...rest })}\n`)
      .join(""),
  );

/** A data folder: OSV's npm archive and the index, and the manifest beside them. */
export function writeData(dir: string, version = "20261211T060000Z"): { manifest: DataManifest; pieces: Record<string, Buffer> } {
  const pieces: Record<string, Buffer> = {
    "osv/npm.zip": zipOf({ "GHSA-35jh-r3h4-6jhm.json": JSON.stringify(LODASH_RECORD), ...OTHER_RECORDS }),
    "index/cve.jsonl.gz": indexOf([LODASH_CVE]),
  };
  const manifest: DataManifest = {
    v: 1,
    version,
    builtAt: "2026-12-11T06:00:00.000Z",
    runId: "0123456789ab",
    sources: [
      { name: "osv", ok: true, at: "2026-12-11T06:00:00.000Z", records: 3, note: "" },
      { name: "nvd", ok: true, at: "2026-12-11T06:00:00.000Z", records: 1, note: "" },
      { name: "cisa-kev", ok: true, at: "2026-12-11T06:00:00.000Z", records: 1, note: "" },
      { name: "epss", ok: true, at: "2026-12-11T06:00:00.000Z", records: 1, note: "" },
    ],
    pieces: Object.entries(pieces).map(([name, bytes]) => ({
      name,
      ecosystem: name.startsWith("osv/") ? "npm" : null,
      bytes: bytes.length,
      sha256: sha256Of(bytes),
      at: "2026-12-11T06:00:00.000Z",
    })),
  };
  for (const [name, bytes] of Object.entries(pieces)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), bytes);
  }
  writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
  return { manifest, pieces };
}

/** A secret no real key looks like, which must never leave Gitleaks' report. */
/** Put together at run time, so that no file holds it whole for a secret scanner to flag. */
export const SECRET_VALUE = ["gh", "p_", "NeverKeptNeverSent", "NeverShown0123456789"].join("");
export const SECRET_LINE = `GITHUB_TOKEN = "${SECRET_VALUE}"`;

/** Gitleaks' JSON report, as its documentation gives a finding. */
export const gitleaksReport = (tree: string) =>
  JSON.stringify([
    {
      Description: "GitHub Personal Access Token",
      StartLine: 2,
      EndLine: 2,
      StartColumn: 16,
      EndColumn: 57,
      Match: SECRET_LINE,
      Secret: SECRET_VALUE,
      File: path.join(tree, "config", "settings.py"),
      SymlinkFile: "",
      Commit: "",
      Entropy: 4.8,
      Author: "",
      Email: "",
      Date: "",
      Message: "",
      Tags: [],
      RuleID: "github-pat",
      Fingerprint: `config/settings.py:github-pat:2`,
    },
  ]);

/** Trivy's JSON report of a Dockerfile's misconfigurations. */
export const trivyConfigReport = JSON.stringify({
  SchemaVersion: 2,
  ArtifactName: ".",
  ArtifactType: "filesystem",
  Results: [
    {
      Target: "Dockerfile",
      Class: "config",
      Type: "dockerfile",
      MisconfSummary: { Successes: 20, Failures: 1 },
      Misconfigurations: [
        {
          Type: "Dockerfile Security Check",
          ID: "DS002",
          AVDID: "AVD-DS-0002",
          Title: "Image user should not be 'root'",
          Description: "Running containers with 'root' user can lead to a container escape situation.",
          Message: "Specify at least 1 USER command in Dockerfile with non-root user as argument",
          Namespace: "builtin.dockerfile.DS002",
          Resolution: "Add 'USER <non root user name>' line to the Dockerfile",
          Severity: "HIGH",
          PrimaryURL: "https://avd.aquasec.com/misconfig/ds002",
          References: ["https://docs.docker.com/develop/develop-images/dockerfile_best-practices/"],
          Status: "FAIL",
          CauseMetadata: { Provider: "Dockerfile", Service: "general", StartLine: 1, EndLine: 1 },
        },
      ],
    },
  ],
});

/** Trivy's CycloneDX SBOM of a tree with one lockfile. */
export const trivySbom = JSON.stringify({
  $schema: "http://cyclonedx.org/schema/bom-1.7.schema.json",
  bomFormat: "CycloneDX",
  specVersion: "1.7",
  metadata: { component: { "bom-ref": "root", type: "application", name: "." } },
  components: [
    {
      "bom-ref": "app-1",
      type: "application",
      name: "package-lock.json",
      properties: [
        { name: "aquasecurity:trivy:Class", value: "lang-pkgs" },
        { name: "aquasecurity:trivy:Type", value: "npm" },
      ],
    },
    { "bom-ref": "pkg:npm/express@4.18.2", type: "library", name: "express", version: "4.18.2", purl: "pkg:npm/express@4.18.2" },
    { "bom-ref": "pkg:npm/lodash@4.17.20", type: "library", name: "lodash", version: "4.17.20", purl: "pkg:npm/lodash@4.17.20" },
    { "bom-ref": "pkg:npm/%40babel/core@7.0.0", type: "library", name: "core", group: "@babel", version: "7.0.0", purl: "pkg:npm/%40babel/core@7.0.0" },
  ],
  dependencies: [
    { ref: "root", dependsOn: ["app-1"] },
    { ref: "app-1", dependsOn: ["pkg:npm/express@4.18.2", "pkg:npm/%40babel/core@7.0.0"] },
    { ref: "pkg:npm/express@4.18.2", dependsOn: ["pkg:npm/lodash@4.17.20"] },
  ],
});

/** Opengrep's JSON output (Semgrep's format), with one security finding, one style finding and one file it could not parse. */
export const opengrepReport = JSON.stringify({
  version: "2.1.0",
  results: [
    {
      check_id: "python.lang.security.audit.subprocess-shell-true.subprocess-shell-true",
      path: "app/run.py",
      start: { line: 3, col: 5, offset: 40 },
      end: { line: 3, col: 40, offset: 75 },
      extra: {
        message: "Found 'subprocess' function 'run' with 'shell=True'. This is dangerous because this call will spawn the command using a shell process.",
        severity: "ERROR",
        metadata: {
          category: "security",
          cwe: ["CWE-78: Improper Neutralization of Special Elements used in an OS Command ('OS Command Injection')"],
          references: ["https://docs.python.org/3/library/subprocess.html"],
          source: "https://semgrep.dev/r/python.lang.security.audit.subprocess-shell-true.subprocess-shell-true",
        },
        lines: "requires login",
      },
    },
    {
      check_id: "python.lang.best-practice.open-never-closed",
      path: "app/run.py",
      start: { line: 1, col: 1 },
      end: { line: 1, col: 10 },
      extra: { message: "file never closed", severity: "WARNING", metadata: { category: "best-practice" } },
    },
  ],
  errors: [{ code: 3, level: "warn", type: "Syntax error", path: "app/broken.py", message: "Syntax error at line 1" }],
  paths: { scanned: ["app/run.py"] },
});

/** zizmor's SARIF. */
export const zizmorSarif = JSON.stringify({
  $schema: "https://json.schemastore.org/sarif-2.1.0.json",
  version: "2.1.0",
  runs: [
    {
      tool: {
        driver: {
          name: "zizmor",
          version: "1.33.1",
          rules: [
            {
              id: "zizmor/template-injection",
              name: "template-injection",
              shortDescription: { text: "code injection via template expansion" },
              fullDescription: { text: "Expands a template that an attacker can control into a shell." },
              helpUri: "https://docs.zizmor.sh/audits/#template-injection",
            },
          ],
        },
      },
      results: [
        {
          ruleId: "zizmor/template-injection",
          level: "error",
          message: { text: "may expand into attacker-controllable code" },
          locations: [{ physicalLocation: { artifactLocation: { uri: ".github/workflows/ci.yml" }, region: { startLine: 9, endLine: 9 } } }],
        },
      ],
    },
  ],
});

/** The files of a small repository that each stand-in report speaks of. */
export const TREE_FILES: Record<string, string> = {
  "config/settings.py": `DEBUG = False\n${SECRET_LINE}\n`,
  "app/run.py": "import subprocess\n\ndef go(cmd):\n    subprocess.run(cmd, shell=True)\n",
  Dockerfile: "FROM node:22\nCOPY . .\nCMD [\"node\", \"index.js\"]\n",
  ".github/workflows/ci.yml": [
    "on: pull_request_target",
    "jobs:",
    "  build:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: actions/checkout@v4",
    "      - uses: actions/setup-node@1d0ff469b7ec7b3cb9d8673fde0c81c44821de2a # v4.2.0",
    "      - uses: ./local-action",
    "      - run: echo ${{ github.event.pull_request.title }}",
    "      - uses: docker://alpine:3.20",
    "      - uses: some/action@v1.2.3",
  ].join("\n"),
  "package-lock.json": "{}",
};

export function writeTree(dir: string, files: Record<string, string> = TREE_FILES): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
}

/** How a stand-in scanner behaves. */
export type Behaviour = "report" | "fail" | "hang" | "rubbish";

/**
 * Writes stand-in programs for the four scanners into `bin`: each writes its report where the
 * runner asks it to (or prints it, for zizmor), fails, never ends, or writes rubbish. Each also
 * leaves its arguments and environment in `seen` for the tests to read.
 */
export function standIns(bin: string, reports: Record<string, string>, behave: Partial<Record<string, Behaviour>>, seen: string): void {
  mkdirSync(bin, { recursive: true });
  mkdirSync(seen, { recursive: true });
  const reportDir = path.join(bin, "reports");
  mkdirSync(reportDir, { recursive: true });
  for (const [name, text] of Object.entries(reports)) writeFileSync(path.join(reportDir, name), text);
  const script = (name: string, how: string) => {
    const file = path.join(bin, name);
    writeFileSync(
      file,
      [
        "#!/bin/sh",
        `echo "$@" >> "${seen}/${name}.args"`,
        `env > "${seen}/${name}.env"`,
        how,
      ].join("\n"),
    );
    chmodSync(file, 0o755);
  };
  /** The value after a flag, from the arguments. */
  const after = (flag: string) => `out=""; prev=""; for a in "$@"; do if [ "$prev" = "${flag}" ]; then out="$a"; fi; prev="$a"; done`;
  const behaviour = (key: string, write: string): string => {
    switch (behave[key] ?? "report") {
      case "fail":
        // What it says on the way out holds a token's shape: it never reaches a note or the log.
        return 'printf "\\033[31mscanning\\033[0m\\n----\\nerror: it broke near ghp_FAILFAILFAILFAILFAILFAILFAILFAIL0000\\n" >&2; exit 2';
      case "hang":
        return "sleep 30";
      case "rubbish":
        return write.replace(/cat "[^"]+"/, "echo '<html>not a report'");
      default:
        return write;
    }
  };
  script("gitleaks", behaviour("gitleaks", `${after("--report-path")}; cat "${reportDir}/gitleaks.json" > "$out"`));
  script(
    "trivy",
    [
      'if [ "$1" = "fs" ]; then',
      `  ${after("--output")}; ${behave["trivy-fs"] === "fail" ? "exit 1" : `cat "${reportDir}/trivy-sbom.json" > "$out"`}`,
      "else",
      `  ${behaviour("trivy", `${after("--output")}; cat "${reportDir}/trivy-config.json" > "$out"`)}`,
      "fi",
    ].join("\n"),
  );
  script("opengrep", behaviour("opengrep", `${after("--json-output")}; cat "${reportDir}/opengrep.json" > "$out"`));
  script("zizmor", behaviour("zizmor", `out=/dev/stdout; cat "${reportDir}/zizmor.sarif"`));
}
