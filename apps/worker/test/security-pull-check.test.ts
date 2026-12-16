import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OSV, PULL_CHECK_BYTES, SCAN_MATCH_AGAIN, readScanReport, type PullCheckAnswer, type ReportedFinding } from "@autopilot/core/security";
import type { FindingRow } from "@autopilot/core/screens";
import { HttpError } from "@autopilot/connectors/http";
import { exec } from "../src/exec";
import { RunLog } from "../src/log";
import type { Download } from "../src/security/data-files";
import { checkBeforePull, checkOwnChange, foundAsk, pullCheckSection, type PullCheckHost } from "../src/steps/pull-check";
import type { RunnerContext } from "../src/runner";
import type { StepKit } from "../src/steps/kit";
import {
  SECRET_LINE,
  SECRET_VALUE,
  TREE_FILES,
  gitleaksReport,
  opengrepReport,
  standIns,
  trivyConfigReport,
  trivySbom,
  writeData,
  writeTree,
  zizmorSarif,
  type Behaviour,
} from "./security-fixtures";

/**
 * A coding run's check of its own change before the pull request, with stand-in programs in
 * the scanners' places and a stand-in control function. The change is a real commit in a local
 * clone; nothing reaches the network.
 */

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "autopilot-pull-check-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const SALT = "ab12cd34ef56ab12";
const REPO_ID = 4711;
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

/** The runner's clone, with the change committed. */
function clone(files: Record<string, string>): { trusted: string; commit: string } {
  const trusted = path.join(root, "trusted");
  mkdirSync(trusted);
  writeTree(trusted, files);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: trusted, env: { ...process.env, ...GIT_ENV } }).toString().trim();
  git("init", "--quiet");
  git("add", "-A");
  git("commit", "--quiet", "-m", "The change");
  return { trusted, commit: git("rev-parse", "HEAD") };
}

const CLEAN_REPORTS = {
  "gitleaks.json": "[]",
  "trivy-config.json": JSON.stringify({ SchemaVersion: 2, ArtifactName: ".", ArtifactType: "filesystem", Results: [] }),
  "trivy-sbom.json": JSON.stringify({
    bomFormat: "CycloneDX",
    specVersion: "1.6",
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
    ],
    dependencies: [
      { ref: "root", dependsOn: ["app-1"] },
      { ref: "app-1", dependsOn: ["pkg:npm/express@4.18.2"] },
    ],
  }),
  "opengrep.json": JSON.stringify({ version: "2.1.0", results: [], errors: [], paths: { scanned: [] } }),
  "zizmor.sarif": JSON.stringify({ version: "2.1.0", runs: [{ tool: { driver: { name: "zizmor", version: "1.33.1", rules: [] } }, results: [] }] }),
};

const tree = () => path.join(root, "work", "pull-check", "tree");

const FULL_REPORTS = () => ({
  "gitleaks.json": gitleaksReport(tree()),
  "trivy-config.json": trivyConfigReport,
  "trivy-sbom.json": trivySbom,
  "opengrep.json": opengrepReport,
  "zizmor.sarif": zizmorSarif,
});

const SOURCES = ["osv", "gitleaks", "trivy", "opengrep", "zizmor"];

type Say = (note: unknown) => Promise<unknown>;

const row = (change: Partial<FindingRow> = {}): FindingRow => ({
  id: `${REPO_ID}-0123456789abcdef0123`,
  kind: "dependency",
  severity: "critical",
  state: "new",
  title: "Command Injection in lodash",
  cve: "CVE-2021-23337",
  names: ["GHSA-35jh-r3h4-6jhm"],
  score: 9.8,
  exploited: false,
  package: { ecosystem: "npm", name: "lodash", found: "4.17.20", fixed: "4.17.21" },
  repo: "acme/shop",
  place: { path: "package-lock.json", line: null, url: null },
  sources: [{ key: OSV, name: "OSV" }],
  firstSeenAt: "2026-12-11T06:00:00.000Z",
  lastSeenAt: "2026-12-11T06:00:00.000Z",
  stateAt: "2026-12-11T06:00:00.000Z",
  ticket: null,
  pull: null,
  acceptedUntil: null,
  ...change,
});

