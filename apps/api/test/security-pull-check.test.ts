import { describe, expect, it } from "vitest";
import { isBucketKey, isFindingRow, type CodeClaims } from "@autopilot/core";
import {
  OSV,
  SCAN_MATCH_AGAIN,
  SECURITY_KEYS,
  pullCheckBranchKey,
  readReportedFinding,
  type DataManifest,
  type FindingsDoc,
  type KeptPullCheck,
  type ReportedFinding,
  type SeenRepository,
} from "@autopilot/core/security";
import { mergeFindings } from "@autopilot/core/security/node";
import type { Deps } from "../src/ports";
import { handlePullCheck } from "../src/web/security/pull-check";
import { NOW, securityObjects, securityPortWith, setup } from "./world";

/**
 * The control function's side of the check on each pull request Autopilot opens: whether a
 * repository is checked, what a change brings in, and what is kept with the run.
 */

const SHOP_ID = 4711;
const SHOP = "acme/shop";
const COMMIT = "c".repeat(40);
const AT = new Date(NOW).toISOString();
const RUN = "0123456789ab";
const SECRET = "ghp_NeverKeptNeverSentNeverShown0123456789";

const seen = (id: number, fullName: string): SeenRepository => {
  const [owner = "", name = ""] = fullName.split("/");
  return { id, owner, name, fullName, defaultBranch: "main", private: true, archived: false, installationId: 9, language: "Go", pushedAt: AT };
};

const CLAIMS: CodeClaims = { v: 1, runId: RUN, issueId: "issue-1", issueKey: "ENG-9", repo: "ACME/Shop", branch: "autopilot/eng-9", exp: NOW / 1000 + 3600 };

const ON = { v: 1, when: { schedule: { every: "day", hour: 6, weekday: 1 }, onPull: true } };
const OFF = { v: 1, when: { schedule: { every: "day", hour: 6, weekday: 1 }, onPull: false } };

function world(options: { settings?: unknown; repositories?: SeenRepository[]; bucket?: boolean } = {}) {
  const made = setup();
  const objects = securityObjects();
  if (options.settings !== undefined) objects.saved.set(SECURITY_KEYS.settings, options.settings);
  made.deps.ui.security = securityPortWith(options.bucket === false ? null : objects, options.repositories ?? [seen(SHOP_ID, SHOP)]);
  return { deps: made.deps, saved: objects.saved };
}

const ask = async (deps: Deps, body: unknown) => {
  const response = await handlePullCheck({ claims: CLAIMS, body, deps });
  return { status: response.statusCode, body: JSON.parse(response.body) as Record<string, unknown> };
};

const manifest = (version = "20280115T080000Z"): DataManifest => ({
  v: 1,
  version,
  builtAt: AT,
  runId: "aaaaaaaaaaaa",
  sources: [{ name: "osv", ok: true, at: AT, records: 10, note: "" }],
  pieces: [{ name: "osv/npm.zip", ecosystem: "npm", bytes: 4, sha256: "a".repeat(64), at: AT }],
});

