import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SECURITY_SAID,
  isFindingDetail,
  isFindingsData,
  isScanStarted,
  isSecurityReposData,
  signSession,
  type AdvisoriesClaims,
  type ScanClaims,
  type SessionClaims,
} from "@autopilot/core";
import {
  GITHUB_ALERTS,
  LOST_SCANS_HOLD,
  LOST_TASKS_MOST,
  OSV,
  SCAN_MATCH_AGAIN,
  SECURITY_KEYS,
  UPLOAD_NAMES,
  matchesName,
  readGatheringDoc,
  readSummaryDoc,
  type DataManifest,
  type FindingsDoc,
  type KeptScan,
  type SeenRepository,
  type SummaryDoc,
} from "@autopilot/core/security";
import { HttpError } from "@autopilot/connectors/http";
import type { StopOutcome } from "@autopilot/connectors/worker-tasks";
import { ALERTS_OFF } from "@autopilot/connectors/github-alerts";
import { handleAdvisoriesTask } from "../src/tasks/advisories";
import { handleScanTask } from "../src/tasks/scan";
import type { Deps } from "../src/ports";
import { ALERTS_NO_TOKEN } from "../src/web/security/github-alerts";
import { GATHERING_LOST, GATHERING_STOPPING, SCAN_LOST, launchAdvisories, launchScan, settleLostScans } from "../src/web/security/scans";
import { NOW, RUN_KEY, http, httpEvent, noted, securityObjects, securityPortWith, setup, type World } from "./world";

/**
 * The control function's side of Security: starting a scan and the gathering of the data, the
 * workers' calls of both, the findings list, a finding's page, the repositories, GitHub's own
 * alerts, and the scans whose worker was lost.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const session = (change: Partial<SessionClaims> = {}) => signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600, ...change }, RUN_KEY);
const asApp = (method: string, path: string, body = "", host?: string) =>
  httpEvent(
    method,
    path,
    body,
    { origin: ORIGIN, authorization: `Bearer ${session()}`, ...(body ? { "content-type": "application/json" } : {}) },
    host,
  );
const bodyOf = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown>;

const SHOP_ID = 4711;
const SHOP = "acme/shop";
const COMMIT_1 = "1".repeat(40);
const COMMIT_2 = "2".repeat(40);
const AT = new Date(NOW).toISOString();
const RUN = "0123456789ab";

const seen = (id: number, fullName: string): SeenRepository => {
  const [owner = "", name = ""] = fullName.split("/");
  return { id, owner, name, fullName, defaultBranch: "main", private: true, archived: false, installationId: 9, language: "Go", pushedAt: AT };
};

function secured(options: { head?: string | null; repositories?: SeenRepository[]; world?: Partial<World> } = {}) {
  const made = setup({ web: WEB_ON, ...options.world });
  const objects = securityObjects();
  const alertsAsked: string[] = [];
  made.deps.ui.security = securityPortWith(objects, options.repositories ?? [seen(SHOP_ID, SHOP)], {
    head: async () => (options.head === undefined ? COMMIT_1 : options.head),
    alerts: async (input) => {
      alertsAsked.push(`${input.owner}/${input.name} with ${input.token}`);
      return { ok: true, note: "", findings: [] };
    },
  });
  return { ...made, objects, saved: objects.saved, alertsAsked };
}

const summaryIn = (saved: Map<string, unknown>): SummaryDoc => readSummaryDoc(saved.get(SECURITY_KEYS.summary));
const findingsIn = (saved: Map<string, unknown>, repoId = SHOP_ID) => saved.get(SECURITY_KEYS.findings(repoId)) as FindingsDoc | undefined;

const SCAN: ScanClaims = { v: 1, kind: "scan", runId: RUN, repo: SHOP, repoId: SHOP_ID, commit: COMMIT_1, exp: NOW / 1000 + 3600 };
const ADVISORIES: AdvisoriesClaims = { v: 1, kind: "advisories", runId: "aaaaaaaaaaaa", exp: NOW / 1000 + 3600 };

const scanCall = (deps: Deps, route: "/runs/input" | "/runs/upload" | "/runs/result" | "/runs/token" | "/runs/security", body?: unknown, claims = SCAN) =>
  handleScanTask({ route, claims, token: "task-token", body, deps });
const gatherCall = (deps: Deps, route: "/runs/input" | "/runs/upload" | "/runs/result" | "/runs/token" | "/runs/security", body?: unknown) =>
  handleAdvisoriesTask({ route, claims: ADVISORIES, token: "task-token", body, deps });

const lodash = (score = 9.8) => ({
  kind: "dependency",
  severity: "low",
  title: "Prototype pollution in lodash",
  place: { path: "package-lock.json", line: 812, commit: COMMIT_1, lines: [{ n: 812, text: '"lodash": "4.17.15"', hit: true }] },
  vulnerability: {
    id: "GHSA-35JH-R3H4-6JHM",
    aliases: ["CVE-2021-23337"],
    cvss: [{ score, vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", version: "3.1", by: "nvd" }],
    exploited: false,
    package: { ecosystem: "npm", name: "lodash" },
    versions: ["4.17.15"],
    fixedIn: "4.17.21",
  },
  anchor: "",
  source: { key: OSV, ref: "GHSA-35jh-r3h4-6jhm" },
});

const sqlInjection = () => ({
  kind: "code",
  severity: "medium",
  title: "SQL built from a request's text",
  place: { path: "src/orders.ts", line: 40, commit: COMMIT_1 },
  rule: { id: "javascript.sql-injection", name: "SQL injection" },
  anchor: "h:0f3a",
  source: { key: "opengrep", ref: "javascript.sql-injection" },
});

const report = (change: Record<string, unknown> = {}) => ({
  v: 1,
  repo: SHOP,
  commit: COMMIT_1,
  startedAt: AT,
  endedAt: AT,
  data: null,
  scanners: [
    { key: OSV, version: "1", ok: true, note: "", seconds: 1 },
    { key: "opengrep", version: "1.2.3", ok: true, note: "", seconds: 4 },
  ],
  looked: ["dependency", "code"],
  findings: [lodash(), sqlInjection()],
  leftOut: 0,
  ...change,
});

const inventory = (commit = COMMIT_1) => ({
  v: 1,
  repo: SHOP,
  commit,
  at: AT,
  packages: [{ ecosystem: "npm", name: "lodash", version: "4.17.15", path: "package-lock.json", direct: true, image: null }],
});

/** Puts what a worker uploads where it was to go, and says it as the worker's result does. */
function upload(saved: Map<string, unknown>, key: string, value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  saved.set(key, text);
  return { bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") };
}

function handIn(saved: Map<string, unknown>, change: { report?: unknown; inventory?: unknown; status?: string; summary?: string } = {}) {
  return {
    status: change.status ?? "done",
    summary: change.summary ?? "2 found",
    report: upload(saved, SECURITY_KEYS.upload(RUN, UPLOAD_NAMES.report), change.report ?? report()),
    inventory: upload(saved, SECURITY_KEYS.upload(RUN, UPLOAD_NAMES.inventory), change.inventory ?? inventory()),
  };
}

const going = (change: Partial<KeptScan> = {}): KeptScan => ({
  runId: RUN,
  trigger: "person",
  by: "octo-cat",
  commit: COMMIT_1,
  startedAt: AT,
  endedAt: null,
  ok: null,
  detail: null,
  looked: [],
  data: null,
  ...change,
});

function claimed(saved: Map<string, unknown>, scan: KeptScan = going()) {
  saved.set(SECURITY_KEYS.summary, { v: 1, at: AT, repositories: { [SHOP_ID]: { repo: SHOP, counts: null, lastScan: null, going: scan, inventory: null } } });
}

const manifest = (version = "20280115T080000Z", pieces = [{ name: "osv/npm.zip", ecosystem: "npm", bytes: 4, sha256: "a".repeat(64), at: AT }]): DataManifest => ({
  v: 1,
  version,
  builtAt: AT,
  runId: ADVISORIES.runId,
  sources: [{ name: "osv", ok: true, at: AT, records: 10, note: "" }],
  pieces,
});

describe("Scan now", () => {
  it("claims the repository, starts the scan at the branch's head, and starts the gathering with no data", async () => {
    const { deps, saved, launches, tokens } = secured();
    const response = await http(asApp("POST", "/api/security/scans", JSON.stringify({ repo: "ACME/Shop" })), deps);
    expect(response.statusCode).toBe(200);
    const body = bodyOf(response);
    expect(isScanStarted(body)).toBe(true);
    expect(body.repo).toMatchObject({ fullName: SHOP, scanning: { trigger: "person", by: "octo-cat" } });

    const entry = summaryIn(saved).repositories[String(SHOP_ID)]!;
    expect(entry.going).toMatchObject({ trigger: "person", by: "octo-cat", commit: COMMIT_1, startedAt: AT, endedAt: null });
    // The head is read with a token for that repository alone.
    expect(tokens[0]).toEqual({ repo: "shop", access: "read" });
    expect(launches.map((one) => one.environment.AUTOPILOT_TASK_KIND)).toEqual(["advisories", "scan"]);
    expect(readGatheringDoc(saved.get(SECURITY_KEYS.gathering)).going).toMatchObject({ by: null, endedAt: null });
  });

  it("leaves the data alone while it is fresh", async () => {
    const { deps, saved, launches } = secured();
    saved.set(SECURITY_KEYS.data, manifest());
    expect((await http(asApp("POST", "/api/security/scans", JSON.stringify({ repo: SHOP })), deps)).statusCode).toBe(200);
    expect(launches.map((one) => one.environment.AUTOPILOT_TASK_KIND)).toEqual(["scan"]);
  });

  it("starts one scan of two asked for at once", async () => {
    const { deps, launches } = secured();
    const asks = await Promise.all([0, 1].map(() => http(asApp("POST", "/api/security/scans", JSON.stringify({ repo: SHOP })), deps)));
    expect(asks.map((one) => one.statusCode).sort()).toEqual([200, 409]);
    expect(asks.map((one) => bodyOf(one).error).filter(Boolean)).toEqual([SECURITY_SAID.scanning]);
    expect(launches.filter((one) => one.environment.AUTOPILOT_TASK_KIND === "scan")).toHaveLength(1);
  });

  it("refuses in the contract's words, each with its status, and gives the claim back", async () => {
    const busy = secured({ world: { running: 2 } });
    const full = await http(asApp("POST", "/api/security/scans", JSON.stringify({ repo: SHOP })), busy.deps);
    expect([full.statusCode, bodyOf(full).error]).toEqual([409, SECURITY_SAID.slotsFull]);
    expect(summaryIn(busy.saved).repositories[String(SHOP_ID)]?.going ?? null).toBeNull();

    const empty = secured({ head: null });
    const nothing = await http(asApp("POST", "/api/security/scans", JSON.stringify({ repo: SHOP })), empty.deps);
    expect([nothing.statusCode, bodyOf(nothing).error]).toEqual([409, SECURITY_SAID.nothingToScan]);

    const { deps } = secured();
    const unknown = await http(asApp("POST", "/api/security/scans", JSON.stringify({ repo: "acme/other" })), deps);
    expect([unknown.statusCode, bodyOf(unknown).error]).toEqual([404, SECURITY_SAID.noRepo]);
    expect((await http(asApp("POST", "/api/security/scans", JSON.stringify({ repo: "no name" })), deps)).statusCode).toBe(400);

    const lost = secured();
    const nowhere = await http(asApp("POST", "/api/security/scans", JSON.stringify({ repo: SHOP }), "autopilot.example.com"), lost.deps);
    expect([nowhere.statusCode, bodyOf(nowhere).error]).toEqual([409, SECURITY_SAID.noAddress]);
  });

  it("starts the scan that proves a fix: on a pull request, by nobody", async () => {
    const { deps, saved, launches } = secured();
    saved.set(SECURITY_KEYS.data, manifest());
    const start = await launchScan(deps, { repository: seen(SHOP_ID, SHOP), trigger: "pull", by: null, baseUrl: "https://x.lambda-url.us-east-1.on.aws" });
    expect(start).toMatchObject({ started: { trigger: "pull", by: null, commit: COMMIT_1 } });
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.going).toMatchObject({ trigger: "pull", by: null });
    expect(launches.map((one) => one.environment.AUTOPILOT_CONTROL_URL)).toEqual(["https://x.lambda-url.us-east-1.on.aws"]);
  });

  it("tells a caller inside the function why, by a named reason", async () => {
    const { deps } = secured({ world: { running: 2 } });
    const start = await launchScan(deps, { repository: seen(SHOP_ID, SHOP), trigger: "schedule", by: null, baseUrl: "https://x.lambda-url.us-east-1.on.aws" });
    expect(start).toEqual({ refused: SECURITY_SAID.slotsFull, reason: "slotsFull" });
  });
});

