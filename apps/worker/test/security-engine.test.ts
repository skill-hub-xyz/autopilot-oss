import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LINE_TOO_LONG, readReportedFinding, type InventoryPackage } from "@autopilot/core/security";
import { cvssOfVector, scoreV2, scoreV3 } from "../src/security/cvss";
import { ArraySplitter, readKev, readNvdRecord } from "../src/security/gather";
import { actionsOfWorkflow, packagesOfSbom, readPurl, packageOfPurl } from "../src/security/inventory";
import { OsvMatcher, readOsvRecord } from "../src/security/osv";
import { SECRET_LINE_NOT_KEPT, isLockFile, opengrepErrors, opengrepRuleId, pathInTree, readGitleaks, readOpengrep, readTrivyConfig, readZizmor, withEvidence } from "../src/security/outputs";
import { readTreeFile } from "../src/security/tree-files";
import { compareNatural, comparePep440, compareSemver, isAffected, type OsvRange } from "../src/security/versions";
import { countZipFiles, eachZipFile } from "../src/security/zip";
import {
  LODASH_RECORD,
  SECRET_LINE,
  SECRET_VALUE,
  TREE_FILES,
  gitleaksReport,
  opengrepReport,
  trivyConfigReport,
  trivySbom,
  writeData,
  writeTree,
  zipOf,
  zizmorSarif,
} from "./security-fixtures";

/**
 * The worker's Security engine, piece by piece: versions and OSV's ranges, CVSS scores from
 * their vectors, OSV's archives, the match, the listing of packages, and each scanner's report
 * turned into findings. Every finding made here must be one the control function reads.
 */

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "autopilot-security-engine-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("versions", () => {
  it("orders semantic versions, pre-releases before the release", () => {
    expect(compareSemver("1.2.3", "1.10.0")).toBe(-1);
    expect(compareSemver("v1.2.3", "1.2.3")).toBe(0);
    expect(compareSemver("2.0.0-rc.1", "2.0.0")).toBe(-1);
    expect(compareSemver("2.0.0-alpha.2", "2.0.0-alpha.10")).toBe(-1);
    expect(compareSemver("1.0.0.1", "1.0.0")).toBe(1);
    expect(compareSemver("not a version", "1.0.0")).toBeNull();
  });

  it("orders PyPI's versions as PEP 440 does", () => {
    expect(comparePep440("1.0", "1.0.0")).toBe(0);
    expect(comparePep440("1.0a1", "1.0b1")).toBe(-1);
    expect(comparePep440("1.0rc1", "1.0")).toBe(-1);
    expect(comparePep440("1.0.post1", "1.0")).toBe(1);
    expect(comparePep440("1.0.dev1", "1.0a1")).toBe(-1);
    expect(comparePep440("2!1.0", "3.0")).toBe(1);
  });

  it("orders other ecosystems' versions by their numbers and words", () => {
    expect(compareNatural("2.12.1", "2.9")).toBe(1);
    expect(compareNatural("5.3.0.RELEASE", "5.3.0")).toBe(0);
    expect(compareNatural("1.0-beta", "1.0")).toBe(-1);
    expect(compareNatural("1.0", "1.0.0")).toBe(0);
  });

  it("reads OSV's ranges: introduced, fixed, last affected, and the list of versions", () => {
    const fixed: OsvRange[] = [{ type: "ECOSYSTEM", events: [{ introduced: "0" }, { fixed: "4.17.21" }] }];
    expect(isAffected("npm", "4.17.20", [], fixed)).toEqual({ affected: true, fixedIn: "4.17.21" });
    expect(isAffected("npm", "4.17.21", [], fixed).affected).toBe(false);
    const two: OsvRange[] = [{ type: "SEMVER", events: [{ introduced: "1.0.0" }, { fixed: "1.2.0" }, { introduced: "2.0.0" }, { last_affected: "2.1.0" }] }];
    expect(isAffected("Go", "v1.1.0", [], two)).toEqual({ affected: true, fixedIn: "1.2.0" });
    expect(isAffected("Go", "1.5.0", [], two).affected).toBe(false);
    expect(isAffected("Go", "2.1.0", [], two)).toEqual({ affected: true, fixedIn: null });
    expect(isAffected("Go", "2.1.1", [], two).affected).toBe(false);
    expect(isAffected("PyPI", "0.9", ["0.9"], [])).toEqual({ affected: true, fixedIn: null });
    // A commit range says nothing of a version.
    expect(isAffected("npm", "1.0.0", [], [{ type: "GIT", events: [{ introduced: "0" }] }]).affected).toBe(false);
    // A version that cannot be read is never inside a range.
    expect(isAffected("npm", "latest", [], fixed).affected).toBe(false);
  });
});

