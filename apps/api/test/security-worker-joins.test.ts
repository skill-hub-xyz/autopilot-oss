import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isRecord, signRunToken, type CodeClaims } from "@autopilot/core";
import { SECURITY_KEYS, pullCheckBranchKey, readDataManifest, readGatheringDoc, readSummaryDoc, type FindingsDoc, type SeenRepository } from "@autopilot/core/security";
import type { FetchLike } from "@autopilot/connectors/http";
import { launchScan } from "../src/web/security/scans";
import { securityPort } from "../src/web/security/port";
import { controlClient, taskControlClient } from "../../worker/src/control";
import { checkOwnChange, pullCheckSection } from "../../worker/src/steps/pull-check";
import { ClaudeAccess } from "../../worker/src/claude-access";
import { RunEvents } from "../../worker/src/emit";
import { exec } from "../../worker/src/exec";
import { RunLog } from "../../worker/src/log";
import { taskRunId, type TaskContext } from "../../worker/src/modes";
import { runScan } from "../../worker/src/modes/scan";
import {
  SECRET_VALUE,
  gitleaksReport,
  opengrepReport,
  standIns,
  trivyConfigReport,
  trivySbom,
  writeTree,
  zizmorSarif,
} from "../../worker/test/security-fixtures";
import { BASE, NOW, RUN_KEY, checkedKey, http, httpEvent, securityObjects, securityPortWith, setup } from "./world";

/**
 * The worker's side of Security against the control function's, each built against a stand-in
 * for the other. Here neither stands in: the function's launcher starts the tasks, the worker's
 * own code reads their environment, scans with stand-in scanners (the image's are built in CI),
 * and calls the function through its real router with the token the launcher gave it.
 */

let root: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "autopilot-security-joins-")));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const SHOP: SeenRepository = {
  id: 4711,
  owner: "acme",
  name: "shop",
  fullName: "acme/shop",
  defaultBranch: "main",
  private: true,
  archived: false,
  installationId: 9,
  language: null,
  pushedAt: null,
};

/** The repository the scan fetches, made here: the function's input names GitHub, which a test cannot reach. */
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

const S3 = "https://bucket.s3.us-east-1.amazonaws.com/";

function functionWithBucket(commit: string) {
  const made = setup({});
  const objects = securityObjects();
  // An address the worker takes: S3's shape. What is put there lands in the stand-in bucket.
  objects.uploadUrl = async (key) => `${S3}${checkedKey(key)}`;
  made.deps.ui.security = securityPortWith(objects, [SHOP], {
    head: async () => commit,
    alerts: async () => ({ ok: true, note: "", findings: [] }),
  });
  return { ...made, objects, saved: objects.saved };
}

describe("a task's run id (join g)", () => {
  it("is what the launcher sets, what the worker keeps, and what a manifest must name", async () => {
    const fn = functionWithBucket("1".repeat(40));
    const start = await launchScan(fn.deps, { repository: SHOP, trigger: "person", by: "octo-cat", baseUrl: BASE });
    expect("started" in start).toBe(true);
    const byKind = Object.fromEntries(fn.launches.map((one) => [one.environment.AUTOPILOT_TASK_KIND, one.environment]));
    // The scan: its run id as the summary claims it.
    const scanId = readSummaryDoc(fn.saved.get(SECURITY_KEYS.summary)).repositories[String(SHOP.id)]!.going!.runId;
    expect(taskRunId(byKind.scan!)).toBe(scanId);
    // The gathering started beside it: the worker names it in its manifest, and the function reads that.
    const gatherId = readGatheringDoc(fn.saved.get(SECURITY_KEYS.gathering)).going!.runId;
    expect(taskRunId(byKind.advisories!)).toBe(gatherId);
    const manifest = readDataManifest({ v: 1, version: "20270101T000000Z", builtAt: "2027-01-01T00:00:00.000Z", runId: taskRunId(byKind.advisories!), sources: [], pieces: [] });
    expect(manifest).toMatchObject({ runId: gatherId });
    // The real port's ids are of the same shape.
    const real = securityPort({ objects: null } as never).randomHex(6);
    expect(taskRunId({ AUTOPILOT_RUN_ID: real })).toBe(real);
  });
});