describe("a scan's worker", () => {
  it("is given its repository at its commit, a token for it alone, the data, the sources and its salt", async () => {
    const { deps, saved, tokens } = secured();
    saved.set(SECURITY_KEYS.data, manifest());
    const response = await scanCall(deps, "/runs/input");
    expect(response.statusCode).toBe(200);
    const input = bodyOf(response);
    expect(input).toMatchObject({
      kind: "scan",
      repo: SHOP,
      repoId: SHOP_ID,
      commit: COMMIT_1,
      cloneUrl: "https://github.com/acme/shop.git",
      github: { token: "token-read" },
      data: { manifest: { version: "20280115T080000Z" }, urls: { "osv/npm.zip": "https://bucket.test/config/security/data/osv/npm.zip?get=1200" } },
    });
    expect(input.sources).toContain("gitleaks");
    expect(input.salt).toMatch(/^[0-9a-f]{64}$/);
    expect(tokens).toEqual([{ repo: "shop", access: "read" }]);
    expect((await scanCall(deps, "/runs/token")).statusCode).toBe(403);
    expect((await scanCall(deps, "/runs/security", {})).statusCode).toBe(400);
  });

  it("is given an address for exactly the size it says, and nothing too large", async () => {
    const { deps } = secured();
    const response = await scanCall(deps, "/runs/upload", { what: "report", bytes: 1234 });
    expect(bodyOf(response)).toEqual({
      url: `https://bucket.test/${SECURITY_KEYS.upload(RUN, "report.json")}?put=1200&bytes=1234`,
      contentType: "application/json",
      bytes: 1234,
    });
    expect((await scanCall(deps, "/runs/upload", { what: "report", bytes: 9_000_000 })).statusCode).toBe(400);
    expect((await scanCall(deps, "/runs/upload", { what: "secrets", bytes: 10 })).statusCode).toBe(400);
  });

  it("hands in a result that is merged, keeps the inventory, and ends the scan in the same write", async () => {
    const { deps, saved, alertsAsked } = secured();
    claimed(saved);
    const response = await scanCall(deps, "/runs/result", handIn(saved));
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toMatchObject({ merged: true, fresh: 2 });
    expect(findingsIn(saved)!.findings.map((finding) => finding.kind).sort()).toEqual(["code", "dependency"]);
    const entry = summaryIn(saved).repositories[String(SHOP_ID)]!;
    expect(entry.going).toBeNull();
    expect(entry.lastScan).toMatchObject({ runId: RUN, trigger: "person", by: "octo-cat", ok: true, endedAt: AT, looked: ["dependency", "code"] });
    expect(entry.counts?.open.critical).toBe(1);
    expect(entry.inventory).toMatchObject({ commit: COMMIT_1 });
    expect(saved.get(SECURITY_KEYS.inventory(SHOP_ID))).toMatchObject({ commit: COMMIT_1, packages: [{ name: "lodash" }] });
    // GitHub's alerts are off until a person turns them on: nothing is asked of GitHub.
    expect(alertsAsked).toEqual([]);
  });

  it("closes what a scanner that ended well no longer reports, and nothing for one that did not", async () => {
    const { deps, saved } = secured();
    await scanCall(deps, "/runs/result", handIn(saved));
    const doubt = report({
      findings: [],
      scanners: [
        { key: OSV, version: "1", ok: true, note: "", seconds: 1 },
        { key: "opengrep", version: "1.2.3", ok: false, note: "it ran out of time", seconds: 600 },
      ],
    });
    await scanCall(deps, "/runs/result", handIn(saved, { report: doubt }));
    const states = Object.fromEntries(findingsIn(saved)!.findings.map((finding) => [finding.kind, finding.state]));
    expect(states).toEqual({ dependency: "fixed", code: "new" });
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.lastScan).toMatchObject({ ok: false, detail: "opengrep did not finish: it ran out of time" });
  });

  it("closes what only a source that is switched off reported", async () => {
    const { deps, saved } = secured();
    await scanCall(deps, "/runs/result", handIn(saved));
    saved.set(SECURITY_KEYS.settings, { v: 1, sources: { opengrep: false } });
    const without = report({ findings: [lodash()], scanners: [{ key: OSV, version: "1", ok: true, note: "", seconds: 1 }] });
    await scanCall(deps, "/runs/result", handIn(saved, { report: without }));
    expect(findingsIn(saved)!.findings.find((finding) => finding.kind === "code")?.state).toBe("fixed");
  });

  it("merges a result handed in twice once", async () => {
    const { deps, saved } = secured();
    claimed(saved);
    const result = handIn(saved);
    expect((await scanCall(deps, "/runs/result", result)).statusCode).toBe(200);
    const first = findingsIn(saved)!;
    expect((await scanCall(deps, "/runs/result", result)).statusCode).toBe(200);
    const second = findingsIn(saved)!;
    expect(second.findings.map((finding) => [finding.id, finding.state, finding.history.length])).toEqual(
      first.findings.map((finding) => [finding.id, finding.state, finding.history.length]),
    );
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.lastScan?.runId).toBe(RUN);
  });

  it("refuses a report that is too large, not what was said, not JSON, or no report", async () => {
    const { deps, saved } = secured();
    claimed(saved);
    const result = handIn(saved);
    // Larger than it said.
    saved.set(SECURITY_KEYS.upload(RUN, UPLOAD_NAMES.report), `${JSON.stringify(report())} `);
    expect(bodyOf(await scanCall(deps, "/runs/result", result)).error).toMatch(/bytes, not the/);
    // As large, and not the same.
    const same = JSON.stringify(report()).replace("acme/shop", "acme/shoq");
    saved.set(SECURITY_KEYS.upload(RUN, UPLOAD_NAMES.report), same);
    expect(bodyOf(await scanCall(deps, "/runs/result", result)).error).toMatch(/SHA-256/);
    // Nothing where it was to be.
    saved.delete(SECURITY_KEYS.upload(RUN, UPLOAD_NAMES.report));
    expect(bodyOf(await scanCall(deps, "/runs/result", result)).error).toMatch(/nothing was uploaded/);
    // More than any report may weigh: refused before anything is read.
    expect((await scanCall(deps, "/runs/result", { ...result, report: { bytes: 9_000_000, sha256: "a".repeat(64) } })).statusCode).toBe(400);
    // Malformed.
    const notJson = handIn(saved, { report: "{not json" });
    expect(bodyOf(await scanCall(deps, "/runs/result", notJson)).error).toMatch(/not JSON/);
    const noReport = handIn(saved, { report: { v: 2 } });
    expect(bodyOf(await scanCall(deps, "/runs/result", noReport)).error).toMatch(/not a scan report/);
    expect((await scanCall(deps, "/runs/result", { status: "maybe" })).statusCode).toBe(400);
    // Nothing was merged, and the scan is still going.
    expect(findingsIn(saved)).toBeUndefined();
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.going?.runId).toBe(RUN);
  });

  it("refuses a report of another repository or another commit", async () => {
    const { deps, saved } = secured();
    for (const other of [report({ repo: "acme/other" }), report({ commit: COMMIT_2 })]) {
      const response = await scanCall(deps, "/runs/result", handIn(saved, { report: other }));
      expect([response.statusCode, bodyOf(response).error]).toEqual([400, "the report is of another repository or commit than the scan's"]);
    }
    expect(findingsIn(saved)).toBeUndefined();
  });

  it("is told to match again when the data changed while it matched, and nothing is merged", async () => {
    const { deps, saved } = secured();
    claimed(saved);
    saved.set(SECURITY_KEYS.data, manifest("20280115T080000Z"));
    const old = await scanCall(deps, "/runs/result", handIn(saved, { report: report({ data: "20280114T080000Z" }) }));
    expect([old.statusCode, bodyOf(old).error]).toEqual([409, SCAN_MATCH_AGAIN]);
    expect(findingsIn(saved)).toBeUndefined();
    const fresh = await scanCall(deps, "/runs/result", handIn(saved, { report: report({ data: "20280115T080000Z" }) }));
    expect(fresh.statusCode).toBe(200);
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.lastScan?.data).toBe("20280115T080000Z");
  });

  it("merges a report whose matching did not run, against any data, and says what fell short", async () => {
    // As the first real scans: the packages could not be listed, so nothing was matched (data
    // null), and a scanner that ended well found things all the same.
    const { deps, saved } = secured();
    claimed(saved);
    saved.set(SECURITY_KEYS.data, manifest("20280115T080000Z"));
    const unmatched = report({
      data: null,
      scanners: [
        { key: OSV, version: "", ok: false, note: "The packages could not be listed: Trivy failed with exit status 1.", seconds: 0 },
        { key: "opengrep", version: "1.2.3", ok: true, note: "", seconds: 4 },
      ],
      looked: ["code"],
      findings: [sqlInjection()],
    });
    const response = await scanCall(deps, "/runs/result", handIn(saved, { report: unmatched }));
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toMatchObject({ merged: true });
    expect(findingsIn(saved)!.findings.map((finding) => finding.kind)).toEqual(["code"]);
    const last = summaryIn(saved).repositories[String(SHOP_ID)]!.lastScan!;
    expect(last).toMatchObject({ ok: false, data: null, looked: ["code"] });
    expect(last.detail).toContain("osv did not finish: The packages could not be listed");
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.going).toBeNull();
  });

  it("ends a scan that failed with nothing merged and nothing closed", async () => {
    const { deps, saved } = secured();
    await scanCall(deps, "/runs/result", handIn(saved));
    saved.set(SECURITY_KEYS.summary, { ...summaryIn(saved), repositories: { [SHOP_ID]: { ...summaryIn(saved).repositories[String(SHOP_ID)]!, going: going() } } });
    const before = findingsIn(saved);
    const response = await scanCall(deps, "/runs/result", { status: "failed", summary: "The clone failed.", report: null, inventory: null });
    expect(bodyOf(response)).toMatchObject({ merged: false });
    expect(findingsIn(saved)).toEqual(before);
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!).toMatchObject({ going: null, lastScan: { ok: false, detail: "The clone failed." } });
  });

  it("keeps the findings without an inventory it cannot read, and says so", async () => {
    const { deps, saved } = secured();
    claimed(saved);
    await scanCall(deps, "/runs/result", handIn(saved, { inventory: inventory(COMMIT_2) }));
    expect(findingsIn(saved)!.findings).toHaveLength(2);
    expect(saved.has(SECURITY_KEYS.inventory(SHOP_ID))).toBe(false);
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.lastScan?.detail).toMatch(/another repository or commit/);
  });

  it("is told to hand in again when the summary could not be written", async () => {
    const { deps, saved, objects } = secured();
    claimed(saved);
    const put = objects.putJsonIf;
    objects.putJsonIf = async (key, value, condition) => (key === SECURITY_KEYS.summary ? null : put(key, value, condition));
    const result = handIn(saved);
    expect((await scanCall(deps, "/runs/result", result)).statusCode).toBe(503);
    expect(findingsIn(saved)!.findings).toHaveLength(2);
    objects.putJsonIf = put;
    expect((await scanCall(deps, "/runs/result", result)).statusCode).toBe(200);
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!).toMatchObject({ going: null, lastScan: { runId: RUN } });
  });

  it("does not end another scan that was started at the same moment", async () => {
    const { deps, saved } = secured();
    claimed(saved, going({ runId: "bbbbbbbbbbbb" }));
    expect((await scanCall(deps, "/runs/result", handIn(saved))).statusCode).toBe(200);
    expect(findingsIn(saved)!.findings).toHaveLength(2);
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.going?.runId).toBe("bbbbbbbbbbbb");
  });
});