describe("CVSS from a vector", () => {
  it("scores version 3.x as the specification does", () => {
    expect(scoreV3("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H")).toBe(9.8);
    expect(scoreV3("CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H")).toBe(7.2);
    expect(scoreV3("CVSS:3.0/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N")).toBe(6.1);
    expect(scoreV3("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N")).toBe(0);
    expect(scoreV3("CVSS:3.1/AV:X")).toBeNull();
  });

  it("scores version 2.0, and leaves 4.0 to NVD", () => {
    expect(scoreV2("AV:N/AC:L/Au:N/C:P/I:P/A:P")).toBe(7.5);
    expect(cvssOfVector("CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N", "ghsa")).toBeNull();
    expect(cvssOfVector("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", "ghsa")).toEqual({
      score: 9.8,
      vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H",
      version: "3.1",
      by: "ghsa",
    });
  });
});

describe("OSV's archives", () => {
  it("reads every file, deflated or stored", async () => {
    for (const method of [0, 8] as const) {
      const file = path.join(root, `a${method}.zip`);
      writeFileSync(file, zipOf({ "a.json": "{\"a\":1}", "dir/b.json": "x".repeat(10_000) }, method));
      const seen: Record<string, number> = {};
      expect(await eachZipFile(file, (name, bytes) => void (seen[name] = bytes.length))).toBe(2);
      expect(seen).toEqual({ "a.json": 7, "dir/b.json": 10_000 });
      expect(await countZipFiles(file)).toBe(2);
    }
  });

  it("refuses what is not a zip archive, or is cut short", async () => {
    const file = path.join(root, "bad.zip");
    writeFileSync(file, "<html>Service unavailable</html>");
    await expect(countZipFiles(file)).rejects.toThrow("not a zip archive");
    const whole = zipOf({ "a.json": "{}" });
    writeFileSync(file, Buffer.concat([whole.subarray(0, 10), whole.subarray(whole.length - 22)]));
    await expect(eachZipFile(file, () => undefined)).rejects.toThrow();
  });
});

describe("the match against the gathered data", () => {
  const lodash: InventoryPackage = { ecosystem: "npm", name: "lodash", version: "4.17.20", path: "package-lock.json", direct: false, image: null };

  it("finds a package's vulnerability, with NVD's score, CISA's list and EPSS", async () => {
    const { manifest } = writeData(root);
    const matcher = new OsvMatcher(root, manifest);
    const packages = [lodash, { ...lodash, version: "4.17.21", path: "web/package-lock.json" }, { ...lodash, name: "express", version: "4.18.2" }];
    await matcher.prepare(packages);
    const matched = matcher.match(packages);
    expect(matched.ok).toBe(true);
    expect(matched.findings).toHaveLength(1);
    const [finding] = matched.findings;
    expect(finding).toMatchObject({
      kind: "dependency",
      severity: "high",
      title: "Command Injection in lodash",
      place: { path: "package-lock.json", line: null, note: "lodash 4.17.20" },
      source: { key: "osv", ref: "GHSA-35jh-r3h4-6jhm", url: "https://osv.dev/vulnerability/GHSA-35jh-r3h4-6jhm" },
    });
    expect(finding!.vulnerability).toMatchObject({
      cve: "CVE-2021-23337",
      cvss: { score: 7.2, by: "nvd" },
      exploited: { since: "2024-01-10", ransomware: false },
      epss: { score: 0.0123, percentile: 0.85 },
      package: { ecosystem: "npm", name: "lodash" },
      versions: ["4.17.20"],
      fixedIn: "4.17.21",
      references: ["https://nvd.nist.gov/vuln/detail/CVE-2021-23337"],
    });
    // The control function reads it as it is.
    const read = readReportedFinding(JSON.parse(JSON.stringify(finding)));
    expect(typeof read).not.toBe("string");
    expect(read).toMatchObject({ severity: "high", vulnerability: { id: "CVE-2021-23337", aliases: ["GHSA-35jh-r3h4-6jhm"] } });
  });

  it("says not on CISA's list only when the list was read, and scores from OSV's vector without NVD", async () => {
    const { manifest } = writeData(root);
    rmSync(path.join(root, "index"), { recursive: true });
    const matcher = new OsvMatcher(root, { ...manifest, sources: manifest.sources.map((one) => (one.name === "cisa-kev" ? { ...one, records: 0 } : one)) });
    await matcher.prepare([lodash]);
    const matched = matcher.match([lodash]);
    expect(matched.findings[0]!.vulnerability).toMatchObject({ cvss: { score: 7.2, by: "ghsa" }, exploited: null, epss: null });
    expect(matched.note).toContain("CVE index");
  });

  it("does not speak for an archive it could not read", async () => {
    const { manifest } = writeData(root);
    writeFileSync(path.join(root, "osv", "npm.zip"), "rubbish");
    const matcher = new OsvMatcher(root, manifest);
    await matcher.prepare([lodash]);
    const matched = matcher.match([lodash]);
    expect(matched).toMatchObject({ ok: false, findings: [] });
    expect(matched.note).toContain("could not be read");
  });

  it("marks an action's vulnerability as a workflow's, and a malicious package as critical", async () => {
    const record = readOsvRecord({ id: "MAL-2024-1", affected: [{ package: { ecosystem: "npm", name: "evil" }, versions: ["1.0.0"] }] });
    expect(record).not.toBeNull();
    const { manifest } = writeData(root);
    writeFileSync(
      path.join(root, "osv", "npm.zip"),
      zipOf({
        "MAL-2024-1.json": JSON.stringify({ id: "MAL-2024-1", summary: "Malicious code in evil", affected: [{ package: { ecosystem: "npm", name: "evil" }, versions: ["1.0.0"] }] }),
      }),
    );
    const matcher = new OsvMatcher(root, { ...manifest, pieces: manifest.pieces.map((one) => ({ ...one })) });
    const evil = { ...lodash, name: "evil", version: "1.0.0" };
    await matcher.prepare([evil]);
    expect(matcher.match([evil]).findings[0]).toMatchObject({ severity: "critical", vulnerability: { id: "MAL-2024-1", exploited: null } });
  });
});

