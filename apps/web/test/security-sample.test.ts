/**
 * Security's made-up answers, held to the contract: what the sample server gives is what the
 * shared checks take, so a screen built on the sample works on the real server's shape.
 */
import {
  FINDING_KINDS,
  FINDING_STATES,
  SECURITY_SAID,
  SEVERITIES,
  compareFindings,
  isFindingDetail,
  isFindingTicketResult,
  isFindingsData,
  isScanStarted,
  isSecurityReposData,
  isSecuritySettingsData,
  isSendFindingsResult,
  totalsOf,
  urgentCount,
} from "@autopilot/core/screens";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FindingDetail, FindingsData, SecurityReposData, SecuritySettingsData } from "../src/api/types";
import type { SampleAnswer } from "../src/sample/registry";

type Sample = typeof import("../src/sample/security");

let sample: Sample;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-03-02T12:00:00Z"));
  // Each test starts from the sample as the page loads it.
  vi.resetModules();
  sample = await import("../src/sample/security");
});

afterEach(() => {
  vi.useRealTimers();
});

/** Asks the sample what the server would be asked. Waits out the time a made-up answer takes. */
async function ask(
  method: "GET" | "POST" | "PUT",
  path: string,
  { params = {}, body, scenario = null }: { params?: Record<string, string>; body?: unknown; scenario?: string | null } = {},
): Promise<SampleAnswer> {
  const route = sample.SECURITY_SAMPLES.find((one) => one.method === method && one.path === path);
  if (!route) throw new Error(`the sample has no ${method} ${path}`);
  const answer = Promise.resolve(route.answer({ params, query: new URLSearchParams(), body, scenario }));
  await vi.runAllTimersAsync();
  return answer;
}

const findings = async (scenario: string | null = null) =>
  (await ask("GET", "/api/security/findings", { scenario })).body as FindingsData;
const finding = async (id: string) => (await ask("GET", "/api/security/findings/:id", { params: { id } })).body as FindingDetail;
const repos = async (scenario: string | null = null) =>
  (await ask("GET", "/api/security/repositories", { scenario })).body as SecurityReposData;
const settings = async () => (await ask("GET", "/api/security/settings")).body as SecuritySettingsData;