describe("a scan given up as lost that reports late", () => {
  const NEWER = "bbbbbbbbbbbb";
  // Started 50 minutes ago: lost after 45, its token good for 10 more.
  const OLD: ScanClaims = { ...SCAN, exp: NOW / 1000 + 10 * 60 };
  const NEW: ScanClaims = { ...SCAN, runId: NEWER, commit: COMMIT_2, exp: NOW / 1000 + 50 * 60 };
  const handInAs = (saved: Map<string, unknown>, runId: string, value: unknown, packages: unknown) => ({
    status: "done",
    summary: "",
    report: upload(saved, SECURITY_KEYS.upload(runId, UPLOAD_NAMES.report), value),
    inventory: upload(saved, SECURITY_KEYS.upload(runId, UPLOAD_NAMES.inventory), packages),
  });

  /** The newer scan, over at COMMIT_2, with two findings: the older report has one of them. */
  async function newerOver() {
    const made = secured();
    const startedAt = new Date(NOW - 10 * 60_000).toISOString();
    claimed(made.saved, going({ runId: NEWER, commit: COMMIT_2, startedAt }));
    const newer = handInAs(made.saved, NEWER, report({ commit: COMMIT_2 }), inventory(COMMIT_2));
    expect((await scanCall(made.deps, "/runs/result", newer, NEW)).statusCode).toBe(200);
    return made;
  }

  it("is acknowledged and changes nothing when a newer scan is over", async () => {
    const { deps, saved } = await newerOver();
    const findings = findingsIn(saved);
    const summary = summaryIn(saved);
    const kept = saved.get(SECURITY_KEYS.inventory(SHOP_ID));
    const late = handInAs(saved, RUN, report({ findings: [lodash()] }), inventory());
    const response = await scanCall(deps, "/runs/result", late, OLD);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toMatchObject({ merged: false });
    expect(findingsIn(saved)).toEqual(findings);
    expect(findingsIn(saved)!.findings.every((finding) => finding.state === "new")).toBe(true);
    expect(summaryIn(saved)).toEqual(summary);
    expect(saved.get(SECURITY_KEYS.inventory(SHOP_ID))).toEqual(kept);
    expect(noted(deps).some((line) => line.includes(RUN) && /newer scan/.test(line))).toBe(true);
  });

  it("is acknowledged and changes nothing while a newer scan is going", async () => {
    const { deps, saved } = secured();
    await scanCall(deps, "/runs/result", handIn(saved), { ...SCAN, exp: NOW / 1000 + 5 * 60 });
    claimed(saved, going({ runId: NEWER, startedAt: new Date(NOW - 5 * 60_000).toISOString() }));
    const findings = findingsIn(saved);
    const summary = summaryIn(saved);
    const late = handInAs(saved, RUN, report({ findings: [] }), inventory());
    expect(bodyOf(await scanCall(deps, "/runs/result", late, OLD))).toMatchObject({ merged: false });
    expect(findingsIn(saved)).toEqual(findings);
    expect(summaryIn(saved)).toEqual(summary);
  });

  it("that failed, or handed in no report, leaves the summary as it is", async () => {
    const { deps, saved } = await newerOver();
    const summary = summaryIn(saved);
    const failed = await scanCall(deps, "/runs/result", { status: "failed", summary: "The clone failed.", report: null, inventory: null }, OLD);
    expect(bodyOf(failed)).toMatchObject({ merged: false });
    claimed(saved, going({ runId: "cccccccccccc", startedAt: new Date(NOW - 60_000).toISOString() }));
    const goingNow = summaryIn(saved);
    await scanCall(deps, "/runs/result", { status: "done", summary: "", report: null, inventory: null }, OLD);
    expect(summaryIn(saved)).toEqual(goingNow);
    expect(summary.repositories[String(SHOP_ID)]!.lastScan?.runId).toBe(NEWER);
  });

  it("changes nothing when a newer scan is started while its result is being read", async () => {
    const { deps, saved, objects } = secured();
    claimed(saved, going({ startedAt: new Date(NOW - 50 * 60_000).toISOString() }));
    const newer = going({ runId: NEWER, commit: COMMIT_2, startedAt: AT });
    const getBytes = objects.getBytes;
    // The old scan's check is passed; then, as its report is read, the newer scan is claimed.
    objects.getBytes = async (key, maxBytes) => {
      if (key === SECURITY_KEYS.upload(RUN, UPLOAD_NAMES.report)) claimed(saved, newer);
      return await getBytes(key, maxBytes);
    };
    const late = handInAs(saved, RUN, report(), inventory());
    const response = await scanCall(deps, "/runs/result", late, OLD);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toMatchObject({ merged: false });
    expect(findingsIn(saved)).toBeUndefined();
    expect(saved.has(SECURITY_KEYS.inventory(SHOP_ID))).toBe(false);
    expect(summaryIn(saved).repositories[String(SHOP_ID)]).toMatchObject({ going: { runId: NEWER }, lastScan: null, counts: null });
    expect(noted(deps).some((line) => line.includes(RUN) && /newer scan/.test(line))).toBe(true);
  });

  it("is merged when nothing newer was started", async () => {
    const { deps, saved } = secured();
    claimed(saved, going({ startedAt: new Date(NOW - 50 * 60_000).toISOString() }));
    await settleLostScans(deps);
    const late = handInAs(saved, RUN, report(), inventory());
    expect(bodyOf(await scanCall(deps, "/runs/result", late, OLD))).toMatchObject({ merged: true });
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.lastScan).toMatchObject({ runId: RUN, ok: true });
  });
});