describe("the packages of a tree", () => {
  it("reads package URLs, in OSV's names", () => {
    expect(packageOfPurl(readPurl("pkg:npm/%40babel/core@7.0.0")!)).toEqual({ ecosystem: "npm", name: "@babel/core" });
    expect(packageOfPurl(readPurl("pkg:maven/org.apache.logging.log4j/log4j-core@2.14.1")!)).toEqual({
      ecosystem: "Maven",
      name: "org.apache.logging.log4j:log4j-core",
    });
    expect(packageOfPurl(readPurl("pkg:golang/github.com/gin-gonic/gin@v1.9.0")!)).toEqual({ ecosystem: "Go", name: "github.com/gin-gonic/gin" });
    expect(packageOfPurl(readPurl("pkg:pypi/django@4.2?foo=bar")!)).toEqual({ ecosystem: "PyPI", name: "django" });
    expect(packageOfPurl(readPurl("pkg:deb/debian/openssl@3.0.11")!)).toBeNull();
    expect(readPurl("not a purl")).toBeNull();
  });

  it("lists Trivy's SBOM, each package under the lockfile it is reached from", () => {
    const listed = packagesOfSbom(JSON.parse(trivySbom));
    expect(listed).not.toBeNull();
    expect(listed!.packages.map((one) => `${one.ecosystem} ${one.name} ${one.version} ${one.path}`).sort()).toEqual([
      "npm @babel/core 7.0.0 package-lock.json",
      "npm express 4.18.2 package-lock.json",
      "npm lodash 4.17.20 package-lock.json",
    ]);
    expect(packagesOfSbom({ bomFormat: "SPDX" })).toBeNull();
    expect(packagesOfSbom("<html>")).toBeNull();
  });

  it("leaves out a library with no version, as a go.mod's own module is listed, and does not call the list unread", () => {
    const listed = packagesOfSbom({
      bomFormat: "CycloneDX",
      components: [
        { "bom-ref": "app", type: "application", name: "services/accounts/go.mod" },
        // The module the go.mod declares, as Trivy lists it: a package URL with no version.
        { "bom-ref": "own", type: "library", name: "github.com/acme/shop/services/accounts", purl: "pkg:golang/github.com/acme/shop/services/accounts" },
        // A module replaced by a folder of the tree: no package URL and no version.
        { "bom-ref": "local", type: "library", name: "../shared", version: "" },
        { "bom-ref": "echo", type: "library", name: "github.com/labstack/echo/v4", version: "v4.11.0", purl: "pkg:golang/github.com/labstack/echo/v4@v4.11.0" },
        // A version and nothing that names the package: this one could not be read, and is counted.
        { "bom-ref": "odd", type: "library", name: "odd", version: "1.0.0" },
      ],
      dependencies: [
        { ref: "app", dependsOn: ["own"] },
        { ref: "own", dependsOn: ["echo", "local", "odd"] },
      ],
    });
    expect(listed!.packages.map((one) => `${one.ecosystem} ${one.name} ${one.version} ${one.path}`)).toEqual(["Go github.com/labstack/echo/v4 v4.11.0 services/accounts/go.mod"]);
    expect(listed!.skipped).toBe(1);
  });

  it("lists the actions a workflow pins to a release, and nothing that names none", () => {
    const listed = actionsOfWorkflow(".github/workflows/ci.yml", TREE_FILES[".github/workflows/ci.yml"]!.split("\n"));
    expect(listed.map((one) => `${one.name}@${one.version}`)).toEqual(["actions/setup-node@4.2.0", "some/action@1.2.3"]);
    expect(listed[0]).toMatchObject({ ecosystem: "GitHub Actions", path: ".github/workflows/ci.yml" });
  });
});