describe("the sample's Security answers", () => {
  it("are what the shared checks take", async () => {
    const list = await findings();
    expect(isFindingsData(list)).toBe(true);
    for (const row of list.findings) expect(isFindingDetail(await finding(row.id)), row.title).toBe(true);
    expect(isSecurityReposData(await repos())).toBe(true);
    expect(isSecuritySettingsData(await settings())).toBe(true);
  });

  it("have every kind, every severity and every state, to judge the design by", async () => {
    const { findings: rows } = await findings();
    expect(new Set(rows.map((row) => row.kind))).toEqual(new Set(FINDING_KINDS));
    expect(new Set(rows.map((row) => row.severity))).toEqual(new Set(SEVERITIES));
    expect(new Set(rows.map((row) => row.state))).toEqual(new Set(FINDING_STATES));
  });

  it("list the findings most urgent first, with totals that count them", async () => {
    const list = await findings();
    expect(list.findings.map((row) => row.id)).toEqual([...list.findings].sort(compareFindings).map((row) => row.id));
    expect(list.totals).toEqual(totalsOf(list.findings));
    expect(list.findings[0]).toMatchObject({ cve: "CVE-2021-44228", exploited: true });
    expect(sample.sampleUrgentFindings(null)).toBe(urgentCount(list.totals));
    expect(urgentCount(list.totals)).toBeGreaterThan(0);
  });

  it("end the trend on today's open findings", async () => {
    const list = await findings();
    expect(list.trend.at(-1)).toMatchObject({ day: "2026-03-02", open: list.totals.open });
    const days = list.trend.map((point) => point.day);
    expect(days).toEqual([...days].sort());
    expect(new Set(days).size).toBe(days.length);
  });

  it("give a vulnerability its CVE id, its package with both versions, a score and a word on whether it is exploited", async () => {
    const { findings: rows } = await findings();
    const named = rows.filter((row) => row.cve !== null);
    expect(named.length).toBeGreaterThan(8);
    for (const row of named) {
      // A CVE that no newer build of its base fixes yet has no fixed version to name.
      const fixed = row.base?.fix === "none" ? null : expect.any(String);
      expect(row.package, row.cve ?? "").toMatchObject({ found: expect.any(String), fixed });
      expect(row.score, row.cve ?? "").toEqual(expect.any(Number));
      expect(row.exploited, row.cve ?? "").toEqual(expect.any(Boolean));
      expect(row.names.length, row.cve ?? "").toBeGreaterThan(0);
    }
  });

  it("never carry a line of a file a secret is in", async () => {
    const { findings: rows } = await findings();
    const secrets = rows.filter((row) => row.kind === "secret");
    expect(secrets.length).toBeGreaterThan(0);
    for (const row of secrets) {
      const page = await finding(row.id);
      expect(page.evidence.length).toBeGreaterThan(0);
      expect(page.evidence.every((seen) => seen.lines === null)).toBe(true);
    }
  });

  it("have more than three repositories, in several languages, in every state of scanning", async () => {
    const { repos: all } = await repos();
    expect(all.length).toBeGreaterThan(3);
    expect(new Set(all.map((repo) => repo.language)).size).toBeGreaterThan(3);
    expect(all.some((repo) => repo.lastScan === null && repo.open === null)).toBe(true);
    expect(all.some((repo) => repo.lastScan?.ok === false)).toBe(true);
    expect(all.some((repo) => repo.scanning !== null)).toBe(true);
    expect(all.some((repo) => repo.open !== null && Object.values(repo.open.kinds).every((count) => count === 0))).toBe(true);
    // Every finding is in a repository the list has.
    const names = new Set(all.map((repo) => repo.fullName));
    for (const row of (await findings()).findings) expect(names.has(row.repo), row.repo).toBe(true);
  });

  it("answer not found for everything, as a server from before Security does", async () => {
    const old = { scenario: "old" };
    for (const path of ["/api/security/findings", "/api/security/repositories", "/api/security/settings"]) {
      expect(await ask("GET", path, old)).toEqual({ status: 404, body: { error: "not found" } });
    }
    expect(await ask("GET", "/api/security/findings/:id", { ...old, params: { id: "f1a0c94e2b71" } })).toMatchObject({ status: 404 });
    expect(await ask("POST", "/api/security/scans", { ...old, body: { repo: "example-org/web" } })).toMatchObject({ status: 404 });
    expect(sample.sampleUrgentFindings("old")).toBeUndefined();
  });

  it("have nothing before the first scan", async () => {
    const list = await findings("empty");
    expect(isFindingsData(list)).toBe(true);
    expect(list).toMatchObject({ findings: [], trend: [], lastScanAt: null });
    const { repos: all } = await repos("empty");
    expect(all.length).toBeGreaterThan(3);
    expect(all.every((repo) => repo.lastScan === null && repo.open === null && repo.scanning === null)).toBe(true);
    expect(sample.sampleUrgentFindings("empty")).toBeUndefined();
  });
});