function stand(options: { reports?: Record<string, string>; behave?: Partial<Record<string, Behaviour>>; sources?: string[]; check?: boolean; found?: Say; noScanner?: boolean; noData?: boolean } = {}) {
  const bin = path.join(root, "bin");
  const seen = path.join(root, "seen");
  const work = path.join(root, "work");
  mkdirSync(work);
  standIns(bin, options.reports ?? FULL_REPORTS(), options.behave ?? {}, seen);
  const data = writeData(path.join(root, "data-source"));
  const downloaded: string[] = [];
  const download: Download = async (url) => {
    const name = url.replace("https://bucket.s3.amazonaws.com/", "");
    downloaded.push(name);
    const bytes = data.pieces[name];
    return bytes ? new Response(new Uint8Array(bytes)) : new Response("missing", { status: 404 });
  };
  const said: unknown[] = [];
  const logged: string[] = [];
  const log = new RunLog(Date.now, (line) => logged.push(line));
  const startAnswer = () =>
    options.check === false
      ? { check: false }
      : {
          check: true,
          repoId: REPO_ID,
          sources: options.sources ?? SOURCES,
          data: options.noData
            ? null
            : { manifest: data.manifest, urls: Object.fromEntries(data.manifest.pieces.map((piece) => [piece.name, `https://bucket.s3.amazonaws.com/${piece.name}`])) },
          salt: SALT,
        };
  const say: Say = async (note) => {
    said.push(structuredClone(note));
    const what = (note as { what: string }).what;
    if (what === "start") return startAnswer();
    if (what === "found") return options.found ? await options.found(note) : ({ fresh: [], more: 0, notes: [] } satisfies PullCheckAnswer);
    return { ok: true };
  };
  const host: PullCheckHost = {
    exec,
    log,
    path: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    ...(options.noScanner ? {} : { scanner: { home: path.join(root, "home") } }),
    deadlineAt: Date.now() + 10 * 60_000,
    now: () => Date.now(),
    control: { say },
    workDir: work,
    git: async (cwd, args, gitOptions) => {
      const run = await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd,
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, LANG: "C.UTF-8", ...GIT_ENV },
        timeoutMs: gitOptions.timeoutMs ?? 60_000,
      });
      if (run.code !== 0) throw new Error(`${gitOptions.what} failed.`);
      return run;
    },
  };
  return { host, said, seen, downloaded, logged, download };
}

const foundOf = (said: unknown[]) => said.filter((note) => (note as { what: string }).what === "found") as Array<{ commit: string; data: string | null; scanners: Array<{ key: string; ok: boolean; note: string }>; findings: ReportedFinding[]; more: number }>;