describe("what a scan hands in (join h)", () => {
  it("is built by the worker's code and taken by the function's checks, merged, and nothing of a secret kept", async () => {
    const repo = localRepository();
    const fn = functionWithBucket(repo.commit);
    const start = await launchScan(fn.deps, { repository: SHOP, trigger: "person", by: "octo-cat", baseUrl: BASE });
    expect("started" in start).toBe(true);
    const env = fn.launches.find((one) => one.environment.AUTOPILOT_TASK_KIND === "scan")!.environment;
    expect(env.AUTOPILOT_CONTROL_URL).toBe(BASE);

    // The worker's calls go through the function's own router, with the launcher's token.
    const fetchImpl: FetchLike = async (url, init) => {
      const at = new URL(String(url));
      const headers: Record<string, string> = {};
      new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).forEach((value, name) => (headers[name] = value));
      const answer = await http(httpEvent(init?.method ?? "GET", `${at.pathname}${at.search}`, String(init?.body ?? ""), headers), fn.deps);
      return new Response(answer.body, { status: answer.statusCode, headers: { "content-type": "application/json" } });
    };
    const client = taskControlClient(env.AUTOPILOT_CONTROL_URL!, env.AUTOPILOT_RUN_TOKEN!, { fetchImpl, sleep: async () => undefined });
    const control: TaskContext["control"] = {
      ...client,
      // Only the clone address is the test's own: the rest of the input is the function's.
      input: async () => {
        const input = await client.input();
        return isRecord(input) ? { ...input, cloneUrl: repo.url } : input;
      },
    };
    const uploaded: string[] = [];
    const upload = async (url: string, _headers: Record<string, string>, body: Buffer | { file: string }) => {
      const key = url.slice(S3.length).split("?")[0]!;
      uploaded.push(key);
      fn.saved.set(key, (Buffer.isBuffer(body) ? body : Buffer.alloc(0)).toString("utf8"));
      return { ok: true, status: 200 };
    };

    const bin = path.join(root, "bin");
    const work = path.join(root, "work");
    mkdirSync(work, { recursive: true });
    const tree = path.join(work, "scan", "tree");
    standIns(
      bin,
      { "gitleaks.json": gitleaksReport(tree), "trivy-config.json": trivyConfigReport, "trivy-sbom.json": trivySbom, "opengrep.json": opengrepReport, "zizmor.sarif": zizmorSarif },
      {},
      path.join(root, "seen"),
    );
    const log = new RunLog(Date.now, () => undefined);
    const ctx: TaskContext = {
      control,
      exec,
      log,
      events: new RunEvents(taskRunId(env), log, () => undefined),
      runId: taskRunId(env),
      workDir: work,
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
    } as TaskContext;

    expect(await runScan(ctx, { allowLocalRemote: true, upload: upload as never })).toBe(0);
    expect(uploaded.sort()).toEqual([
      SECURITY_KEYS.upload(taskRunId(env), "inventory.json"),
      SECURITY_KEYS.upload(taskRunId(env), "report.json"),
    ].sort());

    // The function took the result: the scan is over, its findings are merged, its inventory kept.
    const entry = readSummaryDoc(fn.saved.get(SECURITY_KEYS.summary)).repositories[String(SHOP.id)]!;
    expect(entry.going).toBeNull();
    // No data was gathered yet: OSV matched nothing, and the scan says it is not complete.
    expect(entry.lastScan).toMatchObject({ runId: taskRunId(env), ok: false, commit: repo.commit, trigger: "person", by: "octo-cat" });
    expect(entry.lastScan?.detail).toMatch(/^osv did not finish: No vulnerability data/);
    const findings = (fn.saved.get(SECURITY_KEYS.findings(SHOP.id)) as FindingsDoc).findings;
    expect(findings.map((one) => one.kind).sort()).toEqual(expect.arrayContaining(["code", "secret", "workflow"]));
    expect(fn.saved.get(SECURITY_KEYS.inventory(SHOP.id))).toMatchObject({ commit: repo.commit });
    expect(JSON.stringify([...fn.saved.values()])).not.toContain(SECRET_VALUE);
  });
});