describe("a scan whose worker was lost", () => {
  it("is said to have failed on the tick, and the repository can be scanned again", async () => {
    const { deps, saved, launches } = secured();
    saved.set(SECURITY_KEYS.data, manifest());
    claimed(saved, going({ startedAt: new Date(NOW - 46 * 60_000).toISOString() }));
    expect(await settleLostScans(deps)).toBe("1 lost scan said to have failed");
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!).toMatchObject({ going: null, lastScan: { runId: RUN, ok: false, detail: SCAN_LOST } });
    expect(await settleLostScans(deps)).toBe("");
    expect((await http(asApp("POST", "/api/security/scans", JSON.stringify({ repo: SHOP })), deps)).statusCode).toBe(200);
    expect(launches).toHaveLength(1);
  });

  it("leaves a scan that is still within its time alone, and settles a lost gathering", async () => {
    const { deps, saved } = secured();
    claimed(saved, going({ startedAt: new Date(NOW - 10 * 60_000).toISOString() }));
    saved.set(SECURITY_KEYS.gathering, { v: 1, going: { runId: "cccccccccccc", by: null, startedAt: new Date(NOW - 80 * 60_000).toISOString(), endedAt: null, ok: null, summary: null }, last: null });
    expect(await settleLostScans(deps)).toBe("a lost gathering said to have failed");
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.going?.runId).toBe(RUN);
    expect(readGatheringDoc(saved.get(SECURITY_KEYS.gathering))).toMatchObject({ going: null, last: { runId: "cccccccccccc", ok: false } });
  });
});