describe("a coding run's check of its own change", () => {
  it("a clean change: every scanner runs over the commit, nothing is found, and the description says so", async () => {
    const { trusted, commit } = clone({ "package-lock.json": "{}", "src/index.js": "console.log('hi');\n" });
    const { host, said, downloaded, download } = stand({ reports: CLEAN_REPORTS });
    const outcome = await checkOwnChange(host, { repo: "acme/shop", trusted, commit, until: Date.now() + 5 * 60_000 }, { download });

    expect(outcome).toEqual({ kind: "checked", commit, answer: { fresh: [], more: 0, notes: [] } });
    expect(said.map((note) => (note as { what: string }).what)).toEqual(["start", "found"]);
    const [found] = foundOf(said);
    expect(found!.commit).toBe(commit);
    expect(found!.findings).toEqual([]);
    expect(found!.data).toBe("20261211T060000Z");
    expect(found!.scanners.map((one) => [one.key, one.ok])).toEqual([
      ["gitleaks", true],
      ["trivy", true],
      ["zizmor", true],
      ["opengrep", true],
      ["osv", true],
    ]);
    // Only the pieces the change's ecosystems need.
    expect(downloaded.sort()).toEqual(["index/cve.jsonl.gz", "osv/npm.zip"]);
    // The check's folder is gone, and the runner's clone is as it was.
    expect(existsSync(path.join(root, "work", "pull-check"))).toBe(false);
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: trusted }).toString()).toBe("");

    const section = pullCheckSection(outcome);
    expect(section).toContain("### Security check");
    expect(section).toContain(`Nothing new: the scanners found nothing this change brings in, at \`${commit.slice(0, 7)}\`.`);
  });

  it("scans the commit's files, not the clone's history or its working copy", async () => {
    const { trusted, commit } = clone({ "package-lock.json": "{}" });
    // Left in the clone after the commit: not part of the change.
    writeTree(trusted, { "uncommitted.txt": "not in the commit" });
    const { host, download } = stand({ reports: CLEAN_REPORTS, sources: ["gitleaks"] });
    let listed = "";
    const exec0 = host.exec;
    host.exec = async (command, args, options) => {
      if (command === "gitleaks") listed = execFileSync("find", [tree(), "-type", "f"]).toString();
      return await exec0(command, args, options);
    };
    await checkOwnChange(host, { repo: "acme/shop", trusted, commit, until: Date.now() + 5 * 60_000 }, { download });
    expect(listed).toContain("package-lock.json");
    expect(listed).not.toContain("uncommitted.txt");
    expect(listed).not.toMatch(/\/\.git\b/);
  });

  it("a change that adds a vulnerable package: the match is sent, and what the function says is new is listed", async () => {
    const { trusted, commit } = clone(TREE_FILES);
    const fresh = [row()];
    const { host, said, download } = stand({ found: async () => ({ fresh, more: 2, notes: [] }) });
    const outcome = await checkOwnChange(host, { repo: "acme/shop", trusted, commit, until: Date.now() + 5 * 60_000 }, { download });

    const [found] = foundOf(said);
    const lodash = found!.findings.find((one) => one.source.key === OSV)!;
    expect(lodash.vulnerability?.package).toEqual({ ecosystem: "npm", name: "lodash" });
    expect(lodash.vulnerability?.versions).toEqual(["4.17.20"]);
    // What is sent reads as a report, field by field, as the control function reads it.
    const read = readScanReport({ v: 1, repo: "acme/shop", commit, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), data: found!.data, scanners: found!.scanners, looked: [], findings: found!.findings, leftOut: 0 });
    expect(typeof read === "string" ? read : read.refused).toEqual([]);
    // No line of any file is sent.
    expect(found!.findings.every((one) => one.place.lines === null)).toBe(true);

    expect(outcome).toMatchObject({ kind: "checked", answer: { fresh, more: 2 } });
    const section = pullCheckSection(outcome);
    expect(section).toContain("This change brings in 3 findings that the repository does not have open");
    expect(section).toContain("- **Critical 9.8** · CVE-2021-23337: Command Injection in lodash · `lodash@4.17.20`, fixed in `4.17.21` · `package-lock.json`");
    expect(section).toContain("- and 2 more.");
  });

  it("a change that adds a secret: it is reported by its rule and place, and its value is never sent, logged or shown", async () => {
    const { trusted, commit } = clone(TREE_FILES);
    const secretRow = row({ kind: "secret", severity: "high", title: "GitHub Personal Access Token", cve: null, names: ["github-pat"], score: null, exploited: null, package: null, place: { path: "config/settings.py", line: 2, url: null }, sources: [{ key: "gitleaks", name: "Gitleaks" }] });
    const { host, said, logged, download } = stand({ found: async () => ({ fresh: [secretRow], more: 0, notes: [] }) });
    const outcome = await checkOwnChange(host, { repo: "acme/shop", trusted, commit, until: Date.now() + 5 * 60_000 }, { download });

    const secret = foundOf(said)[0]!.findings.find((one) => one.kind === "secret")!;
    expect(secret.place).toMatchObject({ path: "config/settings.py", line: 2, lines: null });
    expect(secret.anchor).toMatch(/^[0-9a-f]{32}$/);
    for (const text of [JSON.stringify(said), logged.join("\n"), pullCheckSection(outcome)]) {
      expect(text).not.toContain(SECRET_VALUE);
      expect(text).not.toContain(SECRET_LINE);
    }
    expect(pullCheckSection(outcome)).toContain("GitHub Personal Access Token · `config/settings.py:2`");
  });

  it.each([
    ["fails", { gitleaks: "fail" as Behaviour }, "gitleaks", "It failed with exit status 2. It said: scanning | error: it broke near [redacted]"],
    ["runs out of time", { zizmor: "hang" as Behaviour }, "zizmor", "It ran out of time."],
  ])("a scanner that %s: the rest is checked, and the description says what was not", async (_how, behave, key, note) => {
    const { trusted, commit } = clone(TREE_FILES);
    const started = Date.now();
    const { host, said, download } = stand({
      behave,
      found: async () => ({ fresh: [], more: 0, notes: [`${key} did not finish: ${note.replace(/\.$/, "")}. What it looks for was not checked.`] }),
    });
    // Little time: the check's own limit stops a scanner that hangs.
    const outcome = await checkOwnChange(host, { repo: "acme/shop", trusted, commit, until: Date.now() + 90_000 }, { download });
    expect(Date.now() - started).toBeLessThan(20_000);
    const scanners = foundOf(said)[0]!.scanners;
    expect(scanners.find((one) => one.key === key)).toMatchObject({ ok: false, note });
    expect(scanners.filter((one) => one.key !== key).every((one) => one.ok)).toBe(true);
    expect(outcome.kind).toBe("checked");
    expect(pullCheckSection(outcome)).toContain(`Not complete:\n- ${key} did not finish`);
  });

  it("with the setting off, it does nothing at all: no scanner, no copy, no more calls, nothing in the description", async () => {
    const { trusted, commit } = clone(TREE_FILES);
    const { host, said, seen, download } = stand({ check: false });
    const started: string[] = [];
    host.exec = async (command) => {
      started.push(command);
      throw new Error("nothing is started");
    };
    host.git = async () => {
      throw new Error("git is not run");
    };
    const outcome = await checkOwnChange(host, { repo: "acme/shop", trusted, commit, until: Date.now() + 5 * 60_000 }, { download });
    expect(outcome).toEqual({ kind: "off" });
    expect(said).toEqual([{ what: "start" }]);
    expect(started).toEqual([]);
    expect(existsSync(path.join(seen, "gitleaks.args"))).toBe(false);
    expect(existsSync(path.join(root, "work", "pull-check"))).toBe(false);
    expect(pullCheckSection(outcome)).toBe("");
  });

  it("without a way to talk to the control function, it does nothing", async () => {
    const { host } = stand();
    host.control = {};
    expect(await checkOwnChange(host, { repo: "acme/shop", trusted: "/nowhere", commit: "1".repeat(40), until: Date.now() + 60_000 })).toEqual({ kind: "off" });
  });

  it("the function refusing the report: the check says it could not be made, and the pull request is not held back", async () => {
    const { trusted, commit } = clone(TREE_FILES);
    const { host, said, download } = stand({
      found: async () => {
        throw new HttpError("control", 400, '{"error":"what the check found cannot be read"}');
      },
    });
    const outcome = await checkOwnChange(host, { repo: "acme/shop", trusted, commit, until: Date.now() + 5 * 60_000 }, { download });
    expect(outcome).toEqual({ kind: "failed", why: "The control function did not take what the check found." });
    expect(said.at(-1)).toEqual({ what: "failed", commit, note: "The control function did not take what the check found." });
    expect(pullCheckSection(outcome)).toContain("could not be made: The control function did not take what the check found. The pull request is opened all the same.");
  });

  it("an answer it cannot read, or a start that fails, is a check that could not be made, never a thrown error", async () => {
    const { trusted, commit } = clone(TREE_FILES);
    const { host, download } = stand({ found: async () => ({ fresh: [{ id: "not a row" }], more: 0, notes: [] }) });
    expect(await checkOwnChange(host, { repo: "acme/shop", trusted, commit, until: Date.now() + 5 * 60_000 }, { download })).toEqual({
      kind: "failed",
      why: "The control function's answer could not be read.",
    });
    host.control = {
      say: async () => {
        throw new HttpError("control", 503, "busy");
      },
    };
    expect(await checkOwnChange(host, { repo: "acme/shop", trusted, commit, until: Date.now() + 5 * 60_000 })).toEqual({
      kind: "failed",
      why: "The control function could not be asked whether to check it.",
    });
  });

  it("data gathered again while it checked: it asks again, matches again, and hands in again", async () => {
    const { trusted, commit } = clone(TREE_FILES);
    let calls = 0;
    const { host, said, download } = stand({
      found: async () => {
        calls += 1;
        if (calls === 1) throw new HttpError("control", 409, JSON.stringify({ error: SCAN_MATCH_AGAIN }));
        return { fresh: [], more: 0, notes: [] };
      },
    });
    const outcome = await checkOwnChange(host, { repo: "acme/shop", trusted, commit, until: Date.now() + 5 * 60_000 }, { download });
    expect(outcome.kind).toBe("checked");
    expect(said.map((note) => (note as { what: string }).what)).toEqual(["start", "found", "start", "found"]);
    expect(foundOf(said)[1]!.findings.some((one) => one.source.key === OSV)).toBe(true);
  });

  it("an image without the scanners' user: it says so, and checks nothing", async () => {
    const { trusted, commit } = clone(TREE_FILES);
    const { host, said } = stand({ noScanner: true });
    const outcome = await checkOwnChange(host, { repo: "acme/shop", trusted, commit, until: Date.now() + 5 * 60_000 });
    expect(outcome).toMatchObject({ kind: "failed" });
    expect(said.map((note) => (note as { what: string }).what)).toEqual(["start", "failed"]);
  });

  it("a commit it cannot copy: it says so, and leaves nothing behind", async () => {
    const { trusted } = clone(TREE_FILES);
    const { host, download } = stand();
    const outcome = await checkOwnChange(host, { repo: "acme/shop", trusted, commit: "f".repeat(40), until: Date.now() + 5 * 60_000 }, { download });
    expect(outcome).toEqual({ kind: "failed", why: "The change could not be copied for the check." });
    expect(existsSync(path.join(root, "work", "pull-check"))).toBe(false);
  });
});