describe("the check on a pull request (join q)", () => {
  it("is asked by the worker's real check through the function's router with the run's own token, kept for the branch, and merges nothing", async () => {
    // A repository Autopilot's coding runs work on: only those have a run token.
    const BACKEND: SeenRepository = { ...SHOP, id: 900, owner: "acme", name: "api", fullName: "acme/api" };
    const made = setup({});
    const objects = securityObjects();
    made.deps.ui.security = securityPortWith(objects, [BACKEND]);
    const claims: CodeClaims = { v: 1, runId: "0123456789ab", issueId: "issue-1", issueKey: "ENG-9", repo: BACKEND.fullName, branch: "autopilot/eng-9", exp: Math.floor(NOW / 1000) + 3600 };
    const fetchImpl: FetchLike = async (url, init) => {
      const at = new URL(String(url));
      const headers: Record<string, string> = {};
      new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).forEach((value, name) => (headers[name] = value));
      const answer = await http(httpEvent(init?.method ?? "GET", `${at.pathname}${at.search}`, String(init?.body ?? ""), headers), made.deps);
      return new Response(answer.body, { status: answer.statusCode, headers: { "content-type": "application/json" } });
    };
    const client = controlClient(BASE, signRunToken(claims, RUN_KEY), { fetchImpl, sleep: async () => undefined });

    // The run's clone, with its change committed: a file with a leaked token in it.
    const trusted = path.join(root, "trusted");
    mkdirSync(trusted);
    writeTree(trusted);
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "init.defaultBranch=main", ...args], { cwd: trusted, encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("add", "-A");
    git("commit", "--quiet", "-m", "The change");
    const commit = git("rev-parse", "HEAD");

    const bin = path.join(root, "bin");
    const work = path.join(root, "work");
    mkdirSync(work, { recursive: true });
    const tree = path.join(work, "pull-check", "tree");
    standIns(
      bin,
      { "gitleaks.json": gitleaksReport(tree), "trivy-config.json": trivyConfigReport, "trivy-sbom.json": trivySbom, "opengrep.json": opengrepReport, "zizmor.sarif": zizmorSarif },
      {},
      path.join(root, "seen"),
    );
    const outcome = await checkOwnChange(
      {
        exec,
        log: new RunLog(Date.now, () => undefined),
        path: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        scanner: { home: path.join(root, "home") },
        deadlineAt: Date.now() + 10 * 60_000,
        now: () => Date.now(),
        control: { say: client.say },
        workDir: work,
        git: async (cwd, args, options) => {
          const run = await exec("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root }, timeoutMs: options.timeoutMs ?? 60_000 });
          if (run.code !== 0) throw new Error(`${options.what} failed.`);
          return run;
        },
      },
      { repo: BACKEND.fullName, trusted, commit, until: Date.now() + 5 * 60_000 },
    );
    expect(outcome.kind).toBe("checked");
    if (outcome.kind !== "checked") return;
    expect(outcome.answer.fresh.map((row) => row.kind)).toEqual(expect.arrayContaining(["secret", "code"]));
    const section = pullCheckSection(outcome);
    expect(section).not.toContain(SECRET_VALUE);
    // Kept with the run and as the branch's newest check; nothing merged into Security's findings.
    expect(objects.saved.has(SECURITY_KEYS.pull(BACKEND.id, claims.runId))).toBe(true);
    expect(objects.saved.has(pullCheckBranchKey(BACKEND.fullName, claims.branch))).toBe(true);
    expect(objects.saved.has(SECURITY_KEYS.findings(BACKEND.id))).toBe(false);
    expect(JSON.stringify([...objects.saved.values()])).not.toContain(SECRET_VALUE);
  });
});