describe("each scanner's report, as findings", () => {
  const tree = "/work/scan/tree";

  it("Gitleaks: keeps the rule, the place and a salted hash, and nothing of the secret", () => {
    const parsed = readGitleaks(gitleaksReport(tree), tree, "ab12cd34ef56ab12");
    expect(parsed.ok).toBe(true);
    expect(parsed.drafts).toHaveLength(1);
    const finding = parsed.drafts[0]!.finding;
    expect(finding).toMatchObject({
      kind: "secret",
      place: { path: "config/settings.py", line: 2, note: null, lines: null },
      rule: { id: "github-pat", name: "GitHub Personal Access Token" },
      source: { key: "gitleaks" },
    });
    expect(finding.anchor).toMatch(/^[0-9a-f]{32}$/);
    const said = JSON.stringify(parsed);
    expect(said).not.toContain(SECRET_VALUE);
    expect(said).not.toContain("GITHUB_TOKEN");
    // Another salt, another hash: the hash says nothing of the value.
    expect(readGitleaks(gitleaksReport(tree), tree, "ffff0000ffff0000").drafts[0]!.finding.anchor).not.toBe(finding.anchor);
    expect(typeof readReportedFinding(JSON.parse(JSON.stringify(finding)))).not.toBe("string");
  });

  it("Gitleaks: a checksum in a lock file is no secret, and a token of a known shape there still is", () => {
    const one = (file: string, rule: string, match = `Auth: ${SECRET_VALUE}`, secret = SECRET_VALUE) => ({ Description: rule, StartLine: 7, Match: match, Secret: secret, File: path.join(tree, file), RuleID: rule });
    // The checksum each of these files really carries, beside a package named after auth: what the generic rule takes for a key.
    const sha1 = "4a3b5c7d9e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b";
    const sha256 = "6f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0";
    const parsed = readGitleaks(
      JSON.stringify([
        one("ios/Podfile.lock", "generic-api-key", `FirebaseAuth: ${sha1}`, sha1),
        one("Cargo.lock", "generic-api-key", `checksum = "${sha256}"`, sha256),
        one("infra/.terraform.lock.hcl", "generic-api-key", `"h1:Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE="`, "Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmE="),
        one("ios/Podfile.lock", "github-pat"),
        // Not a lock file a package manager writes: listed as ever.
        one("deploy/release.lock", "generic-api-key"),
        one("src/config.ts", "generic-api-key"),
      ]),
      tree,
      "ab12cd34ef56ab12",
    );
    expect(parsed).toMatchObject({ ok: true, note: "", unread: 0 });
    expect(parsed.drafts.map((draft) => `${draft.finding.rule?.id} ${draft.finding.place.path}`)).toEqual([
      "github-pat ios/Podfile.lock",
      "generic-api-key deploy/release.lock",
      "generic-api-key src/config.ts",
    ]);
    expect(isLockFile("PODFILE.LOCK")).toBe(true);
    expect(isLockFile("docs/lock")).toBe(false);
    expect(isLockFile("Podfile.lock/readme.md")).toBe(false);
  });

  it("Gitleaks: in a lock file, only a checksum is dropped; a key in its own metadata is a finding", () => {
    const one = (file: string, match: string, secret: string) => ({ Description: "Generic API Key", StartLine: 3, Match: match, Secret: secret, File: path.join(tree, file), RuleID: "generic-api-key" });
    const key = "Q7vT2mX9pL4wR8nK1sB6yF3hJ0dZ5cGa";
    const parsed = readGitleaks(
      JSON.stringify([
        // Checksums, by their shape or by the field they sit in.
        one("package-lock.json", `"integrity": "sha512-${"A".repeat(86)}=="`, `sha512-${"A".repeat(86)}==`),
        one("yarn.lock", `integrity sha1-${"b".repeat(27)}=`, `${"b".repeat(27)}=`),
        one("go.sum", `h1:${"c".repeat(43)}=`, `${"c".repeat(43)}=`),
        one("composer.lock", `"shasum": "${key}"`, key),
        one("pnpm-lock.yaml", `resolution: {integrity: sha256-${"d".repeat(43)}=}`, `${"d".repeat(43)}=`),
        one("Package.resolved", `"revision" : "${"e".repeat(40)}"`, "e".repeat(40)),
        one("flake.lock", `"narHash": "sha256:${"f".repeat(52)}"`, `sha256:${"f".repeat(52)}`),
        one("pubspec.lock", `sha256: "${"a1".repeat(32)}"`, "a1".repeat(32)),
        one("packages.lock.json", `"contentHash": "${"G".repeat(86)}=="`, `${"G".repeat(86)}==`),
        one("mix.lock", `"${"0f".repeat(32)}"`, ""),
        one("conan.lock", `"pkg/1.0#${"ab".repeat(16)}"`, "ab".repeat(16)),
        one("renv.lock", `"Hash": "${"cd".repeat(16)}"`, "cd".repeat(16)),
        one("Manifest.lock", `checksum = "sha256=${"9".repeat(64)}"`, `sha256=${"9".repeat(64)}`),
        // Not a checksum: a key someone left in the lock file's metadata.
        one("package-lock.json", `"api_key": "${key}"`, key),
        one("Podfile.lock", `token: ${key}`, key),
      ]),
      tree,
      "ab12cd34ef56ab12",
    );
    expect(parsed).toMatchObject({ ok: true, note: "", unread: 0 });
    expect(parsed.drafts.map((draft) => draft.finding.place.path)).toEqual(["package-lock.json", "Podfile.lock"]);
    expect(JSON.stringify(parsed)).not.toContain(key);
  });

  it("Gitleaks: in a lock file, a field named like a secret's holds a secret unless its value is a digest", () => {
    const one = (file: string, match: string, secret: string) => ({ Description: "Generic API Key", StartLine: 3, Match: match, Secret: secret, File: path.join(tree, file), RuleID: "generic-api-key" });
    const value = "pA9_zX2-kL8_qR4-mN7";
    const parsed = readGitleaks(
      JSON.stringify([
        one("Cargo.lock", `password_hash = "${value}"`, value),
        one("Gemfile.lock", `token_hash: ${value}`, value),
        one("package-lock.json", `"apiKeyHash": "${value}"`, value),
        // A digest in such a field is still a checksum.
        one("Cargo.lock", `password_hash = "${"ab".repeat(32)}"`, "ab".repeat(32)),
        // The fields lock files keep checksums in are as they were, whatever their value.
        one("Cargo.lock", `hash = "${value}"`, value),
        one("flake.lock", `"narHash": "${value}"`, value),
      ]),
      tree,
      "ab12cd34ef56ab12",
    );
    expect(parsed.drafts.map((draft) => draft.finding.place.path)).toEqual(["Cargo.lock", "Gemfile.lock", "package-lock.json"]);
    expect(JSON.stringify(parsed)).not.toContain(value);
  });

  it("Gitleaks: a report that cannot be read says so, and nothing of it", () => {
    const rubbish = readGitleaks(`{"Secret": "${SECRET_VALUE}"`, tree, "ab12cd34ef56ab12");
    expect(rubbish).toEqual({ drafts: [], ok: false, note: "Its report could not be read.", unread: 0 });
    const odd = readGitleaks(JSON.stringify([{ Secret: SECRET_VALUE, File: "/etc/passwd", RuleID: "x" }, 7]), tree, "ab12cd34ef56ab12");
    expect(odd.ok).toBe(false);
    expect(odd.unread).toBe(2);
    expect(JSON.stringify(odd)).not.toContain(SECRET_VALUE);
  });

  it("Trivy: a Dockerfile's misconfiguration, as an image finding", () => {
    const parsed = readTrivyConfig(trivyConfigReport, tree);
    expect(parsed.ok).toBe(true);
    expect(parsed.drafts[0]!.finding).toMatchObject({
      kind: "image",
      severity: "high",
      title: "Image user should not be 'root'",
      place: { path: "Dockerfile", line: 1 },
      rule: { id: "AVD-DS-0002", url: "https://avd.aquasec.com/misconfig/ds002" },
      fix: { steps: [{ text: "Add 'USER <non root user name>' line to the Dockerfile" }], by: "source" },
      source: { key: "trivy", ref: "DS002" },
    });
    expect(readTrivyConfig(JSON.stringify({ Results: null }), tree)).toMatchObject({ ok: true, drafts: [] });
    expect(readTrivyConfig("2026/12/11 FATAL error", tree).ok).toBe(false);
  });

  it("Opengrep: security rules only, its CWEs, and a file it could not parse in the note", () => {
    const parsed = readOpengrep(opengrepReport, tree);
    expect(parsed.ok).toBe(true);
    expect(parsed.drafts).toHaveLength(1);
    expect(parsed.drafts[0]!.finding).toMatchObject({
      kind: "code",
      severity: "high",
      title: "Found 'subprocess' function 'run' with 'shell=True'.",
      place: { path: "app/run.py", line: 3 },
      rule: { id: "python.lang.security.audit.subprocess-shell-true.subprocess-shell-true", name: "subprocess shell true", cwes: ["CWE-78"] },
      source: { key: "opengrep" },
    });
    expect(parsed.note).toContain("1 file or rule could not be read");
    const fatal = readOpengrep(JSON.stringify({ results: [], errors: [{ level: "error", type: "Fatal error", message: "out of memory" }] }), tree);
    expect(fatal).toMatchObject({ ok: false, note: "It stopped with 1 error." });
  });

  it("Opengrep: a rule is known without the folder the image keeps the rules in", () => {
    const report = {
      results: [
        {
          check_id: "opt.autopilot.scanners.opengrep-rules.python.lang.security.audit.subprocess-shell-true",
          path: path.join(tree, "app/run.py"),
          start: { line: 1 },
          end: { line: 1 },
          extra: { message: "Found shell=True.", severity: "ERROR", metadata: { category: "security" } },
        },
      ],
      errors: [],
    };
    expect(readOpengrep(JSON.stringify(report), tree).drafts[0]?.finding.rule?.id).toBe("python.lang.security.audit.subprocess-shell-true");
    expect(opengrepRuleId("opt.autopilot.scanners.opengrep-rules.")).toBe("opt.autopilot.scanners.opengrep-rules.");
    expect(opengrepRuleId("python.x")).toBe("python.x");
  });

  it("Opengrep: why it stopped, from the errors its report lists, each once", () => {
    const report = {
      results: [],
      errors: [
        { level: "error", type: ["Rule parse error", "x"], message: "\nInvalid rule schema\n  --> python/a.yaml" },
        { level: "error", type: ["Rule parse error", "x"], message: "Invalid rule schema" },
        { level: "warn", type: "Timeout", message: "" },
      ],
    };
    expect(opengrepErrors(JSON.stringify(report))).toBe("Rule parse error: Invalid rule schema | Timeout");
    expect(opengrepErrors("not json")).toBe("");
  });

  it("zizmor: a workflow finding, in its rule's words", () => {
    const parsed = readZizmor(zizmorSarif, tree);
    expect(parsed.ok).toBe(true);
    expect(parsed.drafts[0]!.finding).toMatchObject({
      kind: "workflow",
      severity: "high",
      title: "code injection via template expansion",
      place: { path: ".github/workflows/ci.yml", line: 9 },
      rule: { id: "zizmor/template-injection", url: "https://docs.zizmor.sh/audits/#template-injection" },
    });
    expect(readZizmor("[]", tree).ok).toBe(false);
  });

  it("keeps a path only when it is inside the tree", () => {
    expect(pathInTree("/work/scan/tree/a/b.js", tree)).toBe("a/b.js");
    expect(pathInTree("./a/b.js", tree)).toBe("a/b.js");
    expect(pathInTree("file:///work/scan/tree/a%20b.yml", tree)).toBe("a b.yml");
    expect(pathInTree("/etc/passwd", tree)).toBeNull();
    expect(pathInTree("../outside", tree)).toBeNull();
  });
});