describe("the task of a scan or a gathering that was lost", () => {
  const GATHER = "cccccccccccc";
  const lostBoth = (saved: Map<string, unknown>) => {
    claimed(saved, going({ startedAt: new Date(NOW - 46 * 60_000).toISOString() }));
    saved.set(SECURITY_KEYS.gathering, { v: 1, going: { runId: GATHER, by: null, startedAt: new Date(NOW - 80 * 60_000).toISOString(), endedAt: null, ok: null, summary: null }, last: null });
  };
  const task = (taskId: string, runId: string, lastStatus = "RUNNING") => ({ taskId, runId, lastStatus, startedBy: "autopilot/scan" });
  const stopping = (deps: Deps, answer: (taskId: string) => Promise<StopOutcome>) => {
    const stops: string[] = [];
    deps.ui.runs = {
      ...deps.ui.runs,
      tasks: {
        describe: async () => null,
        stopRun: async (taskId: string, runId: string, reason: string) => {
          stops.push(`${taskId} ${runId} ${reason}`);
          return await answer(taskId);
        },
      },
    } as unknown as Deps["ui"]["runs"];
    return stops;
  };

  it("is stopped when ECS still has it running, by its run id", async () => {
    const { deps, saved } = secured({
      world: { recentTasks: [task("0a1b2c3d4e5f60718293a4b5c6d7e8f9", RUN), task("1a1b2c3d4e5f60718293a4b5c6d7e8f9", GATHER), task("2a1b2c3d4e5f60718293a4b5c6d7e8f9", "eeeeeeeeeeee")] },
    });
    const stops = stopping(deps, async () => ({ kind: "stopped", task: {} as never }));
    lostBoth(saved);
    expect(await settleLostScans(deps)).toBe("1 lost scan said to have failed; a lost gathering said to have failed");
    expect(stops).toEqual([
      `0a1b2c3d4e5f60718293a4b5c6d7e8f9 ${RUN} The scan never reported and was given up as lost`,
      `1a1b2c3d4e5f60718293a4b5c6d7e8f9 ${GATHER} The gathering never reported and was given up as lost`,
    ]);
  });

  it("is left alone when it has stopped, and a stop that fails is noted, not the tick's failure", async () => {
    const { deps, saved } = secured({
      world: { recentTasks: [task("0a1b2c3d4e5f60718293a4b5c6d7e8f9", RUN), task("1a1b2c3d4e5f60718293a4b5c6d7e8f9", GATHER, "STOPPED")] },
    });
    const stops = stopping(deps, async () => {
      throw new Error("AccessDeniedException");
    });
    lostBoth(saved);
    expect(await settleLostScans(deps)).toBe("1 lost scan said to have failed; a lost gathering said to have failed");
    expect(stops).toHaveLength(1);
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.lastScan).toMatchObject({ ok: false, detail: SCAN_LOST });
    expect(noted(deps).some((line) => line.includes("could not be stopped") && line.includes(RUN))).toBe(true);

    // ECS that cannot list its tasks stops nothing, and fails nothing.
    deps.launcher.recentTasks = async () => {
      throw new Error("ECS is down");
    };
    lostBoth(saved);
    expect(await settleLostScans(deps)).toBe("1 lost scan said to have failed; a lost gathering said to have failed");
  });

  it("is stopped on a later tick when ECS could not be asked, or the stop failed, when it was given up", async () => {
    const SCAN_TASK = "0a1b2c3d4e5f60718293a4b5c6d7e8f9";
    const GATHER_TASK = "1a1b2c3d4e5f60718293a4b5c6d7e8f9";
    const { deps, saved, world } = secured({ world: { recentTasks: [task(SCAN_TASK, RUN), task(GATHER_TASK, GATHER)] } });
    let failing = true;
    const stops = stopping(deps, async () => {
      if (failing) throw new Error("ThrottlingException");
      return { kind: "stopped", task: {} as never };
    });
    const listed = deps.launcher.recentTasks;
    deps.launcher.recentTasks = async () => {
      throw new Error("ECS is down");
    };
    lostBoth(saved);
    expect(await settleLostScans(deps)).toBe("1 lost scan said to have failed; a lost gathering said to have failed");
    expect(stops).toEqual([]);

    // The next minute ECS answers, and its stop fails: tried again the minute after.
    deps.launcher.recentTasks = listed;
    expect(await settleLostScans(deps)).toBe("");
    expect(stops.map((line) => line.split(" ").slice(0, 2).join(" "))).toEqual([`${SCAN_TASK} ${RUN}`, `${GATHER_TASK} ${GATHER}`]);
    failing = false;
    await settleLostScans(deps);
    expect(stops).toHaveLength(4);

    // Once ECS says it has stopped, or knows it no more, nothing is tried.
    world.recentTasks = [task(SCAN_TASK, RUN, "STOPPED")];
    await settleLostScans(deps);
    expect(stops).toHaveLength(4);
  });

  it("is still stopped after a newer scan of the repository ends, until ECS says it has stopped", async () => {
    const SCAN_TASK = "0a1b2c3d4e5f60718293a4b5c6d7e8f9";
    const { deps, saved, world } = secured({ world: { recentTasks: [task(SCAN_TASK, RUN)] } });
    let failing = true;
    const stops = stopping(deps, async () => {
      if (failing) throw new Error("ThrottlingException");
      return { kind: "stopped", task: {} as never };
    });
    claimed(saved, going({ startedAt: new Date(NOW - 46 * 60_000).toISOString() }));
    expect(await settleLostScans(deps)).toBe("1 lost scan said to have failed");
    expect(stops).toHaveLength(1);
    expect(summaryIn(saved).lostTasks).toEqual([RUN]);

    // A newer scan starts and ends before the next minute: the repository's last scan is no longer the lost one.
    const summary = summaryIn(saved);
    const newer = going({ runId: "bbbbbbbbbbbb", endedAt: AT, ok: true });
    saved.set(SECURITY_KEYS.summary, { ...summary, repositories: { [SHOP_ID]: { ...summary.repositories[String(SHOP_ID)]!, lastScan: newer } } });
    failing = false;
    await settleLostScans(deps);
    expect(stops).toHaveLength(2);
    expect(stops[1]).toContain(`${SCAN_TASK} ${RUN}`);

    // ECS that cannot be asked, or lists a task it cannot describe, keeps it on the list.
    world.recentTasks = [{ taskId: "9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f", lastStatus: "UNREADABLE" }];
    await settleLostScans(deps);
    expect(summaryIn(saved).lostTasks).toEqual([RUN]);
    const listed = deps.launcher.recentTasks;
    deps.launcher.recentTasks = async () => {
      throw new Error("ECS is down");
    };
    await settleLostScans(deps);
    expect(summaryIn(saved).lostTasks).toEqual([RUN]);

    // Once ECS says it has stopped, it leaves the list and nothing more is tried.
    deps.launcher.recentTasks = listed;
    world.recentTasks = [task(SCAN_TASK, RUN, "STOPPED")];
    await settleLostScans(deps);
    expect(summaryIn(saved).lostTasks ?? []).toEqual([]);
    world.recentTasks = [task(SCAN_TASK, RUN)];
    await settleLostScans(deps);
    expect(stops).toHaveLength(2);
  });

  it("names the lost scan's task in the same write that says it failed, so a newer scan cannot hide it", async () => {
    const SCAN_TASK = "0a1b2c3d4e5f60718293a4b5c6d7e8f9";
    const { deps, saved, objects, world } = secured({ world: { recentTasks: [task(SCAN_TASK, RUN)] } });
    const stops = stopping(deps, async () => {
      throw new Error("ThrottlingException");
    });
    claimed(saved, going({ startedAt: new Date(NOW - 46 * 60_000).toISOString() }));
    // Every write of the summary after the first fails: the old second write could not land.
    const putJsonIf = objects.putJsonIf;
    let writes = 0;
    objects.putJsonIf = async (key, value, condition) => {
      if (key === SECURITY_KEYS.summary && ++writes > 1) throw new Error("SlowDown");
      return await putJsonIf(key, value, condition);
    };
    expect(await settleLostScans(deps)).toBe("1 lost scan said to have failed");
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.lastScan).toMatchObject({ runId: RUN, ok: false, detail: SCAN_LOST });
    expect(summaryIn(saved).lostTasks).toEqual([RUN]);
    expect(stops).toHaveLength(1);

    // A newer scan starts and ends before the next minute.
    objects.putJsonIf = putJsonIf;
    const summary = summaryIn(saved);
    saved.set(SECURITY_KEYS.summary, { ...summary, repositories: { [SHOP_ID]: { ...summary.repositories[String(SHOP_ID)]!, lastScan: going({ runId: "bbbbbbbbbbbb", endedAt: AT, ok: true }) } } });
    await settleLostScans(deps);
    expect(summaryIn(saved).lostTasks).toEqual([RUN]);
    expect(stops).toHaveLength(2);
    expect(stops[1]).toContain(`${SCAN_TASK} ${RUN}`);
    world.recentTasks = [task(SCAN_TASK, RUN, "STOPPED")];
    await settleLostScans(deps);
    expect(summaryIn(saved).lostTasks ?? []).toEqual([]);
  });

  it("leaves no half state when its write loses to another writer's", async () => {
    const { deps, saved, objects } = secured({ world: { recentTasks: [task("0a1b2c3d4e5f60718293a4b5c6d7e8f9", RUN)] } });
    stopping(deps, async () => ({ kind: "stopped", task: {} as never }));
    claimed(saved, going({ startedAt: new Date(NOW - 46 * 60_000).toISOString() }));
    const putJsonIf = objects.putJsonIf;
    let raced = false;
    // Another writer lands first: it adds a repository's entry. The settle reads again and writes both.
    objects.putJsonIf = async (key, value, condition) => {
      if (key === SECURITY_KEYS.summary && !raced) {
        raced = true;
        const there = summaryIn(saved);
        saved.set(SECURITY_KEYS.summary, { ...there, repositories: { ...there.repositories, "12": { repo: "acme/docs", counts: null, lastScan: null, going: null, inventory: null } } });
      }
      return await putJsonIf(key, value, condition);
    };
    expect(await settleLostScans(deps)).toBe("1 lost scan said to have failed");
    const after = summaryIn(saved);
    expect(after.repositories["12"]?.repo).toBe("acme/docs");
    expect(after.repositories[String(SHOP_ID)]!).toMatchObject({ going: null, lastScan: { runId: RUN, ok: false, detail: SCAN_LOST } });
    expect(after.lostTasks).toEqual([RUN]);

    // Another writer that settled it first, and a newer scan claimed since: nothing is said, and nothing added.
    const { deps: deps2, saved: saved2, objects: objects2 } = secured();
    claimed(saved2, going({ startedAt: new Date(NOW - 46 * 60_000).toISOString() }));
    const put2 = objects2.putJsonIf;
    let raced2 = false;
    objects2.putJsonIf = async (key, value, condition) => {
      if (key === SECURITY_KEYS.summary && !raced2) {
        raced2 = true;
        claimed(saved2, going({ runId: "bbbbbbbbbbbb", startedAt: AT }));
      }
      return await put2(key, value, condition);
    };
    expect(await settleLostScans(deps2)).toBe("");
    expect(summaryIn(saved2).repositories[String(SHOP_ID)]!).toMatchObject({ going: { runId: "bbbbbbbbbbbb" }, lastScan: null });
    expect(summaryIn(saved2).lostTasks ?? []).toEqual([]);
  });

  describe("twenty or more whose tasks will not stop", () => {
    const ids = (count: number) => Array.from({ length: count }, (_, at) => (at + 1).toString(16).padStart(12, "0"));
    const taskId = (at: number) => (at + 1).toString(16).padStart(32, "0");

    it("keeps every one on the list and asks each to stop, and holds every scan back until they stop", async () => {
      const earlier = ids(LOST_SCANS_HOLD);
      const running = () => [...earlier, RUN].map((runId, at) => task(taskId(at), runId));
      const { deps, saved, world, launches } = secured({ world: { recentTasks: running() } });
      saved.set(SECURITY_KEYS.data, manifest());
      const stops = stopping(deps, async () => ({ kind: "stopped", task: {} as never }));
      claimed(saved, going({ startedAt: new Date(NOW - 46 * 60_000).toISOString() }));
      saved.set(SECURITY_KEYS.summary, { ...summaryIn(saved), lostTasks: earlier });
      expect(await settleLostScans(deps)).toBe("1 lost scan said to have failed");
      expect(summaryIn(saved).lostTasks).toEqual([...earlier, RUN]);
      expect(stops).toHaveLength(LOST_SCANS_HOLD + 1);
      await settleLostScans(deps);
      expect(summaryIn(saved).lostTasks).toHaveLength(LOST_SCANS_HOLD + 1);
      expect(stops).toHaveLength(2 * (LOST_SCANS_HOLD + 1));

      // The twenty-first holds every scan back: a person's, and the schedule's through the same door.
      const refused = await http(asApp("POST", "/api/security/scans", JSON.stringify({ repo: SHOP })), deps);
      expect(refused.statusCode).toBe(409);
      expect(bodyOf(refused)).toEqual({ error: SECURITY_SAID.lostStopping });
      const scheduled = await launchScan(deps, { repository: seen(SHOP_ID, SHOP), trigger: "schedule", by: null, baseUrl: ORIGIN });
      expect(scheduled).toEqual({ refused: SECURITY_SAID.lostStopping, reason: "lostStopping" });
      expect(launches).toHaveLength(0);

      // One stops: still twenty, still held.
      world.recentTasks = running().map((one, at) => (at === 0 ? { ...one, lastStatus: "STOPPED" } : one));
      await settleLostScans(deps);
      expect(summaryIn(saved).lostTasks).toHaveLength(LOST_SCANS_HOLD);
      expect((await http(asApp("POST", "/api/security/scans", JSON.stringify({ repo: SHOP })), deps)).statusCode).toBe(409);

      // Another stops: under twenty, and a scan starts again.
      world.recentTasks = running().filter((_, at) => at > 1);
      await settleLostScans(deps);
      expect(summaryIn(saved).lostTasks).toEqual([...earlier.slice(2), RUN]);
      expect((await http(asApp("POST", "/api/security/scans", JSON.stringify({ repo: SHOP })), deps)).statusCode).toBe(200);
      expect(launches).toHaveLength(1);
    });

    it("holds the claim back too, when the hold comes on after the summary was first read", async () => {
      const ask = { repository: seen(SHOP_ID, SHOP), trigger: "schedule" as const, by: null, baseUrl: ORIGIN };
      // A tick gives the twentieth up as lost while GitHub is asked for the head.
      const { deps, saved, launches } = secured();
      saved.set(SECURITY_KEYS.data, manifest());
      saved.set(SECURITY_KEYS.summary, { ...summaryIn(saved), lostTasks: ids(LOST_SCANS_HOLD - 1) });
      deps.ui.security.head = async () => {
        saved.set(SECURITY_KEYS.summary, { ...summaryIn(saved), lostTasks: ids(LOST_SCANS_HOLD) });
        return COMMIT_1;
      };
      expect(await launchScan(deps, ask)).toEqual({ refused: SECURITY_SAID.lostStopping, reason: "lostStopping" });
      expect(launches).toHaveLength(0);
      expect(summaryIn(saved).repositories[String(SHOP_ID)]?.going ?? null).toBeNull();

      // The tick's write lands between the claim's read and its write: the claim reads again, and is held.
      const raced = secured();
      raced.saved.set(SECURITY_KEYS.data, manifest());
      raced.saved.set(SECURITY_KEYS.summary, { ...summaryIn(raced.saved), lostTasks: ids(LOST_SCANS_HOLD - 1) });
      const putJsonIf = raced.objects.putJsonIf;
      let ticked = false;
      raced.objects.putJsonIf = async (key, value, condition) => {
        if (key === SECURITY_KEYS.summary && !ticked) {
          ticked = true;
          raced.saved.set(SECURITY_KEYS.summary, { ...summaryIn(raced.saved), lostTasks: ids(LOST_SCANS_HOLD) });
        }
        return await putJsonIf(key, value, condition);
      };
      const refused = await http(asApp("POST", "/api/security/scans", JSON.stringify({ repo: SHOP })), raced.deps);
      expect(refused.statusCode).toBe(409);
      expect(bodyOf(refused)).toEqual({ error: SECURITY_SAID.lostStopping });
      expect(ticked).toBe(true);
      expect(raced.launches).toHaveLength(0);
      expect(summaryIn(raced.saved).repositories[String(SHOP_ID)]?.going ?? null).toBeNull();

      // Under the hold all along, the scan is claimed and started as before.
      const fine = secured();
      fine.saved.set(SECURITY_KEYS.data, manifest());
      fine.saved.set(SECURITY_KEYS.summary, { ...summaryIn(fine.saved), lostTasks: ids(LOST_SCANS_HOLD - 1) });
      expect(await launchScan(fine.deps, ask)).toMatchObject({ started: { trigger: "schedule", commit: COMMIT_1 } });
      expect(fine.launches).toHaveLength(1);
    });
  });

  it("reads a list kept from before as it was, and only a list past the hard bound is cut, to its newest", () => {
    const before = Array.from({ length: 20 }, (_, at) => at.toString(16).padStart(12, "0"));
    expect(readSummaryDoc({ v: 1, at: AT, repositories: {}, lostTasks: [...before, "not a run id", 7] }).lostTasks).toEqual(before);
    const many = Array.from({ length: LOST_TASKS_MOST + 3 }, (_, at) => at.toString(16).padStart(12, "0"));
    expect(readSummaryDoc({ v: 1, at: AT, repositories: {}, lostTasks: many }).lostTasks).toEqual(many.slice(3));
    expect(LOST_TASKS_MOST).toBeGreaterThan(LOST_SCANS_HOLD + 100);
  });
});

