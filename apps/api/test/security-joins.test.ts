import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SECURITY_SAID, isFindingDetail, isFindingsData, signSession, type ScanClaims, type SessionClaims } from "@autopilot/core";
import {
  DATA_SOURCES,
  GITHUB_ALERTS,
  OSV,
  UPLOAD_NAMES,
  SECURITY_KEYS,
  emptyRepoSummary,
  pullEnded,
  readReportedFinding,
  readSummaryDoc,
  withPull,
  withTicket,
  type FindingsDoc,
  type KeptFinding,
  type ReportedFinding,
  type SeenRepository,
} from "@autopilot/core/security";
import type { MergePass } from "@autopilot/core/security/node";
import { applyPass, changeFinding } from "../src/web/security/apply";
import { fixLoopStep, ticketStatusOf, watchTicket } from "../src/web/security/fix-loop";
import { boardOf } from "../src/web/security/board";
import { securityCount } from "../src/web/security/count";
import * as say from "../src/messages";
import type { BoardIssue } from "@autopilot/connectors/linear";
import { readScheduleDoc, scheduleStep } from "../src/web/security/schedule";
import { handleScanTask } from "../src/tasks/scan";
import { homeSecurity, trendOf } from "../src/web/security/notify";
import { needsDecision as shownAsNeedingDecision } from "../../web/src/screens/security/labels";
import { pushing } from "./push-support";
import { BASE, NOW, RUN_KEY, http, httpEvent, securityObjects, securityPortWith, setup, type World } from "./world";

/**
 * The joins between the parts of Security, each built against a stand-in for the others: here
 * nothing stands in for another part. The schedule and the fix loop start scans through the
 * real starter (scans.ts); the finding's page asks the tickets' rule what a person may do, and
 * shows the status the fix loop's record gives. If two parts come apart, a test here fails.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const session = (change: Partial<SessionClaims> = {}) => signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 365 * 86_400, ...change }, RUN_KEY);
const asApp = (method: string, path: string, body = "") =>
  httpEvent(method, path, body, { origin: ORIGIN, authorization: `Bearer ${session()}`, ...(body ? { "content-type": "application/json" } : {}) });
const bodyOf = (response: { body: string }) => JSON.parse(response.body) as Record<string, any>;

const COMMIT = "1".repeat(40);
const AT = new Date(NOW).toISOString();
/** A repository Autopilot's coding runs work on, and one they do not. */
const WEB = { id: 5001, name: "acme/site" };
const SHOP = { id: 4711, name: "acme/shop" };

const seen = (id: number, fullName: string): SeenRepository => {
  const [owner = "", name = ""] = fullName.split("/");
  return { id, owner, name, fullName, defaultBranch: "main", private: true, archived: false, installationId: 9, language: null, pushedAt: AT };
};