const lodash = () => ({
  kind: "dependency",
  severity: "low",
  title: "Prototype pollution in lodash",
  place: { path: "package-lock.json", line: 812, commit: null, lines: null },
  vulnerability: {
    id: "GHSA-35JH-R3H4-6JHM",
    aliases: ["CVE-2021-23337"],
    cvss: [{ score: 9.8, vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H", version: "3.1", by: "nvd" }],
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
  place: { path: "src/orders.ts", line: 40, commit: null },
  rule: { id: "javascript.sql-injection", name: "SQL injection" },
  anchor: "h:0f3a",
  source: { key: "opengrep", ref: "javascript.sql-injection" },
});

const secret = () => ({
  kind: "secret",
  severity: "high",
  title: `GITHUB_TOKEN = "${SECRET}"`,
  detail: `the value is ${SECRET}`,
  place: { path: "config/settings.py", line: 2, commit: null, note: SECRET, lines: [{ n: 2, text: SECRET, hit: true }] },
  rule: { id: "github-pat", name: "GitHub Personal Access Token" },
  anchor: "0123456789abcdef0123456789abcdef",
  source: { key: "gitleaks", ref: "github-pat" },
});

const scanners = (change: Record<string, unknown> = {}) =>
  ["gitleaks", "opengrep", OSV].map((key) => ({ key, version: "1", ok: true, note: "", seconds: 1, ...(change[key] as object) }));

const found = (findings: unknown[], change: Record<string, unknown> = {}) => ({ what: "found", commit: COMMIT, data: null, scanners: scanners(), findings, more: 0, ...change });

/** Findings kept for the repository, as a scan of its default branch left them. */
function keep(saved: Map<string, unknown>, raw: unknown[], state?: "fixed") {
  const reports = raw.map((one) => readReportedFinding(one) as ReportedFinding);
  const made = mergeFindings([], { repoId: SHOP_ID, repo: SHOP, at: AT, commit: "a".repeat(40), scan: "bbbbbbbbbbbb", speaksFor: [], findings: reports });
  const findings = made.findings.map((one) => (state ? { ...one, state } : one));
  const doc: FindingsDoc = { v: 1, repoId: SHOP_ID, repo: SHOP, at: AT, findings, leftOut: 0 };
  saved.set(SECURITY_KEYS.findings(SHOP_ID), doc);
  return doc;
}

const keptCheck = (saved: Map<string, unknown>) => saved.get(SECURITY_KEYS.pull(SHOP_ID, RUN)) as KeptPullCheck | undefined;

describe("whether a run checks its change", () => {
  it("with the setting off, the answer is no, and nothing is made or kept", async () => {
    const { deps, saved } = world({ settings: OFF });
    expect(await ask(deps, { what: "start" })).toEqual({ status: 200, body: { check: false } });
    expect(saved.has(SECURITY_KEYS.salt)).toBe(false);
  });

  it("a repository set apart from the rest goes by its own setting", async () => {
    const own = { ...ON, each: [{ repoId: SHOP_ID, repo: SHOP, schedule: { every: "off", hour: 6, weekday: 1 }, onPull: false }] };
    expect((await ask(world({ settings: own }).deps, { what: "start" })).body).toEqual({ check: false });
    const only = { ...OFF, each: [{ repoId: SHOP_ID, repo: SHOP, schedule: { every: "off", hour: 6, weekday: 1 }, onPull: true }] };
    expect((await ask(world({ settings: only }).deps, { what: "start" })).body).toMatchObject({ check: true });
  });

  it("with it on, a run gets what a scan gets: the sources that are on, the data with its addresses, the repository's salt", async () => {
    const { deps, saved } = world({ settings: { ...ON, sources: { zizmor: false } } });
    saved.set(SECURITY_KEYS.data, manifest());
    const { status, body } = await ask(deps, { what: "start" });
    expect(status).toBe(200);
    expect(body).toMatchObject({ check: true, repoId: SHOP_ID, data: { manifest: { version: "20280115T080000Z" }, urls: { "osv/npm.zip": expect.stringMatching(/^https:\/\//) } } });
    expect(body.sources).toContain("gitleaks");
    expect(body.sources).not.toContain("zizmor");
    expect(body.salt).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a repository the GitHub App does not see, or no bucket, is not checked", async () => {
    expect((await ask(world({ settings: ON, repositories: [seen(1, "acme/other")] }).deps, { what: "start" })).body).toEqual({ check: false });
    expect((await ask(world({ bucket: false }).deps, { what: "start" })).body).toEqual({ check: false });
  });

  it("refuses what is no ask", async () => {
    const { deps } = world({ settings: ON });
    expect((await ask(deps, null)).status).toBe(400);
    expect((await ask(deps, { what: "scan everything" })).status).toBe(400);
  });
});

describe("what a change brings in", () => {
  it("a clean change: nothing is new, the check is kept with the run, and the repository's findings are not touched", async () => {
    const { deps, saved } = world({ settings: ON });
    const before = keep(saved, [sqlInjection()]);
    const { status, body } = await ask(deps, found([sqlInjection()]));
    expect(status).toBe(200);
    expect(body).toEqual({ fresh: [], more: 0, notes: [] });
    expect(saved.get(SECURITY_KEYS.findings(SHOP_ID))).toEqual(before);
    expect(keptCheck(saved)).toMatchObject({ v: 1, repoId: SHOP_ID, repo: "ACME/Shop", runId: RUN, issueKey: "ENG-9", branch: "autopilot/eng-9", commit: COMMIT, checked: true, fresh: [], more: 0 });
  });

  it("a change that adds a vulnerable package: only what the repository does not have open is the change's own", async () => {
    const { deps, saved } = world({ settings: ON });
    keep(saved, [sqlInjection()]);
    const { body } = await ask(deps, found([sqlInjection(), lodash()]));
    const fresh = body.fresh as unknown[];
    expect(fresh).toHaveLength(1);
    expect(fresh.every(isFindingRow)).toBe(true);
    expect(fresh[0]).toMatchObject({ kind: "dependency", severity: "critical", cve: "CVE-2021-23337", package: { name: "lodash", found: "4.17.15", fixed: "4.17.21" }, repo: SHOP, state: "new" });
    expect(keptCheck(saved)?.fresh).toEqual(fresh);
  });

  it("what was fixed and comes back with the change is the change's own again", async () => {
    const { deps, saved } = world({ settings: ON });
    keep(saved, [lodash()], "fixed");
    expect(((await ask(deps, found([lodash()]))).body.fresh as unknown[]).length).toBe(1);
  });

  it("a change that adds a secret: its rule and place, and nothing of its value is answered or kept", async () => {
    const { deps, saved } = world({ settings: ON });
    const { body } = await ask(deps, found([secret()]));
    expect(body.fresh).toEqual([expect.objectContaining({ kind: "secret", title: "GitHub Personal Access Token", place: expect.objectContaining({ path: "config/settings.py", line: 2 }) })]);
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(JSON.stringify(keptCheck(saved))).not.toContain(SECRET);
  });

  it("a scanner that did not finish is said in a line, and so is what was not sent or could not be read", async () => {
    const { deps } = world({ settings: ON });
    const { body } = await ask(deps, found([lodash(), { kind: "code", source: { key: "opengrep" } }], { scanners: scanners({ gitleaks: { ok: false, note: "It ran out of time." } }), more: 7 }));
    expect(body.notes).toEqual([
      "Gitleaks did not finish: It ran out of time. What it looks for was not checked.",
      expect.stringMatching(/^Opengrep did not finish/),
      "1 of the findings could not be read, and were not compared.",
      "7 more findings of this commit were not compared: there were too many to send.",
    ]);
  });

  it("a scanner that could not check everything through nobody's failure is said in its own words, never as not finishing", async () => {
    const { deps } = world({ settings: ON });
    const note = "Base images were not checked yet: Trivy's data has not been gathered, or is off in Settings.";
    const { body } = await ask(deps, found([lodash()], { scanners: scanners({ gitleaks: { ok: false, partial: true, note } }) }));
    expect(body.notes).toEqual([note]);
  });

  it("lists the most pressing first, and counts the rest", async () => {
    const { deps } = world({ settings: ON });
    const many = Array.from({ length: 30 }, (_, n) => ({ ...sqlInjection(), place: { path: `src/${n}.ts`, line: 1, commit: null }, anchor: `h:${n}` }));
    const { body } = await ask(deps, found([...many, lodash()]));
    expect((body.fresh as Array<{ cve: string | null }>)[0]!.cve).toBe("CVE-2021-23337");
    expect((body.fresh as unknown[]).length).toBe(20);
    expect(body.more).toBe(11);
  });

  it("matched against data older than what is kept now: match again, as a scan is told", async () => {
    const { deps, saved } = world({ settings: ON });
    saved.set(SECURITY_KEYS.data, manifest("20280116T080000Z"));
    const stale = await ask(deps, found([lodash()], { data: "20280115T080000Z" }));
    expect(stale).toEqual({ status: 409, body: { error: SCAN_MATCH_AGAIN, data: "20280116T080000Z" } });
    expect(keptCheck(saved)).toBeUndefined();
    expect((await ask(deps, found([lodash()], { data: "20280116T080000Z" }))).status).toBe(200);
    // Nothing matched at all is no older match.
    expect((await ask(deps, found([], { data: null }))).status).toBe(200);
  });

  it("refuses a report it cannot read, of no commit, or with scanners that are not scanners", async () => {
    const { deps, saved } = world({ settings: ON });
    expect((await ask(deps, found([], { commit: "main" }))).status).toBe(400);
    expect((await ask(deps, found([], { scanners: "all" }))).status).toBe(400);
    expect((await ask(deps, found([], { scanners: [{ key: "github-alerts", ok: true }] }))).status).toBe(400);
    expect((await ask(deps, { what: "found", commit: COMMIT, scanners: [] })).status).toBe(400);
    expect(keptCheck(saved)).toBeUndefined();
  });

  it("is kept as the branch's newest check too, at a key the bucket takes, though a branch is named with a slash", async () => {
    // The bucket refuses a key with "%" in it, and once that is where this was kept: the first
    // check in production was answered 500, four times, and its pull request said it could not be made.
    const { deps, saved } = world({ settings: ON });
    expect((await ask(deps, found([lodash()]))).status).toBe(200);
    const key = pullCheckBranchKey(CLAIMS.repo, CLAIMS.branch);
    expect(key).toBe("config/security/pulls/branches/acme/shop/autopilot_2feng-9.json");
    expect(saved.get(key)).toEqual(keptCheck(saved));
    expect([...saved.keys()].filter((one) => !isBucketKey(one))).toEqual([]);
    // A check that could not be made is kept there as well.
    expect((await ask(deps, { what: "failed", commit: COMMIT, note: "There was no time left in the run to check it." })).status).toBe(200);
    expect(saved.get(key)).toMatchObject({ checked: false });
  });

  it("the store these tests use refuses a key the bucket refuses", async () => {
    const objects = securityObjects();
    const refused = "config/security/pulls/branches/acme/shop/autopilot%2Feng-9.json";
    await expect(objects.putJson(refused, {})).rejects.toThrow("Not a key Autopilot uses");
    await expect(objects.getJsonTagged(refused)).rejects.toThrow("Not a key Autopilot uses");
    await expect(objects.putJsonIf(refused, {}, { ifNoneMatch: "*" })).rejects.toThrow("Not a key Autopilot uses");
    await expect(objects.getBytes(refused, 10)).rejects.toThrow("Not a key Autopilot uses");
    await expect(objects.sizeOf(refused)).rejects.toThrow("Not a key Autopilot uses");
    await expect(objects.uploadUrl(refused, "application/json", 60)).rejects.toThrow("Not a key Autopilot uses");
    await expect(objects.downloadUrl(refused, 60)).rejects.toThrow("Not a key Autopilot uses");
  });

  it("a check that could not be made is kept with the run, so the page can say so", async () => {
    const { deps, saved } = world({ settings: ON });
    expect(await ask(deps, { what: "failed", commit: COMMIT, note: "There was no time left in the run to check it." })).toEqual({ status: 200, body: { ok: true } });
    expect(keptCheck(saved)).toMatchObject({ checked: false, commit: COMMIT, notes: ["There was no time left in the run to check it."], fresh: [] });
    expect((await ask(deps, { what: "failed", note: "x" })).status).toBe(400);
  });
});