describe("a gathering after one that was lost", () => {
  const LOST = "cccccccccccc";
  const LOST_TASK = "1a1b2c3d4e5f60718293a4b5c6d7e8f9";
  const lostGathering = (saved: Map<string, unknown>, settled: boolean) => {
    const going = { runId: LOST, by: null, startedAt: new Date(NOW - 80 * 60_000).toISOString(), endedAt: null, ok: null, summary: null };
    saved.set(
      SECURITY_KEYS.gathering,
      settled
        ? { v: 1, going: null, last: { ...going, endedAt: AT, ok: false, summary: GATHERING_LOST } }
        : { v: 1, going, last: null },
    );
  };
  const ecsTask = (lastStatus: string) => ({ taskId: LOST_TASK, runId: LOST, lastStatus, startedBy: "autopilot/advisories" });

  it("waits while the lost one's task is still running, and starts once ECS says it has stopped", async () => {
    for (const settled of [true, false]) {
      const { deps, saved, launches, world } = secured({ world: { recentTasks: [ecsTask("RUNNING")] } });
      lostGathering(saved, settled);
      expect(await launchAdvisories(deps, { by: null, baseUrl: ORIGIN })).toEqual({ refused: GATHERING_STOPPING });
      expect(launches).toHaveLength(0);
      expect(readGatheringDoc(saved.get(SECURITY_KEYS.gathering)).going?.runId ?? null).toBe(settled ? null : LOST);

      world.recentTasks = [ecsTask("STOPPED")];
      expect(await launchAdvisories(deps, { by: null, baseUrl: ORIGIN })).toHaveProperty("started");
      expect(launches).toHaveLength(1);
    }
  });

  it("waits while ECS lists a task it cannot describe, which could be the lost one's", async () => {
    const { deps, saved, launches, world } = secured({ world: { recentTasks: [{ taskId: LOST_TASK, lastStatus: "UNREADABLE" }] } });
    lostGathering(saved, true);
    expect(await launchAdvisories(deps, { by: null, baseUrl: ORIGIN })).toEqual({ refused: GATHERING_STOPPING });
    expect(launches).toHaveLength(0);
    // Seen as stopped, it is known stopped whatever else ECS cannot describe.
    world.recentTasks = [ecsTask("STOPPED"), { taskId: "9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f9f", lastStatus: "UNREADABLE" }];
    expect(await launchAdvisories(deps, { by: null, baseUrl: ORIGIN })).toHaveProperty("started");
  });

  it("waits when ECS cannot be asked, and starts when ECS knows the task no more", async () => {
    const { deps, saved, launches, world } = secured();
    lostGathering(saved, true);
    const listed = deps.launcher.recentTasks;
    deps.launcher.recentTasks = async () => {
      throw new Error("ECS is down");
    };
    expect(await launchAdvisories(deps, { by: null, baseUrl: ORIGIN })).toEqual({ refused: GATHERING_STOPPING });
    expect(launches).toHaveLength(0);
    deps.launcher.recentTasks = listed;
    world.recentTasks = [];
    expect(await launchAdvisories(deps, { by: null, baseUrl: ORIGIN })).toHaveProperty("started");
  });

  it("is not waited for when the last one ended, or none was ever lost: ECS is not asked", async () => {
    const { deps, saved, launches } = secured();
    deps.launcher.recentTasks = async () => {
      throw new Error("not to be asked");
    };
    expect(await launchAdvisories(deps, { by: null, baseUrl: ORIGIN })).toHaveProperty("started");
    saved.set(SECURITY_KEYS.gathering, { v: 1, going: null, last: { runId: LOST, by: null, startedAt: AT, endedAt: AT, ok: true, summary: "12 ecosystems" } });
    expect(await launchAdvisories(deps, { by: null, baseUrl: ORIGIN })).toHaveProperty("started");
    expect(launches).toHaveLength(2);
  });
});