describe("what a check sends and says", () => {
  const finding = (n: number, severity: ReportedFinding["severity"]): ReportedFinding => ({
    kind: "code",
    severity,
    title: `Finding ${n}`,
    detail: "x".repeat(2_000),
    why: null,
    place: { path: `src/${n}.ts`, line: 1, commit: null, note: null, lines: [{ n: 1, text: "y".repeat(500), hit: true }] },
    image: null,
    vulnerability: null,
    rule: { id: `rule-${n}`, name: `Rule ${n}`, url: null },
    anchor: `h:${n}`,
    fix: null,
    source: { key: "opengrep", ref: `rule-${n}`, url: null },
  } as unknown as ReportedFinding);

  it("sends as many findings as fit a call, the most pressing first, and counts the rest", () => {
    const findings = Array.from({ length: 200 }, (_, n) => finding(n, n === 150 ? "critical" : "low"));
    const ask = foundAsk("1".repeat(40), { scanners: [], findings, leftOut: 5, data: null });
    if (ask.what !== "found") throw new Error("not found");
    expect(Buffer.byteLength(JSON.stringify(ask))).toBeLessThanOrEqual(PULL_CHECK_BYTES);
    expect(ask.findings[0]!.title).toBe("Finding 150");
    expect(ask.findings.length).toBeGreaterThan(10);
    expect(ask.findings.length + ask.more).toBe(205);
    expect(ask.findings.every((one) => one.place.lines === null)).toBe(true);
  });

  it("writes nothing that is a link, a mention or markup of the repository's making", () => {
    const section = pullCheckSection({
      kind: "checked",
      commit: "1".repeat(40),
      answer: { fresh: [row({ title: "Ping @acme/admins <img src=x> [click](https://evil.example)", package: { ecosystem: "npm", name: "@acme/x`y", found: "1.0.0", fixed: null } })], more: 0, notes: [] },
    });
    expect(section).not.toMatch(/@acme\/admins/);
    expect(section).not.toMatch(/(^|[^\\])<img/);
    expect(section).toContain("\\<img");
    expect(section).not.toContain("](https://");
    expect(section).toContain("`@acme/xy@1.0.0`");
  });
});