describe("the sample's Security actions", () => {
  const NEW = "c3d91f7e0a26";

  it("make a ticket once, and say whether it was sent to Autopilot", async () => {
    const made = await ask("POST", "/api/security/findings/:id/ticket", { params: { id: NEW }, body: { start: true } });
    expect(made.status).toBe(200);
    expect(isFindingTicketResult(made.body)).toBe(true);
    expect(made.body).toMatchObject({ started: true, finding: { state: "ticket", ticket: { status: "queued" }, can: { ticket: false } } });
    expect((await finding(NEW)).history.at(-1)).toMatchObject({ kind: "ticket", by: "sample-approver" });
    expect(await ask("POST", "/api/security/findings/:id/ticket", { params: { id: NEW }, body: { start: false } })).toEqual({
      status: 409,
      body: { error: SECURITY_SAID.hasTicket },
    });
    expect(await ask("POST", "/api/security/findings/:id/ticket", { params: { id: "none" }, body: { start: false } })).toEqual({
      status: 404,
      body: { error: SECURITY_SAID.noFinding },
    });
  });

  it("accept a risk until a day, and take it back", async () => {
    const before = urgentCount((await findings()).totals);
    const accepted = await ask("POST", "/api/security/findings/:id/state", {
      params: { id: NEW },
      body: { state: "accepted", until: "2026-06-01", reason: "The proxy drops the header." },
    });
    expect(accepted.status).toBe(200);
    expect(isFindingDetail(accepted.body)).toBe(true);
    expect(accepted.body).toMatchObject({
      state: "accepted",
      acceptedUntil: "2026-06-01",
      decision: { until: "2026-06-01", reason: "The proxy drops the header." },
      can: { reopen: true, accept: false },
    });
    // It is no longer open, so the sidebar counts one fewer.
    expect(urgentCount((await findings()).totals)).toBe(before - 1);
    const back = await ask("POST", "/api/security/findings/:id/state", { params: { id: NEW }, body: { state: "new" } });
    expect(back.body).toMatchObject({ state: "new", acceptedUntil: null, decision: null });
    expect(await ask("POST", "/api/security/findings/:id/state", { params: { id: NEW }, body: { state: "new" } })).toEqual({
      status: 409,
      body: { error: SECURITY_SAID.notSetAside },
    });
  });

  it("refuse what the shared check refuses, in its words", async () => {
    const refused = await ask("POST", "/api/security/findings/:id/state", { params: { id: NEW }, body: { state: "dismissed" } });
    expect(refused).toMatchObject({ status: 400, body: { error: expect.stringMatching(/not a problem/) } });
  });

  it("scan a repository once at a time, and finish", async () => {
    const repo = "example-org/web";
    const started = await ask("POST", "/api/security/scans", { body: { repo } });
    expect(started.status).toBe(200);
    expect(isScanStarted(started.body)).toBe(true);
    expect(started.body).toMatchObject({ repo: { fullName: repo, scanning: { trigger: "person" } } });
    expect(await ask("POST", "/api/security/scans", { body: { repo } })).toEqual({
      status: 409,
      body: { error: SECURITY_SAID.scanning },
    });
    vi.advanceTimersByTime(sample.SAMPLE_SCAN_MS);
    const after = (await repos()).repos.find((one) => one.fullName === repo);
    expect(after).toMatchObject({ scanning: null, lastScan: { ok: true, trigger: "person", by: "sample-approver" } });
    expect(await ask("POST", "/api/security/scans", { body: { repo: "example-org/none" } })).toEqual({
      status: 404,
      body: { error: SECURITY_SAID.noRepo },
    });
  });

  it("keep the settings a person saves", async () => {
    const kept = await settings();
    const asked = {
      when: { schedule: { every: "week", hour: 3, weekday: 0 }, onPull: false },
      each: [],
      autoTicket: { on: true },
      sources: [{ key: "github-alerts", on: false }],
    };
    const saved = await ask("PUT", "/api/security/settings", { body: asked });
    expect(saved.status).toBe(200);
    expect(isSecuritySettingsData(saved.body)).toBe(true);
    expect(saved.body).toMatchObject({ when: asked.when, each: [], autoTicket: { on: true }, changedBy: "sample-approver" });
    const now = await settings();
    expect(now.sources.find((source) => source.key === "github-alerts")?.on).toBe(false);
    // A source the save did not name stays as it was.
    expect(now.sources.find((source) => source.key === "osv")?.on).toBe(kept.sources.find((source) => source.key === "osv")?.on);
    const unknown = { ...asked, each: [{ repo: "example-org/none", schedule: asked.when.schedule, onPull: false }] };
    expect(await ask("PUT", "/api/security/settings", { body: unknown })).toEqual({ status: 404, body: { error: SECURITY_SAID.noRepo } });
  });
});