describe("GitHub's own alerts", () => {
  const alertOf = (id: string) => ({
    ...lodash(),
    place: { path: "package-lock.json", line: null, commit: null },
    vulnerability: { ...lodash().vulnerability, id, aliases: ["CVE-2021-23337"] },
    source: { key: GITHUB_ALERTS, ref: "Alert 3", url: "https://github.com/acme/shop/security/dependabot/3" },
  });

  const turnedOn = (saved: Map<string, unknown>) => saved.set(SECURITY_KEYS.settings, { v: 1, sources: { [GITHUB_ALERTS]: true } });

  it("are read once a person turns them on, after the scan, with a token that may read them alone", async () => {
    const { deps, saved, alertsAsked } = secured();
    turnedOn(saved);
    claimed(saved);
    expect((await scanCall(deps, "/runs/result", handIn(saved))).statusCode).toBe(200);
    expect(alertsAsked).toEqual(["acme/shop with token-alerts"]);
  });

  it("are one more source of the finding a scan reports", async () => {
    const { deps, saved } = secured();
    turnedOn(saved);
    const { readReportedFinding } = await import("@autopilot/core/security");
    const one = readReportedFinding(alertOf("GHSA-35jh-r3h4-6jhm"));
    if (typeof one === "string") throw new Error(one);
    deps.ui.security.alerts = async () => ({ ok: true, note: "", findings: [one] });
    await scanCall(deps, "/runs/result", handIn(saved));
    const dependency = findingsIn(saved)!.findings.find((finding) => finding.kind === "dependency")!;
    expect(dependency.sources.map((source) => source.key)).toEqual([OSV, GITHUB_ALERTS]);
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.sourceNotes).toBeUndefined();
  });

  it("say why they are empty when GitHub refuses, and it is not the scan's failure", async () => {
    const { deps, saved } = secured();
    turnedOn(saved);
    claimed(saved);
    deps.ui.security.alerts = async () => ({ ok: false, note: ALERTS_OFF, findings: [] });
    expect((await scanCall(deps, "/runs/result", handIn(saved))).statusCode).toBe(200);
    const entry = summaryIn(saved).repositories[String(SHOP_ID)]!;
    expect(entry.sourceNotes).toEqual({ [GITHUB_ALERTS]: ALERTS_OFF });
    expect(entry.lastScan).toMatchObject({ ok: true, detail: `${ALERTS_OFF}.` });

    // The App may not be given a token that reads them.
    const app = await deps.githubApp();
    deps.githubApp = async () => ({
      ...app,
      createRepoToken: async (installation, repo, access) => {
        if (access === "alerts") throw new HttpError("GitHub", 422, "The permissions requested are not granted to this installation.");
        return await app.createRepoToken(installation, repo, access);
      },
    });
    claimed(saved);
    await scanCall(deps, "/runs/result", handIn(saved));
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.sourceNotes).toEqual({ [GITHUB_ALERTS]: ALERTS_NO_TOKEN });

    // Once they are read whole again, the note goes.
    deps.githubApp = async () => app;
    deps.ui.security.alerts = async () => ({ ok: true, note: "", findings: [] });
    await scanCall(deps, "/runs/result", handIn(saved));
    expect(summaryIn(saved).repositories[String(SHOP_ID)]!.sourceNotes).toBeUndefined();
  });

  it("are not read while the source is off", async () => {
    const { deps, saved, alertsAsked } = secured();
    saved.set(SECURITY_KEYS.settings, { v: 1, sources: { [GITHUB_ALERTS]: false } });
    await scanCall(deps, "/runs/result", handIn(saved));
    expect(alertsAsked).toEqual([]);
  });
});