describe("the runner's one call", () => {
  function kit(say: ((note: unknown) => Promise<unknown>) | undefined) {
    const emitted: unknown[] = [];
    const log = new RunLog(Date.now, () => undefined);
    const ctx = {
      control: say ? { say } : {},
      exec,
      log,
      path: process.env.PATH ?? "",
      workDir: root,
      deadlineAt: Date.now() + 60_000,
      now: () => Date.now(),
    } as unknown as RunnerContext;
    const made: Pick<StepKit, "ctx" | "events" | "git"> = {
      ctx,
      events: { emit: (event) => void emitted.push(event) } as StepKit["events"],
      git: async () => {
        throw new Error("git is not run");
      },
    };
    return { made, emitted };
  }

  it("adds nothing to the description, and shows nothing, when the repository is not checked", async () => {
    const { made, emitted } = kit(async () => ({ check: false }));
    expect(await checkBeforePull(made, { repo: "acme/shop", trusted: root, commit: "1".repeat(40), until: Date.now() + 60_000 })).toBe("");
    expect(emitted).toEqual([]);
    expect(await checkBeforePull(kit(undefined).made, { repo: "acme/shop", trusted: root, commit: "1".repeat(40), until: Date.now() + 60_000 })).toBe("");
  });

  it("never throws: a check that cannot be made is a section of the description that says so", async () => {
    const { made, emitted } = kit(async (note) => {
      if ((note as { what: string }).what === "start") return { check: true, repoId: REPO_ID, sources: [], data: null, salt: SALT };
      throw new Error("down");
    });
    const text = await checkBeforePull(made, { repo: "acme/shop", trusted: root, commit: "1".repeat(40), until: Date.now() + 60_000 });
    expect(text.startsWith("\n\n### Security check\n")).toBe(true);
    expect(text).toContain("could not be made");
    expect(emitted).toEqual([
      expect.objectContaining({ title: "Checking the change for security" }),
      expect.objectContaining({ title: "The security check could not be made" }),
    ]);
  });
});