describe("evidence from the tree", () => {
  it("gives the lines around a finding, cleaned, and an anchor that stays when lines move", async () => {
    writeTree(root);
    const parsed = readOpengrep(opengrepReport, root);
    const [finding] = await withEvidence(root, parsed.drafts.map((one) => ({ ...one, finding: { ...one.finding, place: { ...one.finding.place, line: 4 } }, endLine: 4 })));
    expect(finding!.place.lines).toEqual([
      { n: 1, text: "import subprocess", hit: false },
      { n: 2, text: "", hit: false },
      { n: 3, text: "def go(cmd):", hit: false },
      { n: 4, text: "    subprocess.run(cmd, shell=True)", hit: true },
    ]);
    writeFileSync(path.join(root, "app", "run.py"), `# a new first line\n${TREE_FILES["app/run.py"]}`);
    const [moved] = await withEvidence(root, parsed.drafts.map((one) => ({ ...one, finding: { ...one.finding, place: { ...one.finding.place, line: 5 } }, endLine: 5 })));
    expect(moved!.anchor).toBe(finding!.anchor);
  });

  describe("keeps no secret in the lines around a finding that is not one", () => {
    const FILE = [
      'const crypto = require("crypto");', // 1
      'const encryptionKey = "correcthorsebatterystaple";', // 2
      'const conn = "Zm9vYmFyYmF6cXV4Y29ycmVjdGhvcnNl";', // 3: what the secret scanner found
      'function run(cmd) { exec("ls " + cmd); }', // 4: the injection
      "const token = getToken();", // 5
      'function connect() { return db.open("admin", "hunter2hunter2"); }', // 6: the hard-coded credential
      "module.exports = { run, connect };", // 7
    ].join("\n");
    /** An Opengrep finding at a line of the file, with its rule's CWEs. */
    const at = (n: number, cwes: string[]) => {
      const [draft] = readOpengrep(opengrepReport, root).drafts;
      return { finding: { ...draft!.finding, place: { ...draft!.finding.place, path: "app/crypto.js", line: n }, rule: { ...draft!.finding.rule!, cwes } }, endLine: n };
    };
    /** Gitleaks' finding of line 3: a value of no known shape, as the generic rule finds one. */
    const secretAt3 = () => {
      const report = JSON.stringify([{ RuleID: "generic-api-key", Description: "Generic API Key", File: path.join(root, "app/crypto.js"), StartLine: 3, EndLine: 3, Secret: "Zm9vYmFyYmF6cXV4Y29ycmVjdGhvcnNl", Match: 'conn = "Zm9vYmFyYmF6cXV4Y29ycmVjdGhvcnNl"' }]);
      return readGitleaks(report, root, "ab12cd34ef56ab12").drafts;
    };
    const textOf = (lines: { n: number; text: string }[] | null | undefined) => Object.fromEntries((lines ?? []).map((one) => [one.n, one.text]));

    beforeEach(() => {
      mkdirSync(path.join(root, "app"), { recursive: true });
      writeFileSync(path.join(root, "app", "crypto.js"), `${FILE}\n`);
    });

    it("takes out a quoted value given to a name that reads like a secret, whatever its shape, and keeps code", async () => {
      const [injection] = await withEvidence(root, [at(4, ["CWE-78"])]);
      const text = textOf(injection!.place.lines);
      expect(JSON.stringify(injection)).not.toContain("correcthorsebatterystaple");
      expect(text[2]).toBe('const encryptionKey = "[redacted]";');
      expect(text[5]).toBe("const token = getToken();");
      // The injection's own evidence stays readable, its string literal with it.
      expect(text[4]).toBe('function run(cmd) { exec("ls " + cmd); }');
    });

    it("never keeps the text of a line the secret scanner found something on in this scan, only its number", async () => {
      const found = await withEvidence(root, [...secretAt3(), at(4, ["CWE-78"])]);
      const injection = found.find((one) => one.kind === "code")!;
      expect(JSON.stringify(found)).not.toContain("Zm9vYmFyYmF6cXV4Y29ycmVjdGhvcnNl");
      expect(textOf(injection.place.lines)[3]).toBe(SECRET_LINE_NOT_KEPT);
      expect(injection.place.lines?.map((one) => one.n)).toEqual([1, 2, 3, 4, 5, 6, 7]);
      // Without the secret scanner's finding the line is as it was: only that finding takes it out.
      const [alone] = await withEvidence(root, [at(4, ["CWE-78"])]);
      expect(textOf(alone!.place.lines)[3]).toBe('const conn = "Zm9vYmFyYmF6cXV4Y29ycmVjdGhvcnNl";');
    });

    it("keeps no string on a line whose code names a secret, whatever the finding's rule", async () => {
      writeFileSync(path.join(root, "app", "typed.ts"), ['const db_password: string = "correct horse battery staple";', 'run(cmd, "fast");'].join("\n"));
      const draft = at(2, ["CWE-78"]);
      const [near] = await withEvidence(root, [{ ...draft, finding: { ...draft.finding, place: { ...draft.finding.place, path: "app/typed.ts" } } }]);
      expect(JSON.stringify(near)).not.toContain("horse");
      expect(textOf(near!.place.lines)).toEqual({ 1: 'const db_password: string = "";', 2: 'run(cmd, "fast");' });
    });

    it("keeps nothing of a line too long to be read whole, and the control function keeps the sentence", async () => {
      const long = `VALUE=correcthorsebatterystaple; ${"echo ok; ".repeat(400)}PASSWORD=$VALUE`;
      writeFileSync(path.join(root, "app", "one.sh"), [long, "run_it"].join("\n"));
      for (const cwe of ["CWE-78", "CWE-798"]) {
        const draft = at(2, [cwe]);
        const [near] = await withEvidence(root, [{ ...draft, finding: { ...draft.finding, place: { ...draft.finding.place, path: "app/one.sh" } } }]);
        expect(JSON.stringify(near)).not.toContain("correcthorse");
        expect(textOf(near!.place.lines)).toEqual({ 1: LINE_TOO_LONG, 2: "run_it" });
        const kept = readReportedFinding(near);
        expect(typeof kept === "string" ? kept : textOf(kept.place.lines)).toEqual({ 1: LINE_TOO_LONG, 2: "run_it" });
      }
    });

    it("keeps nothing of a line too long to be read whole even when taking its strings out would shorten it", async () => {
      // An unquoted value, a string long enough that the line is too long to read, then the value under a secret's name.
      const long = `VALUE=correcthorsebatterystaple; NOTE="${"x".repeat(5_000)}"; PASSWORD=$VALUE`;
      writeFileSync(path.join(root, "app", "one.sh"), [long, "run_it"].join("\n"));
      for (const cwe of ["CWE-798", "CWE-259", "CWE-321", "CWE-78"]) {
        const draft = at(2, [cwe]);
        const [near] = await withEvidence(root, [{ ...draft, finding: { ...draft.finding, place: { ...draft.finding.place, path: "app/one.sh" } } }]);
        expect(JSON.stringify(near)).not.toContain("correcthorse");
        expect(textOf(near!.place.lines)).toEqual({ 1: LINE_TOO_LONG, 2: "run_it" });
      }
      // A line short enough to read whole is still kept, its strings taken out for a hard-coded credential.
      writeFileSync(path.join(root, "app", "one.sh"), ['NOTE="hunter2hunter2"; run "$NOTE"', "run_it"].join("\n"));
      const draft = at(2, ["CWE-798"]);
      const [short] = await withEvidence(root, [{ ...draft, finding: { ...draft.finding, place: { ...draft.finding.place, path: "app/one.sh" } } }]);
      expect(textOf(short!.place.lines)).toEqual({ 1: 'NOTE=""; run ""', 2: "run_it" });
    });

    it.each(["CWE-798", "CWE-259", "CWE-321"])("a finding about a hard-coded credential (%s) keeps its lines with every string literal taken out", async (cwe) => {
      const [credential] = await withEvidence(root, [at(6, [cwe])]);
      expect(JSON.stringify(credential)).not.toContain("hunter2hunter2");
      expect(textOf(credential!.place.lines)[6]).toBe('function connect() { return db.open("", ""); }');
      // Its anchor is of the line as written, so it is the same finding as before.
      const [before] = await withEvidence(root, [at(6, ["CWE-78"])]);
      expect(credential!.anchor).toBe(before!.anchor);
    });
  });

  it("reads nothing for a secret, and nothing through a link out of the tree", async () => {
    writeTree(root);
    const [secret] = await withEvidence(root, readGitleaks(gitleaksReport(root), root, "ab12cd34ef56ab12").drafts);
    expect(secret!.place.lines).toBeNull();
    expect(JSON.stringify(secret)).not.toContain(SECRET_LINE);
    const outside = path.join(root, "..", `outside-${path.basename(root)}`);
    mkdirSync(outside);
    writeFileSync(path.join(outside, "secret.txt"), "the worker's own file");
    try {
      symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
      symlinkSync(outside, path.join(root, "linked-dir"));
      expect(await readTreeFile(root, "link.txt", 1_000)).toBeNull();
      expect(await readTreeFile(root, "linked-dir/secret.txt", 1_000)).toBeNull();
      expect(await readTreeFile(root, "../secret.txt", 1_000)).toBeNull();
      expect((await readTreeFile(root, "Dockerfile", 1_000))?.toString()).toContain("FROM node:22");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("the publishers' formats", () => {
  it("splits NVD's feed into records however the text arrives", () => {
    const feed = JSON.stringify({
      resultsPerPage: 2,
      format: "NVD_CVE",
      version: "2.0",
      vulnerabilities: [
        {
          cve: {
            id: "CVE-2021-23337",
            vulnStatus: "Analyzed",
            published: "2021-02-15T13:15:12.560",
            lastModified: "2024-11-21T05:51:31.643",
            descriptions: [{ lang: "en", value: "Lodash versions prior to 4.17.21 are vulnerable to Command Injection {\"]" }],
            metrics: {
              cvssMetricV31: [
                { source: "nvd@nist.gov", type: "Primary", cvssData: { version: "3.1", vectorString: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H", baseScore: 7.2 } },
                { source: "report@snyk.io", type: "Secondary", cvssData: { version: "3.1", vectorString: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H", baseScore: 7.2 } },
              ],
            },
            weaknesses: [{ source: "nvd@nist.gov", type: "Primary", description: [{ lang: "en", value: "CWE-94" }] }],
          },
        },
        { cve: { id: "CVE-2020-0001", vulnStatus: "Rejected" } },
      ],
    });
    for (const size of [1, 7, 64, feed.length]) {
      const records: unknown[] = [];
      const splitter = new ArraySplitter("vulnerabilities", (text) => records.push(readNvdRecord(JSON.parse(text))));
      for (let i = 0; i < feed.length; i += size) splitter.push(feed.slice(i, i + size));
      expect(records).toHaveLength(2);
      expect(records[0]).toEqual({
        id: "CVE-2021-23337",
        cvss: [
          { score: 7.2, vector: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H", version: "3.1", by: "nvd" },
          { score: 7.2, vector: "CVSS:3.1/AV:N/AC:L/PR:H/UI:N/S:U/C:H/I:H/A:H", version: "3.1", by: "cna" },
        ],
        cwes: ["CWE-94"],
        published: "2021-02-15T13:15:12.560Z",
        modified: "2024-11-21T05:51:31.643Z",
      });
      expect(records[1]).toBeNull();
    }
  });

  it("reads CISA's catalogue", () => {
    const list = readKev({
      catalogVersion: "2026.12.10",
      vulnerabilities: [
        { cveID: "CVE-2021-44228", dateAdded: "2021-12-10", knownRansomwareCampaignUse: "Known" },
        { cveID: "not-a-cve" },
      ],
    });
    expect([...list!]).toEqual([["CVE-2021-44228", { since: "2021-12-10", ransomware: true }]]);
    expect(readKev("<html>")).toBeNull();
  });

  it("reads the record OSV publishes", () => {
    expect(readOsvRecord(LODASH_RECORD)).toMatchObject({ id: "GHSA-35jh-r3h4-6jhm", cwes: ["CWE-77", "CWE-94"], severityWord: "HIGH" });
    expect(readOsvRecord({ id: "X", withdrawn: "2024-01-01" })).toBeNull();
  });
});