describe("the gathering of the vulnerability data", () => {
  it("is given the data sources that are on, and the inventories of the repositories on a schedule", async () => {
    const { deps, saved } = secured();
    await scanCall(deps, "/runs/result", handIn(saved));
    saved.set(SECURITY_KEYS.settings, { v: 1, when: { schedule: { every: "day", hour: 6, weekday: 1 }, onPull: false }, sources: { epss: false } });
    const input = bodyOf(await gatherCall(deps, "/runs/input"));
    expect(input).toMatchObject({ kind: "advisories", sources: ["osv", "nvd", "cisa-kev", "trivy-db"], data: null });
    expect(input.inventories).toEqual([
      expect.objectContaining({ repoId: SHOP_ID, repo: SHOP, commit: COMMIT_1, url: `https://bucket.test/${SECURITY_KEYS.inventory(SHOP_ID)}?get=1200` }),
    ]);
    // Off for every repository (the default is daily): no inventory is matched.
    saved.set(SECURITY_KEYS.settings, { v: 1, when: { schedule: { every: "off", hour: 6, weekday: 1 }, onPull: false } });
    expect(bodyOf(await gatherCall(deps, "/runs/input")).inventories).toEqual([]);
    expect((await gatherCall(deps, "/runs/token")).statusCode).toBe(403);
  });

  const gathering = (saved: Map<string, unknown>, runId = ADVISORIES.runId, startedAt = AT) =>
    saved.set(SECURITY_KEYS.gathering, { v: 1, going: { runId, by: null, startedAt, endedAt: null, ok: null, summary: null }, last: null });

  it("uploads each piece to its own key, and keeps the manifest only when every piece is there", async () => {
    const { deps, saved } = secured();
    gathering(saved);
    const asked = bodyOf(await gatherCall(deps, "/runs/upload", { what: "piece", name: "osv/npm.zip", bytes: 4 }));
    expect(asked).toEqual({ url: "https://bucket.test/config/security/data/osv/npm.zip?put=1200&bytes=4", contentType: "application/zip", bytes: 4 });
    const missing = await gatherCall(deps, "/runs/security", { what: "data", data: manifest() });
    expect(missing.statusCode).toBe(409);
    expect(saved.has(SECURITY_KEYS.data)).toBe(false);
    saved.set(SECURITY_KEYS.piece("osv/npm.zip"), "abcd");
    expect((await gatherCall(deps, "/runs/security", { what: "data", data: manifest() })).statusCode).toBe(200);
    expect(saved.get(SECURITY_KEYS.data)).toMatchObject({ version: "20280115T080000Z" });
    // An older build never takes a newer one's place.
    expect((await gatherCall(deps, "/runs/security", { what: "data", data: manifest("20280101T000000Z") })).statusCode).toBe(409);
    expect((await gatherCall(deps, "/runs/security", { what: "data", data: { ...manifest(), runId: "dddddddddddd" } })).statusCode).toBe(400);
  });

  it("merges a repository's matches as adding only, and none of another commit's", async () => {
    const { deps, saved } = secured();
    await scanCall(deps, "/runs/result", handIn(saved, { report: report({ findings: [sqlInjection()] }) }));
    gathering(saved);
    const matches = (commit: string) => ({ v: 1, data: "20280115T080000Z", at: AT, repoId: SHOP_ID, repo: SHOP, commit, ok: true, note: "", findings: [lodash()], leftOut: 0 });
    const said = (commit: string) => upload(saved, SECURITY_KEYS.upload(ADVISORIES.runId, matchesName(SHOP_ID)), matches(commit));

    const other = bodyOf(await gatherCall(deps, "/runs/security", { what: "matches", repoId: SHOP_ID, matches: said(COMMIT_2) }));
    expect(other).toMatchObject({ merged: false });
    const merged = bodyOf(await gatherCall(deps, "/runs/security", { what: "matches", repoId: SHOP_ID, matches: said(COMMIT_1) }));
    expect(merged).toMatchObject({ merged: true, fresh: 1 });
    // The code finding the matches do not name stays open: they close nothing.
    expect(findingsIn(saved)!.findings.map((finding) => [finding.kind, finding.state]).sort()).toEqual([
      ["code", "new"],
      ["dependency", "new"],
    ]);
    expect((await gatherCall(deps, "/runs/security", { what: "matches", repoId: 99, matches: said(COMMIT_1) })).statusCode).toBe(400);
  });

  it("refuses a gathering that is not the one going: no address, no manifest, no matches", async () => {
    const { deps, saved } = secured();
    await scanCall(deps, "/runs/result", handIn(saved, { report: report({ findings: [sqlInjection()] }) }));
    saved.set(SECURITY_KEYS.piece("osv/npm.zip"), "abcd");
    const matches = upload(saved, SECURITY_KEYS.upload(ADVISORIES.runId, matchesName(SHOP_ID)), {
      v: 1, data: "20280115T080000Z", at: AT, repoId: SHOP_ID, repo: SHOP, commit: COMMIT_1, ok: true, note: "", findings: [lodash()], leftOut: 0,
    });
    const tries = async () => [
      (await gatherCall(deps, "/runs/upload", { what: "piece", name: "osv/npm.zip", bytes: 4 })).statusCode,
      (await gatherCall(deps, "/runs/upload", { what: "matches", repoId: SHOP_ID, bytes: 4 })).statusCode,
      (await gatherCall(deps, "/runs/security", { what: "data", data: manifest() })).statusCode,
      (await gatherCall(deps, "/runs/security", { what: "matches", repoId: SHOP_ID, matches })).statusCode,
    ];
    // None going; another one going; this one, given up as lost (75 minutes) and not settled yet.
    for (const set of [() => saved.delete(SECURITY_KEYS.gathering), () => gathering(saved, "dddddddddddd"), () => gathering(saved, ADVISORIES.runId, new Date(NOW - 76 * 60_000).toISOString())]) {
      set();
      expect(await tries()).toEqual([409, 409, 409, 409]);
    }
    expect(saved.has(SECURITY_KEYS.data)).toBe(false);
    expect(findingsIn(saved)!.findings.map((finding) => finding.kind)).toEqual(["code"]);
    expect(noted(deps).some((line) => /is not the one going/.test(line))).toBe(true);
  });

  it("gives an address for a piece that ends when the gathering counts as lost", async () => {
    const { deps, saved } = secured();
    gathering(saved, ADVISORIES.runId, new Date(NOW - 70 * 60_000).toISOString());
    const asked = bodyOf(await gatherCall(deps, "/runs/upload", { what: "piece", name: "osv/npm.zip", bytes: 4 }));
    expect(asked.url).toBe("https://bucket.test/config/security/data/osv/npm.zip?put=300&bytes=4");
  });

  it("is over when it says so", async () => {
    const { deps, saved } = secured();
    saved.set(SECURITY_KEYS.gathering, { v: 1, going: { runId: ADVISORIES.runId, by: null, startedAt: AT, endedAt: null, ok: null, summary: null }, last: null });
    expect((await gatherCall(deps, "/runs/result", { status: "done", summary: "12 ecosystems" })).statusCode).toBe(200);
    expect(readGatheringDoc(saved.get(SECURITY_KEYS.gathering))).toMatchObject({ going: null, last: { runId: ADVISORIES.runId, ok: true, summary: "12 ecosystems" } });
    expect((await gatherCall(deps, "/runs/result", {})).statusCode).toBe(400);
  });
});

describe("what the web app reads", () => {
  it("lists every repository's findings in one, and opens one finding's page", async () => {
    const other = seen(5000, "acme/api");
    const { deps, saved } = secured({ repositories: [seen(SHOP_ID, SHOP), other] });
    await scanCall(deps, "/runs/result", handIn(saved));
    const list = bodyOf(await http(asApp("GET", "/api/security/findings"), deps));
    expect(isFindingsData(list)).toBe(true);
    expect((list.findings as { severity: string }[]).map((row) => row.severity)).toEqual(["critical", "medium"]);
    expect(list.lastScanAt).toBe(AT);
    expect((list.totals as { open: Record<string, number> }).open.critical).toBe(1);

    const id = findingsIn(saved)!.findings.find((finding) => finding.kind === "dependency")!.id;
    const page = await http(asApp("GET", `/api/security/findings/${id}`), deps);
    const detail = bodyOf(page);
    expect(isFindingDetail(detail)).toBe(true);
    expect(detail.evidence).toEqual([expect.objectContaining({ lines: [{ n: 812, text: '"lodash": "4.17.15"', hit: true }] })]);
    expect(detail.can).toMatchObject({ ticket: true, accept: true, dismiss: true, reopen: false });

    for (const missing of ["nope", `${SHOP_ID}-${"0".repeat(20)}`]) {
      const response = await http(asApp("GET", `/api/security/findings/${missing}`), deps);
      expect([response.statusCode, bodyOf(response).error]).toEqual([404, SECURITY_SAID.noFinding]);
    }
  });

  it("lists the repositories with their last scan and what is open", async () => {
    const { deps, saved } = secured({ repositories: [seen(SHOP_ID, SHOP), seen(5000, "acme/api")] });
    await scanCall(deps, "/runs/result", handIn(saved));
    const data = bodyOf(await http(asApp("GET", "/api/security/repositories"), deps));
    expect(isSecurityReposData(data)).toBe(true);
    const repos = data.repos as { fullName: string; lastScan: unknown; open: unknown }[];
    expect(repos.map((repo) => repo.fullName)).toEqual([SHOP, "acme/api"]);
    expect(repos[0]!.lastScan).toMatchObject({ ok: true, commit: "1111111" });
    expect(repos[1]).toMatchObject({ lastScan: null, open: null });
    expect(data.canScan).toBe(true);
  });

  it("says there is no bucket in the contract's words", async () => {
    const { deps } = setup({ web: WEB_ON });
    for (const path of ["/api/security/findings", "/api/security/repositories", `/api/security/findings/${SHOP_ID}-${"0".repeat(20)}`]) {
      const response = await http(asApp("GET", path), deps);
      expect([response.statusCode, bodyOf(response).error]).toEqual([409, SECURITY_SAID.noBucket]);
    }
  });
});