const lodash = (): ReportedFinding => {
  const finding = readReportedFinding({
    kind: "dependency",
    severity: "high",
    title: "Prototype pollution in lodash",
    place: { path: "package-lock.json", line: 812, commit: COMMIT },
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
  if (typeof finding === "string") throw new Error(finding);
  return finding;
};

/** A second finding of its own fix, in the code. */
const code = (): ReportedFinding => {
  const finding = readReportedFinding({
    kind: "code",
    severity: "high",
    title: "SQL built from a request's text",
    detail: "The query is put together from what the caller sent.",
    place: { path: "src/orders.ts", line: 40, commit: COMMIT },
    rule: { id: "javascript.sql-injection", name: "SQL injection", cwes: ["CWE-89"] },
    anchor: "h:0f3a",
    source: { key: "opengrep", ref: "javascript.sql-injection" },
  });
  if (typeof finding === "string") throw new Error(finding);
  return finding;
};

const pass = (repo: { id: number; name: string }): MergePass => ({
  repoId: repo.id,
  repo: repo.name,
  at: AT,
  commit: COMMIT,
  scan: "0123456789ab",
  speaksFor: [OSV],
  findings: [lodash()],
});

function world(change: Partial<World> = {}, start = NOW) {
  const made = setup({ web: WEB_ON, ...change });
  const objects = securityObjects();
  made.deps.ui.security = securityPortWith(objects, [seen(WEB.id, WEB.name), seen(SHOP.id, SHOP.name)], { head: async () => COMMIT });
  let now = start;
  made.deps.now = () => now;
  const setNow = (when: string | number) => {
    now = typeof when === "number" ? when : Date.parse(when);
    // Fresh data: no gathering is started beside the scans.
    objects.saved.set(SECURITY_KEYS.data, {
      v: 1,
      version: "20270101T000000Z",
      builtAt: new Date(now).toISOString(),
      runId: "0123456789ab",
      // Every source, as a gathering records them: data that leaves one out is gathered again.
      sources: DATA_SOURCES.map((name) => ({ name, ok: true, at: new Date(now).toISOString(), records: 1, note: "" })),
      pieces: [],
    });
  };
  setNow(start);
  const scans = () => made.launches.filter((one) => one.environment.AUTOPILOT_TASK_KIND === "scan");
  const summary = () => readSummaryDoc(objects.saved.get(SECURITY_KEYS.summary));
  const findings = (repoId: number) => (objects.saved.get(SECURITY_KEYS.findings(repoId)) as FindingsDoc).findings;
  return { ...made, objects, saved: objects.saved, setNow, scans, summary, findings };
}

/** Every repository was scanned by a person before, so the schedule goes by its hour. */
function scannedBefore(saved: Map<string, unknown>) {
  const summary = readSummaryDoc(null);
  for (const repo of [WEB, SHOP]) {
    summary.repositories[String(repo.id)] = {
      ...emptyRepoSummary(repo.name),
      lastScan: { runId: "person-0", trigger: "person", by: "octo-cat", commit: COMMIT, startedAt: "2026-12-01T00:00:00.000Z", endedAt: "2026-12-01T00:10:00.000Z", ok: true, detail: null, looked: [], data: null },
    };
  }
  saved.set(SECURITY_KEYS.summary, summary);
}

describe("a finding's page and the tickets' rule (join a)", () => {
  it("offers to start a ticket only where Autopilot's coding runs work", async () => {
    const w = world();
    await applyPass(w.deps, pass(WEB));
    await applyPass(w.deps, pass(SHOP));
    const page = async (repoId: number) => bodyOf(await http(asApp("GET", `/api/security/findings/${w.findings(repoId)[0]!.id}`), w.deps));
    expect((await page(WEB.id)).can).toMatchObject({ ticket: true, start: true });
    expect((await page(SHOP.id)).can).toMatchObject({ ticket: true, start: false });
  });
});

describe("a ticket's status on a finding (join e)", () => {
  it("is what the fix loop's record of its pull request says, on the list and the page", async () => {
    const w = world();
    await applyPass(w.deps, pass(WEB));
    const id = w.findings(WEB.id)[0]!.id;
    const shown = async () => {
      const list = bodyOf(await http(asApp("GET", "/api/security/findings"), w.deps));
      const page = bodyOf(await http(asApp("GET", `/api/security/findings/${id}`), w.deps));
      // Each status the fix loop's record gives is one the contract reads ("done" needs Linear, and is never given here).
      expect([isFindingsData(list), isFindingDetail(page)]).toEqual([true, true]);
      return [list.findings[0].ticket?.status ?? null, page.ticket?.status ?? null];
    };
    expect(await shown()).toEqual([null, null]);
    const ticket = { id: "linear-1", key: "ENG-700", url: "https://linear.app/acme/issue/ENG-700", at: AT, by: "octo-cat", started: true };
    await changeFinding(w.deps, id, (finding, now) => withTicket(finding, ticket, now));
    // Sent to Autopilot, no pull request yet, and Home's board does not have it: nothing more is known.
    expect(await shown()).toEqual([null, null]);
    const pull = { repo: WEB.name, number: 12, url: `https://github.com/${WEB.name}/pull/12`, state: "open" as const, at: AT };
    await changeFinding(w.deps, id, (finding) => withPull(finding, pull));
    expect(await shown()).toEqual(["needs_you", "needs_you"]);
    await changeFinding(w.deps, id, (finding, now) => pullEnded(finding, "merged", now));
    expect(await shown()).toEqual(["merged", "merged"]);
    // Closed without being merged: cancelled, as Home says of a ticket whose pull requests were all closed.
    const next = { ...pull, number: 13, url: `https://github.com/${WEB.name}/pull/13` };
    await changeFinding(w.deps, id, (finding, now) => pullEnded(withPull({ ...finding, state: "ticket" }, next), "closed", now));
    expect(await shown()).toEqual(["cancelled", "cancelled"]);
  });

  it("is what Home's board says of the ticket before a pull request is known, read once for the list and never per ticket", async () => {
    const started = new Date(NOW - 30 * 60_000).toISOString();
    const issue = (key: string, notes: BoardIssue["notes"], updated = NOW - 60_000): BoardIssue => ({
      id: `issue-${key}`,
      identifier: key,
      title: "[FE-web] Upgrade lodash",
      url: `https://linear.app/acme/issue/${key}`,
      updatedAt: new Date(updated).toISOString(),
      stateType: "started",
      notes,
    });
    const w = world({
      board: [
        // Started, and its worker runs: at work.
        issue("ENG-700", [{ id: "n1", body: say.startedComment({ repo: WEB.name, branch: "autopilot/eng-700", runId: "39319cefdfcc", taskId: "d1a03248dd314679b794e2cea585524b" }), createdAt: started }]),
        // Labelled long ago, and nothing started: waiting to start, as Home's card says.
        issue("ENG-701", [], NOW - 3_600_000),
      ],
      recentTasks: [{ taskId: "d1a03248dd314679b794e2cea585524b", startedBy: "autopilot/eng-700", lastStatus: "RUNNING", runId: "39319cefdfcc" }],
    });
    await applyPass(w.deps, { ...pass(WEB), speaksFor: [OSV, "opengrep"], findings: [lodash(), code()] });
    const [first, second] = w.findings(WEB.id).map((finding) => finding.id);
    const list = async () => bodyOf(await http(asApp("GET", "/api/security/findings"), w.deps));
    const boardReads = () => w.asked.filter((one) => one.startsWith("linear board")).length;

    // No finding has a ticket: Home's board is not asked for.
    await list();
    expect(boardReads()).toBe(0);

    const ticket = (key: string, started: boolean) => ({ id: `linear-${key}`, key, url: `https://linear.app/acme/issue/${key}`, at: AT, by: "octo-cat", started });
    await changeFinding(w.deps, first!, (finding, now) => withTicket(finding, ticket("ENG-700", true), now));
    await changeFinding(w.deps, second!, (finding, now) => withTicket(finding, ticket("ENG-701", true), now));
    const shown = await list();
    const byId = (id: string) => shown.findings.find((row: { id: string }) => row.id === id).ticket;
    expect(byId(first!)).toMatchObject({ key: "ENG-700", status: "agent_working", sent: true });
    expect(byId(second!)).toMatchObject({ key: "ENG-701", status: "queued", sent: true });
    expect(isFindingsData(shown)).toBe(true);
    // One read of the board for the whole list, and the page uses what was read.
    expect(boardReads()).toBe(1);
    expect(bodyOf(await http(asApp("GET", `/api/security/findings/${first}`), w.deps)).ticket).toMatchObject({ status: "agent_working" });
    expect(boardReads()).toBe(1);
    // The counts say both are with Autopilot.
    expect(shown.totals.sent.high).toBe(shown.totals.open.high);
  });

  it("puts the fix loop's pull request before the board, and the board before a closed one", () => {
    const ticket = { id: "linear-1", key: "eng-700", url: "https://linear.app/acme/issue/ENG-700", at: AT, by: null, started: true };
    const pull = (state: "open" | "merged" | "closed") => ({ repo: WEB.name, number: 12, url: `https://github.com/${WEB.name}/pull/12`, state, at: AT });
    const board = new Map([["ENG-700", "agent_working" as const]]);
    expect(ticketStatusOf({ ticket: null, pull: null }, board)).toBeNull();
    // Keys are matched whatever their case.
    expect(ticketStatusOf({ ticket, pull: null }, board)).toBe("agent_working");
    expect(ticketStatusOf({ ticket, pull: null }, null)).toBeNull();
    expect(ticketStatusOf({ ticket, pull: pull("open") }, board)).toBe("needs_you");
    expect(ticketStatusOf({ ticket, pull: pull("merged") }, board)).toBe("merged");
    // Closed: a new run on the ticket is what the board says; without the board, cancelled.
    expect(ticketStatusOf({ ticket, pull: pull("closed") }, board)).toBe("agent_working");
    expect(ticketStatusOf({ ticket, pull: pull("closed") }, null)).toBe("cancelled");
    // A ticket Home has as not started on (no note, no pull request) waits to start; another stop stays a stop.
    const row = { key: "ENG-9", status: "blocked" as const, actor: "person" as const, pull: null };
    expect(boardOf({ tickets: [row] } as never).get("ENG-9")).toBe("queued");
    expect(boardOf({ tickets: [{ ...row, actor: "agent" }] } as never).get("ENG-9")).toBe("blocked");
  });

  it("says nothing more than the ticket when Home's board cannot be read, and the list still answers", async () => {
    const w = world({ boardError: new Error("Linear is down") });
    await applyPass(w.deps, pass(WEB));
    const id = w.findings(WEB.id)[0]!.id;
    await changeFinding(w.deps, id, (finding, now) =>
      withTicket(finding, { id: "linear-1", key: "ENG-700", url: "https://linear.app/acme/issue/ENG-700", at: AT, by: null, started: false }, now),
    );
    const response = await http(asApp("GET", "/api/security/findings"), w.deps);
    expect(response.statusCode).toBe(200);
    // Made by the rule in Settings, and never sent: not with Autopilot.
    expect(bodyOf(response).findings[0].ticket).toMatchObject({ key: "ENG-700", status: null, sent: false });
  });
});

describe("the sidebar's count", () => {
  it("counts the critical and high findings that wait on a person, and counts again a summary written before it said which were sent", async () => {
    const w = world();
    await applyPass(w.deps, { ...pass(WEB), speaksFor: [OSV, "opengrep"], findings: [lodash(), code()] });
    expect(await securityCount(w.deps)).toBe(2);
    const [first] = w.findings(WEB.id);
    await changeFinding(w.deps, first!.id, (finding, now) =>
      withTicket(finding, { id: "linear-1", key: "ENG-700", url: "https://linear.app/acme/issue/ENG-700", at: AT, by: null, started: true }, now),
    );
    w.deps.ui.security.memory.count = undefined;
    expect(await securityCount(w.deps)).toBe(1);
    const sentIn = () => Object.values(w.summary().repositories[String(WEB.id)]!.counts?.sent ?? {}).reduce((sum, one) => sum + one, 0);
    expect(sentIn()).toBe(1);

    // A summary from before: every open one counts, until the repository is counted again here.
    const summary = w.summary();
    const { sent: _sent, ...old } = summary.repositories[String(WEB.id)]!.counts!;
    w.saved.set(SECURITY_KEYS.summary, { ...summary, repositories: { ...summary.repositories, [String(WEB.id)]: { ...summary.repositories[String(WEB.id)]!, counts: old } } });
    w.deps.ui.security.memory.count = undefined;
    expect(await securityCount(w.deps)).toBe(1);
    expect(sentIn()).toBe(1);
  });
});

describe("the schedule through the real starter (join b)", () => {
  it("claims each scan with its trigger and time, and never starts one twice, even when its own note is lost", async () => {
    const w = world({}, Date.parse("2027-01-04T05:00:00Z"));
    scannedBefore(w.saved);
    w.deps.webMemory.callbackBase = BASE;
    await scheduleStep(w.deps);
    expect(w.scans()).toHaveLength(0);

    // 06:00: both are due. The bucket will not take the schedule's own note.
    w.setNow("2027-01-04T06:00:00Z");
    const put = w.objects.putJsonIf;
    w.objects.putJsonIf = async (key, value, condition) => {
      if (key === SECURITY_KEYS.schedule) throw new Error("S3 is down");
      return await put(key, value, condition);
    };
    await expect(scheduleStep(w.deps)).rejects.toThrow("S3 is down");
    w.objects.putJsonIf = put;
    expect(w.scans().map((one) => one.environment.AUTOPILOT_CONTROL_URL)).toEqual([BASE, BASE]);
    for (const repo of [WEB, SHOP]) {
      expect(w.summary().repositories[String(repo.id)]!.going).toMatchObject({ trigger: "schedule", by: null, startedAt: "2027-01-04T06:00:00.000Z" });
    }

    // The next minutes, while they go, and after they end: none is started again that day.
    w.setNow("2027-01-04T06:01:00Z");
    await scheduleStep(w.deps);
    const summary = w.summary();
    for (const entry of Object.values(summary.repositories)) {
      entry.lastScan = { ...entry.going!, endedAt: "2027-01-04T06:20:00.000Z", ok: true };
      entry.going = null;
    }
    w.saved.set(SECURITY_KEYS.summary, summary);
    w.setNow("2027-01-04T09:00:00Z");
    await scheduleStep(w.deps);
    expect(w.scans()).toHaveLength(2);
    // The next day's hour starts them again.
    w.setNow("2027-01-05T06:00:00Z");
    await scheduleStep(w.deps);
    expect(w.scans()).toHaveLength(4);
  });

  it("holds no repository back while every agent slot is in use, and starts it once one frees", async () => {
    const w = world({ running: 2 }, Date.parse("2027-01-04T05:00:00Z"));
    scannedBefore(w.saved);
    w.deps.webMemory.callbackBase = BASE;
    await scheduleStep(w.deps);
    w.setNow("2027-01-04T06:00:00Z");
    expect(await scheduleStep(w.deps)).toContain("every agent slot is in use");
    expect(w.scans()).toHaveLength(0);
    expect(Object.values(readScheduleDoc(w.saved.get(SECURITY_KEYS.schedule)).repos).map((note) => note.tries)).toEqual([0, 0]);
    expect(w.summary().repositories[String(WEB.id)]!.going).toBeNull();
    w.world.running = 0;
    w.setNow("2027-01-04T06:01:00Z");
    await scheduleStep(w.deps);
    expect(w.scans()).toHaveLength(2);
  });
});

describe("the fix loop's proving scan through the real starter (join d)", () => {
  async function merged(w: ReturnType<typeof world>) {
    await applyPass(w.deps, pass(WEB));
    const id = w.findings(WEB.id)[0]!.id;
    const ticket = { id: "linear-1", key: "ENG-700", url: "https://linear.app/acme/issue/ENG-700", at: AT, by: "octo-cat", started: true };
    const pull = { repo: WEB.name, number: 12, url: `https://github.com/${WEB.name}/pull/12`, state: "open" as const, at: AT };
    await changeFinding(w.deps, id, (finding, now) => {
      const held = withTicket(finding, ticket, now);
      return typeof held === "string" ? held : pullEnded(withPull(held, pull), "merged", now);
    });
    await watchTicket(w.deps, { repoId: WEB.id, repo: WEB.name, ticketId: ticket.id, key: ticket.key });
    return id;
  }

  it("is started on a pull request, by nobody, calling back the function's own address", async () => {
    const w = world();
    w.deps.webMemory.callbackBase = BASE;
    await merged(w);
    expect(await fixLoopStep(w.deps)).toBe(`scanning ${WEB.name} to prove ENG-700`);
    expect(w.scans().map((one) => one.environment.AUTOPILOT_CONTROL_URL)).toEqual([BASE]);
    expect(w.summary().repositories[String(WEB.id)]!.going).toMatchObject({ trigger: "pull", by: null, commit: COMMIT });
  });

  it("in a copy that only ticks, uses the address the schedule keeps, and none that is not a function URL", async () => {
    const w = world();
    await merged(w);
    w.deps.webMemory.callbackBase = "https://somewhere.example.com";
    await fixLoopStep(w.deps);
    expect(w.scans()).toHaveLength(0);

    w.deps.webMemory.callbackBase = undefined;
    w.saved.set(SECURITY_KEYS.schedule, { v: 1, baseUrl: BASE, gatherAt: null, repos: {} });
    w.setNow(NOW + 6 * 60_000);
    await fixLoopStep(w.deps);
    expect(w.scans().map((one) => one.environment.AUTOPILOT_CONTROL_URL)).toEqual([BASE]);
  });

  it("is not a try while every agent slot is in use", async () => {
    const w = world({ running: 2 });
    w.deps.webMemory.callbackBase = BASE;
    await merged(w);
    for (let i = 1; i <= 4; i++) {
      w.setNow(NOW + i * 6 * 60_000);
      await fixLoopStep(w.deps);
    }
    expect(w.scans()).toHaveLength(0);
    const loop = w.saved.get(SECURITY_KEYS.fixLoop) as { watching: { tries: number }[] };
    expect(loop.watching[0]!.tries).toBe(0);
    expect(SECURITY_SAID.slotsFull).toBeTruthy();
  });
});

/** A scan of WEB claimed in the summary, and its worker handing in `findings` through the function's real result. */
async function scanHandsIn(w: ReturnType<typeof world>, findings: ReportedFinding[], runId = "0123456789ab") {
  const summary = readSummaryDoc(w.saved.get(SECURITY_KEYS.summary));
  const going = { runId, trigger: "schedule" as const, by: null, commit: COMMIT, startedAt: AT, endedAt: null, ok: null, detail: null, looked: [], data: null };
  summary.repositories[String(WEB.id)] = { ...(summary.repositories[String(WEB.id)] ?? emptyRepoSummary(WEB.name)), going };
  w.saved.set(SECURITY_KEYS.summary, summary);
  const text = JSON.stringify({
    v: 1,
    repo: WEB.name,
    commit: COMMIT,
    startedAt: AT,
    endedAt: AT,
    data: "20270101T000000Z",
    scanners: [{ key: OSV, version: "1", ok: true, note: "", seconds: 1 }],
    looked: ["dependency"],
    findings,
    leftOut: 0,
  });
  w.saved.set(SECURITY_KEYS.upload(runId, UPLOAD_NAMES.report), text);
  const claims: ScanClaims = { v: 1, kind: "scan", runId, repo: WEB.name, repoId: WEB.id, commit: COMMIT, exp: NOW / 1000 + 3600 };
  const result = { status: "done", summary: "found", report: { bytes: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") }, inventory: null };
  return await handleScanTask({ route: "/runs/result", claims, token: "task-token", body: result, deps: w.deps });
}

describe("the alert and the trend after a real merge (join l)", () => {
  it("alerts once for a scan's new critical finding, even when GitHub's alerts report it too, and writes the day's trend", async () => {
    const w = world();
    // GitHub's alerts are off until a person turns them on.
    w.saved.set(SECURITY_KEYS.settings, { v: 1, sources: { [GITHUB_ALERTS]: true } });
    // The alert names the function's address as its contact.
    w.deps.webMemory.callbackBase = BASE;
    const push = pushing(w.deps);
    const alert = { ...lodash(), place: { path: "package-lock.json", line: null, commit: null }, source: { key: GITHUB_ALERTS, ref: "Alert 3" } } as unknown as Record<string, unknown>;
    const fromGitHub = readReportedFinding(alert);
    if (typeof fromGitHub === "string") throw new Error(fromGitHub);
    w.deps.ui.security.alerts = async () => ({ ok: true, note: "", findings: [fromGitHub] });
    expect((await scanHandsIn(w, [lodash()])).statusCode).toBe(200);
    // Two merges, the scan's and GitHub's, and one finding with both sources: one alert.
    expect(w.findings(WEB.id)[0]!.sources.map((source) => source.key).sort()).toEqual([GITHUB_ALERTS, OSV].sort());
    expect(push.sent).toHaveLength(1);
    expect(push.read(0).title).toBe(`New critical finding in ${WEB.name}`);
    const trend = await trendOf(w.deps);
    expect(trend.at(-1)).toMatchObject({ open: { critical: 1 }, found: 1 });
  });

  it("goes only to a browser whose owner is still an admin, through the one send path (main's #96)", async () => {
    const w = world();
    w.deps.webMemory.callbackBase = BASE;
    // The browser's owner was taken off the web app's list of admins.
    const push = pushing(w.deps, 201, { login: "former-admin", accountId: 999 });
    expect((await scanHandsIn(w, [lodash()])).statusCode).toBe(200);
    expect(push.sent).toHaveLength(0);
    expect(w.findings(WEB.id)).toHaveLength(1);
    // The same finding new elsewhere, with an admin's browser: it is sent.
    const kept = world();
    kept.deps.webMemory.callbackBase = BASE;
    const admin = pushing(kept.deps);
    await scanHandsIn(kept, [lodash()]);
    expect(admin.sent).toHaveLength(1);
  });

  it("keeps the merge when the alert cannot be sent", async () => {
    const w = world();
    const push = pushing(w.deps);
    push.objects.getJsonTagged = async () => {
      throw new Error("S3 is down");
    };
    expect((await scanHandsIn(w, [lodash()])).statusCode).toBe(200);
    expect(w.findings(WEB.id)).toHaveLength(1);
    expect(w.summary().repositories[String(WEB.id)]).toMatchObject({ going: null, counts: { undecided: { count: 1 } } });
  });
});

describe("Home's card from the summary the real changes write (join m), and the list's filter for it (join o)", () => {
  it("is gone the moment a ticket is made for the last finding that waits on a decision", async () => {
    const w = world();
    await scanHandsIn(w, [lodash()]);
    expect(await homeSecurity(w.deps)).toMatchObject({ count: 1 });
    const id = w.findings(WEB.id)[0]!.id;
    // Linear makes the ticket.
    const ops = w.deps.ui.ops;
    const tickets = { create: async () => ({ key: "ENG-700", url: "https://linear.app/acme/issue/ENG-700", made: true }) };
    w.deps.ui.ops = new Proxy(ops, { get: (target, name) => (name === "tickets" ? tickets : Reflect.get(target, name)) });
    expect((await http(asApp("POST", `/api/security/findings/${id}/ticket`, JSON.stringify({ start: false })), w.deps)).statusCode).toBe(200);
    expect(w.summary().repositories[String(WEB.id)]!.counts?.undecided).toEqual({ count: 0, exploited: 0 });
    expect(await homeSecurity(w.deps)).toBeUndefined();
  });

  it("is gone when the last one is accepted, comes back when it is reopened, and the list's filter shows the same", async () => {
    const w = world();
    await scanHandsIn(w, [lodash()]);
    const id = w.findings(WEB.id)[0]!.id;
    const waiting = async () => {
      const list = bodyOf(await http(asApp("GET", "/api/security/findings"), w.deps));
      return list.findings.filter(shownAsNeedingDecision).length;
    };
    expect(await waiting()).toBe(1);
    const accept = await http(asApp("POST", `/api/security/findings/${id}/state`, JSON.stringify({ state: "accepted", until: new Date(NOW + 30 * 86_400_000).toISOString().slice(0, 10), reason: "Not reachable in our build." })), w.deps);
    expect(accept.statusCode).toBe(200);
    expect(await homeSecurity(w.deps)).toBeUndefined();
    expect(await waiting()).toBe(0);
    expect((await http(asApp("POST", `/api/security/findings/${id}/state`, JSON.stringify({ state: "new" })), w.deps)).statusCode).toBe(200);
    expect(await homeSecurity(w.deps)).toMatchObject({ count: 1 });
    expect(await waiting()).toBe(1);
  });
});

describe("Needs you, with a fix of merge conflicts going and Security's card (main's #93)", () => {
  it("counts the Security card as one and the ticket being fixed as none, as Home's group shows them", async () => {
    const { withFixes } = await import("../src/web/development/fixing");
    const { needsYouCount } = await import("@autopilot/core");
    const pull = { repo: "acme/site", number: 31, url: "https://github.com/acme/site/pull/31", state: "open" };
    const row = { key: "ENG-31", status: "needs_you", updatedAt: AT, parts: [{ pull }] };
    const gate = { id: "gate-31", kind: "ready_to_merge", ticketKey: "ENG-31" };
    const other = { id: "gate-40", kind: "answer", ticketKey: "ENG-40" };
    const home = { tickets: [row], gates: [gate, other], cards: {}, pipeline: [], security: { count: 2, exploited: 1, repos: 1 } } as never;
    const fixes = new Map([["ENG-31", [{ state: "fixing", repo: pull.repo, number: 31, why: null, at: NOW }]]]) as never;
    const shown = withFixes(home, fixes) as { gates: { id: string }[]; security?: unknown };
    // The fix is an agent's work: its gate leaves Needs you. The Security card stays, as one.
    expect(shown.gates.map((one) => one.id)).toEqual(["gate-40"]);
    expect(shown.security).toEqual({ count: 2, exploited: 1, repos: 1 });
    expect(needsYouCount(shown as never)).toBe(2);
  });
});
