import { execFileSync } from "node:child_process";
import { ClaudeAccess } from "../src/claude-access";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseRunEventLine, type RunEvent } from "@autopilot/core";
import {
  SCAN_MATCH_AGAIN,
  SCAN_TITLE,
  readInventory,
  readScanReport,
  readScanResult,
  scanTitle,
  type DataManifest,
  type ScanReport,
} from "@autopilot/core/security";
import { HttpError } from "@autopilot/connectors/http";
import { RunEvents } from "../src/emit";
import { exec } from "../src/exec";
import { RunLog } from "../src/log";
import { MODES, runTaskMode, type TaskContext } from "../src/modes";
import { NO_MATCH_AGAIN, readScanInput, reportBytes, runScan } from "../src/modes/scan";
import { sha256Of, type Download, type Upload } from "../src/security/data-files";
import { scanTree, type TreeScan } from "../src/security/scan-tree";
import { closedOnTheWay, layOut, type ScannerHost } from "../src/security/scanner";
import {
  SECRET_VALUE,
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
 * A scan, with stand-in programs in the scanners' places: each writes its real report format,
 * or fails, runs out of time, or writes rubbish. Nothing here reaches the network: the
 * repository is a local one, and the control function and the bucket are stand-ins too.
 */

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "autopilot-security-scan-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const SALT = "ab12cd34ef56ab12";
const COMMIT = "1".repeat(40);

/** The stand-ins' reports, with the tree's own path in Gitleaks' (it writes full paths). */
function reportsFor(tree: string): Record<string, string> {
  return {
    "gitleaks.json": gitleaksReport(tree),
    "trivy-config.json": trivyConfigReport,
    "trivy-sbom.json": trivySbom,
    "opengrep.json": opengrepReport,
    "zizmor.sarif": zizmorSarif,
  };
}

async function treeScan(behave: Partial<Record<string, Behaviour>> = {}, change: Partial<TreeScan> = {}, launcher?: string) {
  const bin = path.join(root, "bin");
  const seen = path.join(root, "seen");
  const work = path.join(root, "work");
  mkdirSync(work);
  const logged: string[] = [];
  const log = new RunLog(Date.now, (line) => logged.push(line));
  const host: ScannerHost = {
    exec,
    log,
    path: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    scanner: { home: path.join(root, "home"), ...(launcher !== undefined ? { noNetwork: launcher } : {}) },
    deadlineAt: Date.now() + 10 * 60_000,
    now: () => Date.now(),
  };
  const folders = await layOut(host, work);
  writeTree(folders.tree);
  standIns(bin, reportsFor(folders.tree), behave, seen);
  writeData(folders.data);
  const scanned = await scanTree(host, folders, {
    repo: "acme/shop",
    commit: COMMIT,
    sources: ["osv", "gitleaks", "trivy", "opengrep", "zizmor"],
    data: "20261211T060000Z",
    salt: SALT,
    until: Date.now() + 10 * 60_000,
    ...change,
  });
  return { scanned, folders, seen, log, logged };
}

/**
 * A stand-in for the image's no-network launcher: it notes each program it starts and starts it.
 * `check` is what it answers to --check: 0 where the machine takes the filter, 70 where it does not.
 */
function standInLauncher(check: number): { file: string; launched: () => string[] } {
  const file = path.join(root, "no-network");
  const list = path.join(root, "launched");
  writeFileSync(
    file,
    [
      "#!/bin/sh",
      `if [ "$1" = "--check" ]; then [ ${check} -eq 0 ] || echo "no-network: the filter could not be installed: Invalid argument" >&2; exit ${check}; fi`,
      `echo "$1" >> "${list}"`,
      'exec "$@"',
    ].join("\n"),
  );
  chmodSync(file, 0o755);
  return { file, launched: () => (existsSync(list) ? readFileSync(list, "utf8").trim().split("\n") : []) };
}

/** The report a scan would hand in, as the control function reads it. */
function asRead(scanned: Awaited<ReturnType<typeof treeScan>>["scanned"]) {
  const report: ScanReport = {
    v: 1,
    repo: "acme/shop",
    commit: COMMIT,
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
    data: scanned.data,
    scanners: scanned.scanners,
    looked: scanned.looked,
    findings: scanned.findings,
    leftOut: scanned.leftOut,
  };
  const read = readScanReport(JSON.parse(reportBytes(report).toString()));
  if (typeof read === "string") throw new Error(read);
  return read;
}

describe("scanning a tree", () => {
  it("runs every scanner that is on, offline, and turns each report into findings the control function reads", async () => {
    const { scanned, seen } = await treeScan();
    expect(scanned.scanners.map((one) => [one.key, one.ok])).toEqual([
      ["gitleaks", true],
      ["trivy", true],
      ["zizmor", true],
      ["opengrep", true],
      ["osv", true],
    ]);
    expect(scanned.scanners.find((one) => one.key === "trivy")?.version).toBe("0.77.0");
    expect(scanned.looked.sort()).toEqual(["code", "dependency", "image", "secret", "workflow"]);
    expect(scanned.data).toBe("20261211T060000Z");
    expect(scanned.findings.map((one) => `${one.source.key} ${one.kind}`).sort()).toEqual([
      "gitleaks secret",
      "opengrep code",
      "osv dependency",
      "trivy image",
      "zizmor workflow",
    ]);
    expect(scanned.inventory?.packages.map((one) => `${one.name}@${one.version}`).sort()).toEqual([
      "@babel/core@7.0.0",
      "actions/setup-node@4.2.0",
      "express@4.18.2",
      "lodash@4.17.20",
      "some/action@1.2.3",
    ]);
    const read = asRead(scanned);
    expect(read.refused).toEqual([]);
    expect(read.report.findings).toHaveLength(5);
    expect(read.report.scanners.every((one) => one.ok)).toBe(true);

    // Offline switches on every scanner; Opengrep's rules only from the image.
    const args = (name: string) => readFileSync(path.join(seen, `${name}.args`), "utf8");
    expect(args("trivy")).toContain("--skip-db-update");
    expect(args("trivy")).toContain("--offline-scan");
    expect(args("trivy")).toContain("--skip-check-update");
    expect(args("zizmor")).toContain("--offline");
    expect(args("opengrep")).toContain("--config /opt/autopilot/scanners/opengrep-rules");
    // Opengrep 2.1.0 knows neither, and ends at an option it does not know.
    expect(args("opengrep")).not.toMatch(/--metrics|--disable-version-check/);
    expect(args("opengrep")).not.toMatch(/--config[= ]auto\b/);
    // Nothing of the runner's environment reaches a scanner.
    for (const name of ["gitleaks", "trivy", "opengrep", "zizmor"]) {
      const env = readFileSync(path.join(seen, `${name}.env`), "utf8");
      expect(env).not.toMatch(/TOKEN|AUTOPILOT_|AWS_|GITHUB_/);
    }
  });

  it("never lets a secret's value or its line out, and leaves no report of it behind", async () => {
    const { scanned, folders } = await treeScan();
    const all = JSON.stringify(scanned);
    expect(all).not.toContain(SECRET_VALUE);
    expect(all).not.toContain("GITHUB_TOKEN =");
    const secret = scanned.findings.find((one) => one.kind === "secret")!;
    expect(secret.place.lines).toBeNull();
    expect(secret.anchor).toMatch(/^[0-9a-f]{32}$/);
    expect(existsSync(path.join(folders.out, "gitleaks.json"))).toBe(false);
    expect(readdirSync(folders.out).filter((name) => name !== "tmp")).toEqual([]);
  });

  it.each([
    ["fail", "It failed with exit status 2. It said: scanning | error: it broke near [redacted]"],
    ["rubbish", "Its report could not be read."],
  ] as const)("a scanner that does %s does not speak for the scan, and the rest go on", async (how, note) => {
    const { scanned } = await treeScan({ opengrep: how, gitleaks: how });
    for (const key of ["opengrep", "gitleaks"]) expect(scanned.scanners.find((one) => one.key === key)).toMatchObject({ ok: false, note });
    expect(scanned.scanners.filter((one) => one.ok).map((one) => one.key)).toEqual(["trivy", "zizmor", "osv"]);
    expect(scanned.looked).not.toContain("code");
    expect(scanned.looked).not.toContain("secret");
    expect(scanned.findings.map((one) => one.source.key).sort()).toEqual(["osv", "trivy", "zizmor"]);
    expect(asRead(scanned).report.scanners.find((one) => one.key === "opengrep")?.ok).toBe(false);
  });

  it("a scanner that runs out of time is stopped and said to have done so", async () => {
    const started = Date.now();
    const { scanned } = await treeScan({ zizmor: "hang" }, { sources: ["zizmor"], until: Date.now() + 1_000 });
    expect(scanned.scanners).toEqual([expect.objectContaining({ key: "zizmor", ok: false, note: "It ran out of time." })]);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("runs no scanner that is off, and matches nothing while OSV is off", async () => {
    const { scanned, seen } = await treeScan({}, { sources: ["trivy"] });
    expect(scanned.scanners.map((one) => one.key)).toEqual(["trivy"]);
    expect(existsSync(path.join(seen, "gitleaks.args"))).toBe(false);
    expect(scanned.data).toBeNull();
    // The packages are listed all the same, for the next match.
    expect(scanned.inventory?.packages.length).toBe(5);
  });

  it("without data, lists the packages and says nothing was matched", async () => {
    const { scanned } = await treeScan({}, { sources: ["osv"], data: null });
    expect(scanned.scanners).toEqual([expect.objectContaining({ key: "osv", ok: false, note: expect.stringContaining("No vulnerability data") })]);
    expect(scanned.inventory).not.toBeNull();
    expect(scanned.findings).toEqual([]);
  });

  it("when the packages cannot be listed, OSV does not speak for the scan", async () => {
    const { scanned } = await treeScan({ "trivy-fs": "fail" }, { sources: ["osv"] });
    expect(scanned.inventory).toBeNull();
    expect(scanned.scanners).toEqual([expect.objectContaining({ key: "osv", ok: false, note: expect.stringContaining("could not be listed") })]);
  });

  describe("cut off from the network", () => {
    const CUT_OFF = "The scanners run cut off from the network.";
    const NOT_CUT_OFF = /^The scanners could not be cut off from the network on this machine: (.+)\. They ran offline by their own switches only\.$/;

    it("starts every scanner through the launcher where the machine takes its filter, and says so once", async () => {
      const launcher = standInLauncher(0);
      const { scanned, logged } = await treeScan({}, {}, launcher.file);
      expect(scanned.scanners.every((one) => one.ok)).toBe(true);
      // Every scanner, and Trivy's listing of the packages, went through it.
      expect(launcher.launched().sort()).toEqual(["gitleaks", "opengrep", "trivy", "trivy", "zizmor"]);
      expect(logged.filter((line) => line.includes(CUT_OFF))).toHaveLength(1);
      expect(logged.join("\n")).not.toContain("could not be cut off");
      expect(scanned.notCutOff).toBeUndefined();
    });

    it("runs the scanners as before where the machine refuses the filter, and says why once, in the log and on the scan", async () => {
      const launcher = standInLauncher(70);
      const { scanned, logged } = await treeScan({}, {}, launcher.file);
      expect(scanned.scanners.every((one) => one.ok)).toBe(true);
      expect(launcher.launched()).toEqual([]);
      const said = logged.filter((line) => line.includes("could not be cut off"));
      expect(said).toHaveLength(1);
      expect(scanned.notCutOff).toMatch(NOT_CUT_OFF);
      expect(scanned.notCutOff).toContain("the filter could not be installed: Invalid argument");
      expect(said[0]).toContain(scanned.notCutOff);
    });

    it("runs the scanners as before in an image without the launcher, and says so", async () => {
      for (const launcher of [undefined, path.join(root, "nowhere", "no-network")]) {
        rmSync(path.join(root, "work"), { recursive: true, force: true });
        rmSync(path.join(root, "bin"), { recursive: true, force: true });
        const { scanned, logged } = await treeScan({}, {}, launcher);
        expect(scanned.scanners.every((one) => one.ok)).toBe(true);
        expect(scanned.notCutOff).toMatch(NOT_CUT_OFF);
        expect(logged.filter((line) => line.includes("could not be cut off"))).toHaveLength(1);
      }
    });
  });

  it("asks its caller for the data once it knows the ecosystems", async () => {
    const asked: string[][] = [];
    const { scanned } = await treeScan({}, {
      sources: ["osv"],
      data: null,
      ready: async (ecosystems) => {
        asked.push([...ecosystems]);
        return "20261211T060000Z";
      },
    });
    expect(asked).toEqual([["GitHub Actions", "npm"]]);
    expect(scanned.findings).toHaveLength(1);
  });
});

/** A repository with one commit, served from a folder: the scan fetches it as it would GitHub's. */
function localRepository(): { url: string; commit: string } {
  const source = path.join(root, "source");
  mkdirSync(source);
  writeTree(source);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd: source, encoding: "utf8" }).trim();
  git("init", "--quiet");
  git("add", ".");
  git("commit", "--quiet", "-m", "first");
  return { url: source, commit: git("rev-parse", "HEAD") };
}

interface Stand {
  ctx: TaskContext;
  results: unknown[];
  uploads: { what: string; body: Buffer }[];
  events: () => RunEvent[];
  inputs: number;
}

function scanTask(input: unknown, change: { result?: (n: number) => void; inputs?: (n: number) => unknown } = {}): Stand {
  const bin = path.join(root, "bin");
  const lines: string[] = [];
  const log = new RunLog(Date.now, () => undefined);
  const stand: Stand = { ctx: undefined as never, results: [], uploads: [], events: () => lines.map((line) => parseRunEventLine(line) as RunEvent), inputs: 0 };
  let asked: { what: string; bytes: number } | null = null;
  stand.ctx = {
    control: {
      input: async () => {
        stand.inputs += 1;
        return change.inputs?.(stand.inputs) ?? input;
      },
      result: async (result) => {
        stand.results.push(structuredClone(result));
        change.result?.(stand.results.length);
      },
      uploadUrl: async () => null,
      uploadFor: async (what) => {
        asked = what;
        return { url: `https://bucket.s3.amazonaws.com/${what.what}`, contentType: "application/json", bytes: what.bytes };
      },
      say: async () => ({}),
    },
    exec,
    log,
    events: new RunEvents("0123456789ab", log, (line) => lines.push(line)),
    // Made as every task's is (workdir.ts): closed to everybody but the runner.
    workDir: mkdtempSync(path.join(root, "run-")),
    home: path.join(root, "home"),
    path: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    agent: { home: path.join(root, "home") },
    reviewer: { home: path.join(root, "home") },
    scanner: { home: path.join(root, "home") },
    claudeCommand: ["false"],
    codexCommand: ["false"],
    claude: ClaudeAccess.direct("unused"),
    mcpTokens: {},
    deadlineAt: Date.now() + 10 * 60_000,
    now: () => Date.now(),
    stopRequested: () => false,
  };
  const upload: Upload = async (_url, headers, body) => {
    expect(headers["content-length"]).toBe(String(asked?.bytes));
    stand.uploads.push({ what: asked!.what, body: Buffer.isBuffer(body) ? body : readFileSync(body.file) });
    return { ok: true, status: 200 };
  };
  (stand as Stand & { upload: Upload }).upload = upload;
  return stand;
}

describe("a scan of a repository", () => {
  const dataDir = () => path.join(root, "published");

  function inputFor(repo: { url: string; commit: string }, manifest: DataManifest | null) {
    return {
      kind: "scan",
      repo: "acme/shop",
      repoId: 42,
      commit: repo.commit,
      cloneUrl: repo.url,
      github: { token: "ghs_readsOneRepositoryOnly0123456789", expiresAt: "2026-12-11T07:00:00Z" },
      sources: ["osv", "gitleaks", "trivy", "opengrep", "zizmor"],
      data: manifest ? { manifest, urls: Object.fromEntries(manifest.pieces.map((one) => [one.name, `https://bucket.s3.amazonaws.com/${one.name}`])) } : null,
      salt: SALT,
    };
  }

  /** Serves the published data's pieces, by the name at the end of the address. */
  const served =
    (pieces: Record<string, Buffer>, log: string[] = []): Download =>
    async (url) => {
      const name = url.replace("https://bucket.s3.amazonaws.com/", "");
      log.push(name);
      const bytes = pieces[name];
      return bytes ? new Response(new Uint8Array(bytes)) : new Response("missing", { status: 404 });
    };

  it("fetches the commit, scans it, uploads the report and the inventory, and hands in the result", async () => {
    const repo = localRepository();
    mkdirSync(dataDir());
    const { manifest, pieces } = writeData(dataDir());
    const stand = scanTask(inputFor(repo, manifest));
    // The scanners' reports need the tree's path: it is the scan's own, under its work folder.
    standIns(path.join(root, "bin"), reportsFor(path.join(stand.ctx.workDir, "scan", "tree")), {}, path.join(root, "seen"));
    const downloaded: string[] = [];
    const code = await runScan(stand.ctx, {
      allowLocalRemote: true,
      download: served(pieces, downloaded),
      upload: (stand as Stand & { upload: Upload }).upload,
    });
    expect(code).toBe(0);
    // Only what the tree's ecosystems need: npm's archive and the index.
    expect(downloaded.sort()).toEqual(["index/cve.jsonl.gz", "osv/npm.zip"]);
    expect(stand.inputs).toBe(2);

    expect(stand.uploads.map((one) => one.what)).toEqual(["inventory", "report"]);
    const [inventory, report] = stand.uploads;
    expect(stand.results).toHaveLength(1);
    const result = readScanResult(stand.results[0]);
    expect(result).toMatchObject({ status: "done", report: { bytes: report!.body.length, sha256: sha256Of(report!.body) } });
    expect(result?.inventory).toEqual({ bytes: inventory!.body.length, sha256: sha256Of(inventory!.body) });
    expect(result?.summary).toMatch(/^5 findings: 1 critical|^5 findings/);
    // This stand-in has no launcher: the scan says, after its counts, that its scanners were not cut off.
    expect(result?.summary).toMatch(/ The scanners could not be cut off from the network on this machine: the worker image has no launcher for them\. They ran offline by their own switches only\.$/);

    const read = readScanReport(JSON.parse(report!.body.toString()));
    if (typeof read === "string") throw new Error(read);
    expect(read.report).toMatchObject({ repo: "acme/shop", commit: repo.commit, data: manifest.version });
    expect(read.report.findings).toHaveLength(5);
    expect(read.refused).toEqual([]);
    expect(typeof readInventory(JSON.parse(inventory!.body.toString()))).not.toBe("string");
    // Neither the secret nor the token went anywhere.
    for (const sent of [...stand.uploads.map((one) => one.body.toString()), JSON.stringify(stand.results)]) {
      expect(sent).not.toContain(SECRET_VALUE);
      expect(sent).not.toContain("ghs_readsOneRepositoryOnly");
    }
    for (const name of ["gitleaks", "trivy", "opengrep", "zizmor"]) {
      expect(readFileSync(path.join(root, "seen", `${name}.env`), "utf8")).not.toContain("ghs_readsOneRepositoryOnly");
    }
    // The tree held files and nothing of git; the scanners' folder is gone.
    expect(existsSync(path.join(stand.ctx.workDir, "scan", "tree", ".git"))).toBe(false);
    expect(existsSync(path.join(stand.ctx.workDir, "scan", "out"))).toBe(false);

    const events = stand.events();
    expect(events[0]).toMatchObject({ kind: "run", title: SCAN_TITLE });
    expect(events[1]).toMatchObject({ kind: "run", title: scanTitle("acme/shop") });
    expect(events.at(-1)).toMatchObject({ kind: "end", status: "done", title: "Scanned acme/shop" });
  });

  it("opens the task's closed work folder for the scanners' user to pass through, as a coding run does for the agent", async () => {
    const repo = localRepository();
    mkdirSync(dataDir());
    const { manifest, pieces } = writeData(dataDir());
    const stand = scanTask(inputFor(repo, manifest));
    expect(statSync(stand.ctx.workDir).mode & 0o777).toBe(0o700);
    standIns(path.join(root, "bin"), reportsFor(path.join(stand.ctx.workDir, "scan", "tree")), {}, path.join(root, "seen"));
    expect(await runScan(stand.ctx, { allowLocalRemote: true, download: served(pieces), upload: (stand as Stand & { upload: Upload }).upload })).toBe(0);
    // Every folder from the task's work folder down to the scanners' own may be passed through.
    expect(statSync(stand.ctx.workDir).mode & 0o001).toBe(0o001);
    expect(await closedOnTheWay(stand.ctx.workDir)).not.toBe(stand.ctx.workDir);
  });

  it("matches again, without running the scanners again, when the data changed while it ran", async () => {
    const repo = localRepository();
    mkdirSync(dataDir());
    const first = writeData(dataDir(), "20261211T060000Z");
    const newer = { ...first.manifest, version: "20261211T120000Z" };
    const stand = scanTask(inputFor(repo, first.manifest), {
      inputs: (n) => inputFor(repo, n <= 2 ? first.manifest : newer),
      result: (n) => {
        if (n === 1) throw new HttpError("The control function", 409, JSON.stringify({ error: SCAN_MATCH_AGAIN }));
      },
    });
    standIns(path.join(root, "bin"), reportsFor(path.join(stand.ctx.workDir, "scan", "tree")), {}, path.join(root, "seen"));
    const code = await runScan(stand.ctx, { allowLocalRemote: true, download: served(first.pieces), upload: (stand as Stand & { upload: Upload }).upload });
    expect(code).toBe(0);
    expect(stand.results).toHaveLength(2);
    expect(stand.uploads.map((one) => one.what)).toEqual(["inventory", "report", "report"]);
    const second = readScanReport(JSON.parse(stand.uploads[2]!.body.toString()));
    if (typeof second === "string") throw new Error(second);
    expect(second.report.data).toBe("20261211T120000Z");
    expect(second.report.findings).toHaveLength(5);
    // Each scanner ran once.
    expect(readFileSync(path.join(root, "seen", "opengrep.args"), "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("says plainly that it could not match again when told to and its packages were never listed", async () => {
    const repo = localRepository();
    mkdirSync(dataDir());
    const first = writeData(dataDir(), "20261211T060000Z");
    const stand = scanTask(inputFor(repo, first.manifest), {
      result: (n) => {
        if (n === 1) throw new HttpError("The control function", 409, JSON.stringify({ error: SCAN_MATCH_AGAIN, data: "20261212T041550Z" }));
      },
    });
    standIns(path.join(root, "bin"), reportsFor(path.join(stand.ctx.workDir, "scan", "tree")), { "trivy-fs": "fail" }, path.join(root, "seen"));
    const code = await runScan(stand.ctx, { allowLocalRemote: true, download: served(first.pieces), upload: (stand as Stand & { upload: Upload }).upload });
    expect(code).toBe(1);
    const last = stand.results.at(-1) as { status: string; summary: string };
    expect(last.status).toBe("failed");
    expect(last.summary).toContain(NO_MATCH_AGAIN);
    expect(last.summary).not.toContain("409");
  });

  it("fails, saying why and uploading nothing, on an input it cannot use", async () => {
    const stand = scanTask({ kind: "scan", repo: "acme/shop", repoId: 42, commit: "nope" });
    expect(await runTaskMode(MODES.scan, stand.ctx)).toBe(1);
    expect(stand.uploads).toEqual([]);
    expect(stand.results).toEqual([{ status: "failed", summary: expect.stringContaining("it names no commit"), report: null, inventory: null }]);
    expect(stand.events().at(-1)).toMatchObject({ kind: "end", status: "failed" });
  });

  it("fails when the commit cannot be fetched, and hands in no report", async () => {
    const stand = scanTask({ ...inputFor({ url: path.join(root, "nowhere"), commit: COMMIT }, null) });
    standIns(path.join(root, "bin"), {}, {}, path.join(root, "seen"));
    expect(await runScan(stand.ctx, { allowLocalRemote: true })).toBe(1);
    expect(stand.results).toEqual([{ status: "failed", summary: expect.stringContaining("Fetching"), report: null, inventory: null }]);
    expect(JSON.stringify(stand.results)).not.toContain("ghs_readsOneRepositoryOnly");
  });

  it("checks its input: only the repository's own address on GitHub, a real commit, a salt", () => {
    const good = { kind: "scan", repo: "acme/shop", repoId: 42, commit: COMMIT, cloneUrl: "https://github.com/acme/shop.git", github: { token: "t" }, sources: ["osv", 7], data: null, salt: SALT };
    expect(readScanInput(good)).toMatchObject({ repo: "acme/shop", sources: ["osv"], data: null });
    expect(readScanInput({ ...good, cloneUrl: "https://evil.example/acme/shop.git" })).toBe("its clone address is not the repository's on GitHub");
    expect(readScanInput({ ...good, repo: "acme/../etc" })).toBe("it names no repository");
    expect(readScanInput({ ...good, salt: "" })).toBe("it has no salt");
    expect(readScanInput({ ...good, data: { manifest: { v: 2 }, urls: {} } })).toMatch(/^its data cannot be read/);
  });

  it("cuts a report that is too large, the least pressing first, and counts what it left out", () => {
    const finding = (severity: "critical" | "low", n: number) => ({
      kind: "code" as const,
      severity,
      title: `t${n}`,
      detail: "x".repeat(1_000),
      why: null,
      place: { path: "a.js", line: n, commit: null, note: null, lines: null },
      image: null,
      vulnerability: null,
      rule: { id: "r", name: "r", url: null, cwes: [] },
      anchor: String(n),
      fix: null,
      source: { key: "opengrep", ref: null, url: null },
    });
    const findings = Array.from({ length: 20 }, (_, n) => finding(n % 2 === 0 ? "low" : "critical", n));
    const scanners = [
      { key: "opengrep", version: "1", ok: true, note: "", seconds: 1 },
      { key: "gitleaks", version: "1", ok: true, note: "", seconds: 1 },
    ];
    const report: ScanReport = { v: 1, repo: "a/b", commit: COMMIT, startedAt: "x", endedAt: "x", data: null, scanners, looked: [], findings, leftOut: 0 };
    const cut = JSON.parse(reportBytes(report, 12_000).toString()) as ScanReport;
    expect(cut.findings.length).toBeLessThan(20);
    expect(cut.findings.length + cut.leftOut).toBe(20);
    expect(cut.findings.every((one) => one.severity === "critical")).toBe(true);
    // A cut for size is nobody's failure: the scanner it was cut from ends partial, said in a line; the others are as they were.
    expect(cut.scanners[0]).toMatchObject({ key: "opengrep", ok: false, partial: true, note: `${cut.leftOut} findings of Opengrep were left out: there were more than a scan hands in.` });
    expect(cut.scanners[1]).toMatchObject({ key: "gitleaks", ok: true });
    // What it looked for is said again from the scanners as they ended: no longer the code it was cut from.
    expect(JSON.parse(reportBytes({ ...report, looked: ["code", "secret"] }, 12_000).toString()).looked).toEqual(["secret"]);
  });

  it("never hands in a cut report over the limit, however many scanners its cut says it of", () => {
    const keys = ["opengrep", "trivy", "zizmor", "osv", "gitleaks"];
    const finding = (n: number) => ({
      kind: "code" as const,
      severity: (n % 3 === 0 ? "high" : "low") as "high" | "low",
      title: `t${n}`,
      detail: "x".repeat(200 + (n % 7) * 13),
      why: null,
      place: { path: "a.js", line: n + 1, commit: null, note: null, lines: null },
      image: null,
      vulnerability: null,
      rule: { id: "r", name: "r", url: null, cwes: [] },
      anchor: String(n),
      fix: null,
      source: { key: keys[n % keys.length]!, ref: null, url: null },
    });
    const findings = Array.from({ length: 40 }, (_, n) => finding(n));
    const scanners = keys.map((key) => ({ key, version: "1", ok: true, note: "", seconds: 1 }));
    const report: ScanReport = { v: 1, repo: "a/b", commit: COMMIT, startedAt: "x", endedAt: "x", data: null, scanners, looked: [], findings, leftOut: 0 };
    const whole = Buffer.byteLength(JSON.stringify(report));
    const over: number[] = [];
    for (let max = 2_000; max < whole; max += 7) {
      const bytes = reportBytes(report, max);
      if (bytes.length > max) over.push(max);
      const cut = JSON.parse(bytes.toString()) as ScanReport;
      expect(cut.findings.length + cut.leftOut).toBe(40);
    }
    expect(over).toEqual([]);
  });
});