describe("the sample's Send to Autopilot", () => {
  const sendable = async () => (await findings()).findings.filter((row) => row.send !== undefined);

  it("marks what the list may send: open, without a ticket, in a repository Autopilot works on", async () => {
    const rows = await sendable();
    expect(rows.length).toBeGreaterThan(4);
    expect(new Set(rows.map((row) => row.repo))).toEqual(new Set(["example-org/backend", "example-org/mobile", "example-org/web"]));
    // No ticket, or one done with it: its pull request merged and the scan after still saw it.
    expect(rows.every((row) => row.ticket === null ? row.state === "new" : row.state === "ticket" && row.pull?.state === "merged")).toBe(true);
    expect(rows.some((row) => row.ticket !== null)).toBe(true);
    // Three CVEs of one next in web share one fix.
    const next = rows.filter((row) => row.package?.name === "next");
    expect(next).toHaveLength(3);
    expect(new Set(next.map((row) => row.send?.fix)).size).toBe(1);
  });

  it("starts every ticket while Settings sets no limit on runs at once", async () => {
    const rows = await sendable();
    const ids = ["c3d91f7e0a26", ...rows.filter((row) => row.repo === "example-org/mobile").map((row) => row.id)];
    const sent = await ask("POST", "/api/security/send", { body: { ids } });
    const repos = (sent.body as { repos: { outcome: string; why: string | null }[] }).repos;
    expect(repos.map((one) => one.outcome)).toEqual(["sent", "sent"]);
    expect(repos.every((one) => one.why === null)).toBe(true);
  });

  it("shows every outcome: sent, not started because every agent slot is in use, and one left out", async () => {
    // Only a limit that is set can be full.
    const { SETTINGS_SAMPLES } = await import("../src/sample/settings");
    const save = SETTINGS_SAMPLES.find((one) => one.method === "POST" && one.path === "/api/settings/runs-at-once")!;
    expect((await save.answer({ params: {}, query: new URLSearchParams(), body: { limit: 2 }, scenario: null })).status).toBe(200);
    const rows = await sendable();
    const ids = ["c3d91f7e0a26", "f4a82c06d9e1", "d48a02b6e913", ...rows.filter((row) => row.repo === "example-org/mobile").map((row) => row.id)];
    const sent = await ask("POST", "/api/security/send", { body: { ids } });
    expect(sent.status).toBe(200);
    expect(isSendFindingsResult(sent.body)).toBe(true);
    const repos = (sent.body as { repos: { repo: string; outcome: string; findings: number; fellows: number; hasTicket: number; why: string | null }[] }).repos;
    expect(repos.map((one) => [one.repo, one.outcome, one.findings, one.fellows, one.hasTicket])).toEqual([
      ["example-org/web", "sent", 3, 2, 1],
      ["example-org/backend", "sent", 1, 0, 0],
      ["example-org/mobile", "notStarted", 2, 0, 0],
    ]);
    expect(repos[2]!.why).toBe("Every agent slot is in use (2 of 2). Send it once one is free.");
    // Each finding carried has its ticket now, and the list no longer offers it.
    const after = await findings();
    expect(after.findings.filter((row) => row.package?.name === "next").every((row) => row.ticket !== null && row.send === undefined)).toBe(true);
    expect(after.findings.find((row) => row.id === "f4a82c06d9e1")?.ticket?.key).toBe("ENG-950");
  });

  it("names the most severe fixes in a ticket, and says how many did not fit", async () => {
    const backend = (await sendable()).filter((row) => row.repo === "example-org/backend");
    expect(new Set(backend.map((row) => row.send?.fix)).size).toBeGreaterThan(3);
    const sent = await ask("POST", "/api/security/send", { body: { ids: backend.map((row) => row.id) } });
    const [part] = (sent.body as { repos: { findings: number; notFit: number }[] }).repos;
    expect(part!.notFit).toBe(backend.length - part!.findings);
    expect(part!.notFit).toBeGreaterThan(0);
    // What did not fit is still in the list, to be sent next.
    expect((await sendable()).filter((row) => row.repo === "example-org/backend")).toHaveLength(part!.notFit);
  });

  it("makes nothing when Linear cannot, and refuses what the shared check refuses", async () => {
    const [first] = await sendable();
    const failed = await ask("POST", "/api/security/send", { body: { ids: [first!.id] }, scenario: "linear" });
    expect((failed.body as { repos: { outcome: string; ticket: unknown }[] }).repos).toMatchObject([{ outcome: "notMade", ticket: null }]);
    expect((await sendable()).some((row) => row.id === first!.id)).toBe(true);
    expect(await ask("POST", "/api/security/send", { body: { ids: [] } })).toEqual({ status: 400, body: { error: "Tick at least one finding to send." } });
  });
});

describe("the sample's base images", () => {
  it("list only CVEs with a fix: one a moved pin fixes, and ones a package upgrade fixes", async () => {
    const { findings: rows } = await findings();
    const inBases = rows.filter((row) => row.base !== undefined);
    expect(inBases.every((row) => row.kind === "image" && row.place !== null && row.package !== null)).toBe(true);
    // A CVE with no fix is counted on its image, never listed.
    expect(inBases.some((row) => row.base?.fix === "none")).toBe(false);
    const moved = inBases.find((row) => row.base?.fix === "move-pin");
    const upgrades = inBases.filter((row) => row.base?.fix === "upgrade");
    expect(moved?.base).toMatchObject({ pinned: true, latest: expect.stringMatching(/^[0-9a-f]{12}$/) });
    expect(upgrades.length).toBeGreaterThanOrEqual(2);
    // An upgrade names the fixed version, and its fix is a package upgrade in the Dockerfile.
    for (const one of upgrades) {
      expect(one.package?.fixed, one.id).toEqual(expect.any(String));
      expect((await finding(one.id)).fix[0]?.command, one.id).toContain(`--only-upgrade ${one.package!.name}`);
    }
    // The fix of the moved pin is the new FROM line; the page's evidence is the FROM line it changes.
    const page = await finding(moved!.id);
    expect(page.fix[0]?.command).toMatch(new RegExp(`^FROM ${moved!.base!.image}@sha256:${moved!.base!.latest}`));
    expect(page.evidence[0]?.lines?.find((line) => line.hit)?.text).toMatch(/^FROM /);
    expect(page.base).toEqual(moved!.base);
  });

  it("list each repository's images: read ones with what they brought, one that could not be read with why, and none where there are none", async () => {
    const { repos: all } = await repos();
    const images = all.flatMap((repo) => repo.images ?? []);
    expect(images.some((one) => !one.read && one.note !== null)).toBe(true);
    expect(images.some((one) => one.read && one.ships && one.found > 0 && one.severe > one.severeFixed)).toBe(true);
    // A build stage lists nothing, however many CVEs it has.
    expect(images.some((one) => one.read && !one.ships && one.found === 0 && one.severe > 100)).toBe(true);
    for (const one of images) {
      expect(one.severeFixed, one.image).toBeLessThanOrEqual(one.severe);
      if (!one.ships) expect(one.found, one.image).toBe(0);
    }
    expect(all.some((repo) => repo.images === undefined)).toBe(true);
    // What an image brought is what the list has from it.
    const { findings: rows } = await findings();
    for (const repo of all) {
      for (const one of repo.images ?? []) {
        expect(rows.filter((row) => row.repo === repo.fullName && row.base?.image === one.image).length, one.image).toBe(one.found);
      }
    }
    expect((await repos("empty")).repos.every((repo) => repo.images === undefined)).toBe(true);
  });

  it("show the two new sources in Settings, on", async () => {
    const { sources } = await settings();
    expect(sources.filter((source) => ["base-images", "trivy-db"].includes(source.key))).toMatchObject([
      { name: "Trivy DB", kinds: [], on: true },
      { name: "Base images", kinds: ["image"], on: true },
    ]);
  });
});

describe("the sample's EPSS scores and Home card", () => {
  it("gives some findings an EPSS score and others none, and the contract takes both", async () => {
    const data = await findings();
    expect(isFindingsData(data)).toBe(true);
    const scored = data.findings.filter((row) => row.epss !== undefined);
    expect(scored.length).toBeGreaterThan(2);
    expect(data.findings.some((row) => row.epss === undefined)).toBe(true);
    for (const row of scored) {
      expect(row.epss!.probability).toBeGreaterThanOrEqual(0);
      expect(row.epss!.probability).toBeLessThanOrEqual(1);
      expect(row.epss!.percentile).toBeGreaterThanOrEqual(0);
      expect(row.epss!.percentile).toBeLessThanOrEqual(1);
      const page = await finding(row.id);
      expect(page.epss).toEqual(row.epss);
      expect(isFindingDetail(page)).toBe(true);
    }
  });

  it("counts Home's card from what waits on a decision, and has none before a scan", async () => {
    const data = await findings();
    const waiting = data.findings.filter(
      (row) => row.state === "new" && (row.severity === "critical" || (row.severity === "high" && row.exploited === true)),
    );
    expect(waiting.length).toBeGreaterThan(0);
    expect(sample.sampleHomeSecurity(null)).toEqual({
      count: waiting.length,
      exploited: waiting.filter((row) => row.exploited === true).length,
      repos: new Set(waiting.map((row) => row.repo)).size,
    });
    expect(sample.sampleHomeSecurity("empty")).toBeUndefined();
    expect(sample.sampleHomeSecurity("old")).toBeUndefined();
  });

});
