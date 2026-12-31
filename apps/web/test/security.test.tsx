// @vitest-environment jsdom
import { SECURITY_SAID, totalsOf } from "@autopilot/core/screens";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { arrive } from "../src/api/client";
import { ResourceProvider } from "../src/api/resource";
import type {
  FindingDetail,
  FindingRow,
  FindingsData,
  SecurityRepo,
  SecurityReposData,
  SecuritySettingsData,
  Status,
  TrendPoint,
} from "../src/api/types";
import { WAIT_FIRST_MS, WAIT_SETTLE_MS } from "../src/api/actions";
import { FindingPage } from "../src/screens/security/FindingPage";
import { SOME_MAY_BE_SENT } from "../src/screens/security/Findings";
import { NEXT_SCAN_CONFIRMS, kindCount, repoNamer, stateDetail, ticketProgress, versionsText } from "../src/screens/security/labels";
import { SecurityPage, SCAN_REFRESH_MS } from "../src/screens/security/SecurityPage";
import { SEND_ASK_NOTE, overLimit, planLine, sendPlan } from "../src/screens/security/SendBar";
import { SecuritySettings } from "../src/screens/security/SecuritySettings";
import { scaleFor } from "../src/screens/security/Trend";
import { DAY, HOUR, MINUTE, NOW, SESSION, ago, held, homeData, resetBrowser, serve, shellData, signedIn, type Reply } from "./support";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  resetBrowser();
  vi.unstubAllGlobals();
});

/** Lets the page's reads and renders finish, for tests whose clock is all fake (findBy waits on it). */
async function settle() {
  for (let i = 0; i < 8; i++) await act(async () => {});
}

const OSV = { key: "osv", name: "OSV" };
const ALERTS = { key: "github-alerts", name: "GitHub alerts" };
const GITLEAKS = { key: "gitleaks", name: "Gitleaks" };
const OPENGREP = { key: "opengrep", name: "Opengrep" };

function finding(over: Partial<FindingRow> = {}): FindingRow {
  return {
    id: "f1a0c94e2b71",
    kind: "dependency",
    severity: "critical",
    state: "new",
    title: "Remote code execution in Log4j (Log4Shell)",
    cve: "CVE-2021-44228",
    names: ["GHSA-jfh8-c2jp-5v3q", "CWE-502"],
    score: 10,
    exploited: true,
    package: { ecosystem: "Maven", name: "org.apache.logging.log4j:log4j-core", found: "2.14.1", fixed: "2.15.0" },
    repo: "example-org/payments-service",
    place: { path: "pom.xml", line: 49, url: "https://example.com/payments-service/pom.xml#L49" },
    sources: [OSV, ALERTS],
    firstSeenAt: ago(6 * DAY),
    lastSeenAt: ago(2 * HOUR),
    stateAt: ago(6 * DAY),
    ticket: null,
    pull: null,
    acceptedUntil: null,
    ...over,
  };
}

const LOG4J = finding();
const NEXT = finding({
  id: "c3d91f7e0a26",
  title: "Middleware can be skipped in Next.js",
  cve: "CVE-2025-29927",
  names: ["GHSA-f82v-jwr5-mffw"],
  score: 9.1,
  exploited: false,
  package: { ecosystem: "npm", name: "next", found: "14.2.3", fixed: "14.2.25" },
  repo: "example-org/web",
  place: { path: "package-lock.json", line: 4127, url: "https://example.com/web/package-lock.json#L4127" },
  firstSeenAt: ago(2 * HOUR),
  state: "ticket",
  ticket: { key: "ENG-952", url: "https://example.com/linear/ENG-952", status: "agent_working" },
});
const SECRET = finding({
  id: "a90f4be7d215",
  kind: "secret",
  title: "AWS access key in scripts/seed_data.py",
  cve: null,
  names: ["aws-access-token"],
  score: null,
  exploited: null,
  package: null,
  repo: "example-org/backend",
  place: { path: "scripts/seed_data.py", line: 12, url: "https://example.com/backend/scripts/seed_data.py#L12" },
  sources: [GITLEAKS],
  firstSeenAt: ago(2 * DAY),
});
const SQL = finding({
  id: "5e61a3c8b7d0",
  kind: "code",
  severity: "high",
  title: "SQL built from what the request sends",
  cve: null,
  names: ["CWE-89"],
  score: null,
  exploited: null,
  package: null,
  repo: "example-org/backend",
  place: { path: "app/reports/views.py", line: 88, url: "https://example.com/backend/app/reports/views.py#L88" },
  sources: [OPENGREP],
  firstSeenAt: ago(19 * DAY),
  state: "fixing",
  ticket: { key: "ENG-949", url: "https://example.com/linear/ENG-949", status: "needs_you" },
  pull: { repo: "example-org/backend", number: 88, url: "https://example.com/backend/pull/88", state: "open" },
});
const LODASH = finding({
  id: "30e5c8a14f9b",
  severity: "medium",
  title: "lodash can be made to change an object's prototype",
  cve: "CVE-2020-8203",
  names: [],
  score: 7.4,
  exploited: false,
  package: { ecosystem: "npm", name: "lodash", found: "4.17.15", fixed: "4.17.19" },
  repo: "example-org/web",
  place: { path: "package-lock.json", line: 3310, url: "https://example.com/web/package-lock.json#L3310" },
  sources: [OSV],
  firstSeenAt: ago(40 * DAY),
  state: "fixed",
});
const MINIMIST = finding({
  id: "e5170c3ad48f",
  severity: "low",
  title: "minimist can be made to change an object's prototype",
  cve: "CVE-2021-44906",
  names: [],
  score: 3.1,
  exploited: false,
  package: { ecosystem: "npm", name: "minimist", found: "1.2.5", fixed: null },
  repo: "example-org/mobile",
  place: { path: "yarn.lock", line: 5120, url: "https://example.com/mobile/yarn.lock#L5120" },
  sources: [OSV],
  firstSeenAt: ago(30 * DAY),
  state: "accepted",
  acceptedUntil: "2026-05-01",
});

/** As a server may send them: in no order. The screen puts the most urgent first. */
const ROWS = [MINIMIST, SQL, LODASH, SECRET, NEXT, LOG4J];

const day = (back: number): string => new Date(NOW - back * DAY).toISOString().slice(0, 10);
const point = (back: number, critical: number, high: number, medium: number, found = 0, fixed = 0): TrendPoint => ({
  day: day(back),
  open: { critical, high, medium, low: 0, info: 0 },
  found,
  fixed,
});

function findings(over: Partial<FindingsData> = {}): FindingsData {
  return {
    generatedAt: ago(0),
    findings: ROWS,
    more: false,
    totals: totalsOf(ROWS),
    lastScanAt: ago(2 * HOUR),
    trend: [point(2, 4, 2, 1), point(1, 3, 2, 1, 0, 1), point(0, 3, 1, 0, 1, 2)],
    ...over,
  };
}

function repo(over: Partial<SecurityRepo> = {}): SecurityRepo {
  return {
    fullName: "example-org/web",
    url: "https://example.com/web",
    language: "TypeScript",
    branch: "main",
    lastScan: {
      at: ago(2 * HOUR),
      commit: "9c1e4b7d2a3f4e5a6b7c8d9e0f1a2b3c4d5e6f70",
      ok: true,
      detail: null,
      looked: ["dependency", "code", "secret", "workflow"],
      trigger: "schedule",
      by: null,
    },
    scanning: null,
    nextScanAt: new Date(NOW + 6 * HOUR).toISOString(),
    open: {
      kinds: { dependency: 2, code: 1, secret: 0, image: 0, workflow: 1 },
      severities: { critical: 1, high: 1, medium: 2, low: 0, info: 0 },
    },
    ...over,
  };
}

const WEB = repo();
const GATEWAY = repo({
  fullName: "example-org/edge-gateway",
  url: "https://example.com/edge-gateway",
  language: "Go",
  scanning: { since: ago(4 * MINUTE), trigger: "person", by: "sample-approver" },
});
const OPS = repo({
  fullName: "example-org/ops-scripts",
  url: "https://example.com/ops-scripts",
  language: "Shell",
  lastScan: {
    at: ago(DAY),
    commit: null,
    ok: false,
    detail: "The repository could not be copied: the clone timed out.",
    looked: [],
    trigger: "person",
    by: "sample-admin",
  },
  nextScanAt: null,
  open: null,
});
const PIPELINE = repo({
  fullName: "example-org/data-pipeline",
  url: "https://example.com/data-pipeline",
  language: "Python",
  lastScan: null,
  open: null,
});

function repos(over: Partial<SecurityReposData> = {}): SecurityReposData {
  return { generatedAt: ago(0), repos: [WEB, GATEWAY, OPS, PIPELINE], more: false, canScan: true, whyNot: null, ...over };
}

function detail(over: Partial<FindingDetail> = {}): FindingDetail {
  return {
    ...LOG4J,
    generatedAt: ago(0),
    summary: "Log4j 2 looks up JNDI names it finds in the text it logs.",
    why: "payments-service logs the User-Agent header of every request.",
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H",
    commit: "5b8842c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6",
    evidence: [
      {
        place: { path: "pom.xml", line: 49, url: "https://example.com/payments-service/pom.xml#L49" },
        note: "log4j-core 2.14.1, named directly in the build file.",
        lines: [
          { n: 48, text: "    <artifactId>log4j-core</artifactId>", hit: false },
          { n: 49, text: "    <version>2.14.1</version>", hit: true },
        ],
      },
    ],
    fix: [
      { text: "Raise log4j-core to 2.17.1 or later in pom.xml.", command: "<version>2.17.1</version>" },
      { text: "Build, then check that no older copy comes in through another package.", command: null },
    ],
    reports: [
      { source: OSV, ref: "GHSA-jfh8-c2jp-5v3q", url: "https://example.com/osv/GHSA-jfh8-c2jp-5v3q", at: ago(6 * DAY) },
      { source: ALERTS, ref: null, url: null, at: ago(5 * DAY) },
    ],
    history: [{ at: ago(6 * DAY), kind: "found", text: "Found by OSV and GitHub alerts.", by: null, url: null }],
    decision: null,
    links: [{ label: "The advisory", url: "https://example.com/advisories/log4shell" }],
    can: { ticket: true, start: true, accept: true, dismiss: true, reopen: false, whyNot: null },
    ...over,
  };
}

const NO_ACTIONS = { ticket: false, start: false, accept: false, dismiss: false, reopen: false, whyNot: null };

function settings(over: Partial<SecuritySettingsData> = {}): SecuritySettingsData {
  return {
    generatedAt: ago(0),
    when: { schedule: { every: "off", hour: 6, weekday: 1 }, onPull: false },
    each: [],
    autoTicket: { on: false },
    sources: [
      { key: "osv", name: "OSV", what: "The open-source vulnerability database.", kinds: ["dependency"], on: true, note: null },
      {
        key: "github-alerts",
        name: "GitHub alerts",
        what: "The Dependabot alerts GitHub raises itself.",
        kinds: ["dependency"],
        on: true,
        note: "Dependabot alerts are turned off in example-org/edge-gateway.",
      },
      { key: "epss", name: "EPSS", what: "How likely each CVE is to be exploited.", kinds: [], on: false, note: null },
    ],
    repos: ["example-org/web", "example-org/backend", "example-org/docs-site"],
    changedBy: null,
    changedAt: null,
    canSave: true,
    whyNot: null,
    ...over,
  };
}

const NOT_FOUND: Reply = { status: 404, body: { error: "not found" } };

function openSecurity(routes: Record<string, Reply | Reply[]> = {}, address = "/security") {
  signedIn();
  window.history.replaceState(null, "", address);
  const calls = serve({
    "GET /api/security/findings": { status: 200, body: findings() },
    "GET /api/security/repositories": { status: 200, body: repos() },
    ...routes,
  });
  render(
    <ResourceProvider>
      <SecurityPage params={{}} />
    </ResourceProvider>,
  );
  return calls;
}

function openFinding(body: FindingDetail = detail(), routes: Record<string, Reply | Reply[]> = {}) {
  signedIn();
  window.history.replaceState(null, "", `/security/findings/${body.id}`);
  const calls = serve({ [`GET /api/security/findings/${body.id}`]: { status: 200, body }, ...routes });
  render(
    <ResourceProvider>
      <FindingPage params={{ id: body.id }} />
    </ResourceProvider>,
  );
  return calls;
}

function openSettings(routes: Record<string, Reply | Reply[]> = {}) {
  signedIn();
  const calls = serve({ "GET /api/security/settings": { status: 200, body: settings() }, ...routes });
  render(
    <ResourceProvider>
      <SecuritySettings />
    </ResourceProvider>,
  );
  return calls;
}

/** Each row's cells, as text, once the rows are there. */
async function cells(name: string): Promise<string[][]> {
  await waitFor(() => expect(screen.getByRole("table", { name }).getAttribute("aria-busy")).toBeNull());
  return within(screen.getByRole("table", { name }))
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent ?? ""));
}

const FINDINGS = "Findings, most urgent first";
const REPOSITORIES = "Repositories and their scans";
const pick = (name: string, value: string) => fireEvent.change(screen.getByRole("combobox", { name }), { target: { value } });
/** Picks one of the State filter's choices, by its words (a count beside it aside). */
const choose = (label: string) => fireEvent.click(screen.getByRole("radio", { name: new RegExp(`^${label}(, [\\d,]+)?$`) }));
/** The State filter's choices as a person hears them, and the one picked. */
const stateChoices = () => {
  const radios = within(screen.getByRole("radiogroup", { name: "State" })).getAllByRole("radio");
  return { names: radios.map((radio) => radio.getAttribute("aria-label") ?? radio.textContent), picked: radios.find((radio) => radio.getAttribute("aria-checked") === "true")?.textContent };
};
const sentBody = (calls: { method: string; url: string; body: string | null }[], method: string, url: string) =>
  calls.filter((call) => call.method === method && call.url === url).map((call) => JSON.parse(call.body ?? "null") as unknown);

describe("Security in the frame", () => {
  it("is the eighth place in the sidebar (after Usage), with the count of critical and high findings that need you", async () => {
    signedIn();
    window.history.replaceState(null, "", "/security");
    serve({
      "GET /api/session": { status: 200, body: SESSION },
      "GET /api/home": { status: 200, body: homeData() },
      "GET /api/shell": { status: 200, body: shellData({ counts: { security: 12 } }) },
      "GET /api/security/findings": { status: 200, body: findings() },
      "GET /api/security/repositories": { status: 200, body: repos() },
    });
    render(<App arrival={arrive()} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Security" })).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "Main" });
    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/",
      "/development",
      "/runners",
      "/releases",
      "/environments",
      "/insights",
      "/usage",
      "/security",
      "/settings",
    ]);
    const place = await within(nav).findByRole("link", { name: "Security, 12" });
    expect(place.getAttribute("aria-current")).toBe("page");
    expect(place.querySelector(".sidebar__count")?.textContent).toBe("12");
    expect(document.title).toBe("Security · Autopilot");
    // Nothing on screen speaks of infrastructure: that part comes later.
    expect(document.body.textContent).not.toMatch(/infrastructure/i);
  });

  it("shows no count when nothing urgent is open, and a finding's page under the same place", async () => {
    signedIn();
    window.history.replaceState(null, "", `/security/findings/${LOG4J.id}`);
    serve({
      "GET /api/session": { status: 200, body: SESSION },
      "GET /api/home": { status: 200, body: homeData() },
      "GET /api/shell": { status: 200, body: shellData() },
      [`GET /api/security/findings/${LOG4J.id}`]: { status: 200, body: detail() },
    });
    render(<App arrival={arrive()} />);
    expect(await screen.findByRole("heading", { level: 1, name: LOG4J.title })).toBeTruthy();
    // The frame's data is there: its meter shows.
    await screen.findByRole("meter", { name: "Agent runs" });
    const place = within(screen.getByRole("navigation", { name: "Main" })).getByRole("link", { name: "Security" });
    expect(place.getAttribute("aria-current")).toBe("page");
    expect(place.textContent).toBe("Security");
  });
});

describe("Findings", () => {
  it("opens on what needs you, every repository's in one table, most urgent first; what was sent is a choice away", async () => {
    openSecurity();
    const rows = await cells(FINDINGS);
    // Known exploited first, then by severity and score. What was sent to Autopilot, fixed or set aside is not listed.
    expect(rows.map((row) => row[1])).toEqual([expect.stringContaining("CVE-2021-44228"), expect.stringContaining("aws-access-token")]);
    // One State filter, every choice in sight, with how many need you and how many were sent.
    expect(stateChoices()).toEqual({
      names: ["Needs you, 2", "Sent to Autopilot, 2", "Fixed", "Accepted", "Dismissed", "All"],
      picked: "Needs you2",
    });
    expect(screen.queryByRole("combobox", { name: "State" })).toBeNull();
    const [log4j, secret] = rows;
    expect(log4j?.[0]).toBe("CriticalCVSS 10.0Known exploited");
    expect(log4j?.[1]).toContain("Dependency · Remote code execution in Log4j (Log4Shell)");
    expect(log4j?.[2]).toBe("org.apache.logging.log4j:log4j-core2.14.1 → 2.15.0");
    expect(log4j?.[3]).toBe("payments-servicepom.xml:49");
    expect(log4j?.[4]).toBe("OSV,GitHub alerts");
    expect(log4j?.[5]).toBe("6 d");
    expect(log4j?.[6]).toBe("New");
    // A secret has no CVE, no score and no package: its rule's name leads, and the cell says so.
    expect(secret?.[0]).toBe("Critical");
    expect(secret?.[1]).toContain("Secret · AWS access key in scripts/seed_data.py");
    expect(secret?.[2]).toBe("–No package");
    expect(secret?.[4]).toBe("Gitleaks");
    // A row opens the finding's page, and holds a link to it for the keyboard.
    const link = within(screen.getByRole("table", { name: FINDINGS })).getByRole("link", { name: "CVE-2021-44228" });
    expect(link.getAttribute("href")).toBe("/security/findings/f1a0c94e2b71");
    // The tab says how many need you; the header, when the last scan finished and how old the list is.
    expect(screen.getByRole("tab", { name: "Findings, 2" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Repositories, 4" })).toBeTruthy();
    expect(screen.getByText(/Last scan 2 h ago/)).toBeTruthy();
    expect(screen.getByText("Data just now")).toBeTruthy();

    // Sent to Autopilot: each says how far its ticket is, and the address keeps the choice.
    choose("Sent to Autopilot");
    const sent = await cells(FINDINGS);
    expect(sent.map((row) => row[1])).toEqual([expect.stringContaining("CVE-2025-29927"), expect.stringContaining("CWE-89")]);
    expect(sent[0]?.[0]).toBe("CriticalCVSS 9.1");
    expect(sent[0]?.[6]).toBe("In progressENG-952");
    expect(sent[1]?.[6]).toBe("Pull request openENG-949 · #88");
    expect(window.location.search).toBe("?state=sent");
    expect(stateChoices().picked).toBe("Sent to Autopilot2");
    // Neither can be sent again: the list has no tick boxes.
    expect(screen.queryByRole("checkbox")).toBeNull();
    choose("Needs you");
    expect(await cells(FINDINGS)).toHaveLength(2);
    expect(window.location.search).toBe("");
  });

  it("says what is open now by severity, and how many are known to be exploited", async () => {
    openSecurity();
    await cells(FINDINGS);
    const totals = screen.getByRole("region", { name: "Open findings now" });
    const tiles = within(totals)
      .getAllByRole("term")
      .map((term) => `${term.textContent}: ${term.nextElementSibling?.textContent}`);
    expect(tiles).toEqual(["Critical: 3", "High: 1", "Medium: 0", "Low and info: 0", "Known exploited: 1 on CISA's list"]);
  });

  it("draws the trend, reads a day with the arrow keys, and gives the same numbers as a table", async () => {
    openSecurity();
    await cells(FINDINGS);
    const card = screen.getByRole("region", { name: "Open findings over time" });
    expect(within(card).getByText("Critical and high: down 2 since 28 Feb")).toBeTruthy();
    const chart = within(card).getByRole("img");
    expect(chart.getAttribute("aria-label")).toBe(
      "Open findings from 28 Feb 2026 to 2 Mar 2026. Critical and high went from 6 to 4, all open from 7 to 4.",
    );
    // The line over the chart is its legend and its readout: the newest day until another is read.
    const legend = () => within(card).getAllByRole("listitem").map((item) => item.textContent);
    expect(legend()).toEqual(["4 critical and high", "4 open in all", "2 Mar 2026 · 1 found · 2 fixed"]);
    const plot = within(card).getByRole("group");
    fireEvent.keyDown(plot, { key: "ArrowLeft" });
    expect(legend()).toEqual(["5 critical and high", "6 open in all", "1 Mar 2026 · 0 found · 1 fixed"]);
    fireEvent.keyDown(plot, { key: "Home" });
    expect(legend()).toEqual(["6 critical and high", "7 open in all", "28 Feb 2026 · 0 found · 0 fixed"]);
    fireEvent.keyDown(plot, { key: "Escape" });
    expect(legend()[2]).toBe("2 Mar 2026 · 1 found · 2 fixed");

    fireEvent.click(within(card).getByRole("button", { name: "Show as a table" }));
    const table = within(card).getByRole("table", { name: "Open findings at the end of each day, newest first" });
    expect(within(table).getAllByRole("row").map((row) => row.textContent)).toEqual([
      "DayCritical and highAll openFoundFixed",
      "2 Mar 20264412",
      "1 Mar 20265601",
      "28 Feb 20266700",
    ]);
    expect(within(card).getByRole("button", { name: "Show the chart" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps the scale's lines to round numbers, four steps at most", () => {
    expect(scaleFor(1)).toEqual({ top: 1, step: 1 });
    expect(scaleFor(4)).toEqual({ top: 4, step: 1 });
    expect(scaleFor(7)).toEqual({ top: 8, step: 2 });
    expect(scaleFor(27)).toEqual({ top: 30, step: 10 });
    expect(scaleFor(180)).toEqual({ top: 200, step: 50 });
  });

  it("cuts the list down by repository, severity, kind and state, and keeps the choice in the address", async () => {
    openSecurity();
    await cells(FINDINGS);
    const names = async () => (await cells(FINDINGS)).map((row) => row[1]?.match(/CVE-\d+-\d+|CWE-\d+|aws-access-token/)?.[0]);

    // Every repository Autopilot can see is offered, with findings or not.
    const offered = within(screen.getByRole("combobox", { name: "Repository" })).getAllByRole("option").map((option) => option.textContent);
    expect(offered).toEqual(["All repositories", "backend", "data-pipeline", "edge-gateway", "mobile", "ops-scripts", "payments-service", "web"]);

    pick("Repository", "example-org/backend");
    expect(await names()).toEqual(["aws-access-token"]);
    expect(window.location.search).toBe("?repo=example-org%2Fbackend");
    // The counts are of what the other filters show.
    expect(stateChoices().names.slice(0, 2)).toEqual(["Needs you, 1", "Sent to Autopilot, 1"]);
    choose("Sent to Autopilot");
    expect(await names()).toEqual(["CWE-89"]);
    expect(window.location.search).toBe("?repo=example-org%2Fbackend&state=sent");
    pick("Kind", "secret");
    expect((await cells(FINDINGS))[0]).toEqual(["No finding fits the filters."]);
    expect(stateChoices().names.slice(0, 2)).toEqual(["Needs you, 1", "Sent to Autopilot, 0"]);
    // Clear filters leaves the State choice as it is: it is in sight.
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(window.location.search).toBe("?state=sent");
    expect(stateChoices().picked).toBe("Sent to Autopilot2");
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    choose("Needs you");
    expect(window.location.search).toBe("");

    pick("Severity", "critical");
    expect(await names()).toEqual(["CVE-2021-44228", "aws-access-token"]);
    pick("Severity", "any");

    // Fixed, accepted and dismissed findings are there under their state, and under All.
    choose("Fixed");
    expect(await names()).toEqual(["CVE-2020-8203"]);
    expect((await cells(FINDINGS))[0]?.[6]).toBe("Fixed");
    choose("Accepted");
    expect((await cells(FINDINGS))[0]?.[6]).toBe("Accepteduntil 1 May 2026");
    expect((await cells(FINDINGS))[0]?.[2]).toBe("minimist1.2.5, no fix yet");
    choose("All");
    expect(await names()).toEqual(["CVE-2021-44228", "CVE-2025-29927", "aws-access-token", "CWE-89", "CVE-2020-8203", "CVE-2021-44906"]);
    expect(window.location.search).toBe("?state=all");

    choose("Dismissed");
    expect((await cells(FINDINGS))[0]).toEqual(["Nothing has been dismissed."]);
  });

  it("says so when nothing needs you, and when nothing was sent", async () => {
    openSecurity({ "GET /api/security/findings": { status: 200, body: findings({ findings: [NEXT, SQL, LODASH], totals: totalsOf([NEXT, SQL, LODASH]) }) } });
    expect((await cells(FINDINGS))[0]).toEqual(["Nothing needs you. What was sent to Autopilot is under Sent to Autopilot."]);
    expect(stateChoices().names.slice(0, 2)).toEqual(["Needs you, 0", "Sent to Autopilot, 2"]);
    cleanup();
    resetBrowser();

    vi.stubGlobal("scrollTo", vi.fn());
    openSecurity({ "GET /api/security/findings": { status: 200, body: findings({ findings: [LOG4J, LODASH], totals: totalsOf([LOG4J, LODASH]) }) } }, "/security?state=sent");
    expect((await cells(FINDINGS))[0]).toEqual(["Nothing is with Autopilot now."]);
  });

  it("counts what needs you and what was sent before the list was cut, as the server counted them", async () => {
    // The server lists the most urgent only, and counts all of them.
    const totals = { ...totalsOf(ROWS), open: { critical: 300, high: 200, medium: 100, low: 50, info: 26 }, sent: { critical: 250, high: 150, medium: 50, low: 14, info: 0 } };
    openSecurity({ "GET /api/security/findings": { status: 200, body: findings({ more: true, totals }) } });
    await cells(FINDINGS);
    expect(stateChoices().names.slice(0, 2)).toEqual(["Needs you, 212", "Sent to Autopilot, 464"]);
    expect(screen.getByRole("tab", { name: "Findings, 212" })).toBeTruthy();
    // Cut by another filter, they count what the list holds.
    pick("Repository", "example-org/backend");
    expect(stateChoices().names.slice(0, 2)).toEqual(["Needs you, 1", "Sent to Autopilot, 1"]);
  });

  it("finds a finding by its CVE id, by another of its names, or by its package", async () => {
    openSecurity();
    await cells(FINDINGS);
    const search = screen.getByRole("searchbox", { name: "Search by CVE id, package or title" });
    fireEvent.change(search, { target: { value: "cve-2025-29927" } });
    // It was sent to Autopilot: the count says so, and the choice finds it.
    expect((await cells(FINDINGS))[0]).toEqual(["No finding fits the filters."]);
    expect(stateChoices().names.slice(0, 2)).toEqual(["Needs you, 0", "Sent to Autopilot, 1"]);
    choose("Sent to Autopilot");
    expect((await cells(FINDINGS)).map((row) => row[2])).toEqual(["next14.2.3 → 14.2.25"]);
    expect(window.location.search).toBe("?q=cve-2025-29927&state=sent");
    choose("Needs you");
    fireEvent.change(search, { target: { value: "GHSA-jfh8" } });
    expect((await cells(FINDINGS)).map((row) => row[1])).toEqual([expect.stringContaining("CVE-2021-44228")]);
    fireEvent.change(search, { target: { value: "log4j-core" } });
    expect(await cells(FINDINGS)).toHaveLength(1);
  });

  it("opens with the filters the address names, so Back from a finding shows the list as it was left", async () => {
    openSecurity({}, "/security?severity=high&state=all&q=sql");
    expect((await cells(FINDINGS)).map((row) => row[1])).toEqual([expect.stringContaining("CWE-89")]);
    expect((screen.getByRole("combobox", { name: "Severity" }) as HTMLSelectElement).value).toBe("high");
    expect(stateChoices().picked).toBe("All");
    expect((screen.getByRole("searchbox") as HTMLInputElement).value).toBe("sql");
  });

  it("still shows what an address from before the State choices asked for", async () => {
    // state=open: what needs you and what was sent, together, as the list then opened.
    openSecurity({}, "/security?state=open");
    expect((await cells(FINDINGS)).map((row) => row[1]?.match(/CVE-\d+-\d+|CWE-\d+|aws-access-token/)?.[0])).toEqual([
      "CVE-2021-44228",
      "CVE-2025-29927",
      "aws-access-token",
      "CWE-89",
    ]);
    expect(stateChoices()).toEqual({
      names: ["Needs you, 2", "Sent to Autopilot, 2", "Fixed", "Accepted", "Dismissed", "All", "Needs you and sent"],
      picked: "Needs you and sent",
    });
    expect(window.location.search).toBe("?state=open");
    // Another choice, and the old one is gone from the row.
    choose("Needs you");
    await cells(FINDINGS);
    expect(stateChoices().names).toHaveLength(6);
    cleanup();
    resetBrowser();

    // state=ticket and state=fixing were what was sent; state=new, what needs you.
    for (const [address, picked] of [["ticket", "Sent to Autopilot2"], ["fixing", "Sent to Autopilot2"], ["new", "Needs you2"]] as const) {
      vi.stubGlobal("scrollTo", vi.fn());
      openSecurity({}, `/security?state=${address}`);
      await cells(FINDINGS);
      expect(stateChoices().picked, address).toBe(picked);
      cleanup();
      resetBrowser();
    }
  });

  it("says so before any scan has run, and leads to where one is started", async () => {
    openSecurity({
      "GET /api/security/findings": {
        status: 200,
        body: findings({ findings: [], totals: totalsOf([]), lastScanAt: null, trend: [] }),
      },
    });
    expect(await screen.findByText("No scan has run yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open Repositories" }));
    expect(await screen.findByRole("table", { name: REPOSITORIES })).toBeTruthy();
    expect(window.location.search).toBe("?tab=repositories");
  });

  it("says when the scans found nothing, and when more were found than are listed", async () => {
    openSecurity({
      "GET /api/security/findings": { status: 200, body: findings({ findings: [], totals: totalsOf([]), trend: [] }) },
    });
    expect(await screen.findByText("Nothing found")).toBeTruthy();
    expect(screen.getByText("The scans have found nothing in any repository. The newest finished 2 h ago.")).toBeTruthy();
    cleanup();
    resetBrowser();

    vi.stubGlobal("scrollTo", vi.fn());
    openSecurity({ "GET /api/security/findings": { status: 200, body: findings({ more: true }) } });
    await cells(FINDINGS);
    expect(screen.getByText("There are more findings than are listed: the most urgent are shown.")).toBeTruthy();
  });

  it("keeps the last answer when a refresh fails, and says the failure with Retry when nothing came", async () => {
    openSecurity({
      "GET /api/security/findings": [
        { status: 200, body: findings() },
        { status: 502, body: { error: "upstream", connector: "GitHub" } },
      ],
    });
    await cells(FINDINGS);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Showing what was loaded before.");
    expect(await cells(FINDINGS)).toHaveLength(2);
    expect(screen.getByText(/could not refresh/)).toBeTruthy();
    cleanup();
    resetBrowser();

    vi.stubGlobal("scrollTo", vi.fn());
    openSecurity({ "GET /api/security/findings": { status: 500, body: { error: "the findings could not be read" } } });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The findings could not be loaded.");
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("says Security is not there yet on a server without it, and breaks nothing", async () => {
    openSecurity({ "GET /api/security/findings": NOT_FOUND, "GET /api/security/repositories": NOT_FOUND });
    expect(await screen.findByText("Security is not there yet")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "Security" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Repositories" }));
    expect(await screen.findByText("Security is not there yet")).toBeTruthy();
    cleanup();
    resetBrowser();

    // A route the server has but has not built answers the same way.
    vi.stubGlobal("scrollTo", vi.fn());
    openSecurity({ "GET /api/security/findings": { status: 501, body: { error: "not built yet" } } });
    expect(await screen.findByText("Security is not there yet")).toBeTruthy();
  });
});

describe("Repositories", () => {
  const openRepositories = (routes: Record<string, Reply | Reply[]> = {}) => openSecurity(routes, "/security?tab=repositories");

  it("lists every repository the App can see, with its last scan and what is open by kind", async () => {
    openRepositories();
    const rows = await cells(REPOSITORIES);
    expect(rows.map((row) => row.slice(1, 8))).toEqual([
      ["Scanned 2 h agoon its schedule · 9c1e4b7", "2", "1", "0", "–None to scan", "1", "in 6 h"],
      ["ScanningStarted 4 min ago by sample-approver", "2", "1", "0", "–None to scan", "1", "in 6 h"],
      [
        "Failed 1 d agoThe repository could not be copied: the clone timed out.",
        "–Not scanned yet",
        "–Not scanned yet",
        "–Not scanned yet",
        "–Not scanned yet",
        "–Not scanned yet",
        "On demand",
      ],
      ["Not scanned yet", "–Not scanned yet", "–Not scanned yet", "–Not scanned yet", "–Not scanned yet", "–Not scanned yet", "in 6 h"],
    ]);
    expect(rows[0]?.[0]).toContain("web");
    expect(rows[0]?.[0]).toContain("TypeScript · main");
    // For a narrow screen the first cell says what the other columns do: once, never twice.
    expect(rows[0]?.[0]).toContain("Open: 2 dependencies · 1 in code · 1 workflow");
    expect(rows[3]?.[0]?.match(/Not scanned yet/g)).toHaveLength(1);
    expect(rows[2]?.[0]).not.toContain("Not scanned yet");
    expect(screen.getByText("4 repositories · 1 scan going")).toBeTruthy();
    // Nothing is assumed of the repositories: the list is the server's, whatever is on it.
    const out = within(screen.getByRole("table", { name: REPOSITORIES })).getAllByRole("link", { name: /where it is kept/ });
    expect(out.map((link) => link.getAttribute("href"))).toEqual([
      "https://example.com/web",
      "https://example.com/edge-gateway",
      "https://example.com/ops-scripts",
      "https://example.com/data-pipeline",
    ]);
  });

  it("starts a scan with Scan now, and looks again every 5 seconds while one is going", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const scanning = { ...WEB, scanning: { since: ago(0), trigger: "person" as const, by: "sample-approver" } };
    const calls = openRepositories({
      "GET /api/security/repositories": [
        { status: 200, body: repos({ repos: [WEB] }) },
        { status: 200, body: repos({ repos: [scanning] }) },
        { status: 200, body: repos({ repos: [scanning] }) },
        { status: 200, body: repos({ repos: [{ ...WEB, lastScan: { ...WEB.lastScan!, at: ago(0) } }] }) },
      ],
      "POST /api/security/scans": { status: 200, body: { repo: scanning } },
    });
    const reads = (url: string) => calls.filter((call) => call.method === "GET" && call.url === url).length;
    await settle();
    expect(reads("/api/security/findings")).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Scan web now" }));
    await settle();
    expect(sentBody(calls, "POST", "/api/security/scans")).toEqual([{ repo: "example-org/web" }]);
    // Its row says so, and nothing else can be started on it.
    const button = screen.getByRole("button", { name: "Scanning web" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText("1 repository · 1 scan going")).toBeTruthy();
    expect(reads("/api/security/repositories")).toBe(2);

    await act(async () => vi.advanceTimersByTime(SCAN_REFRESH_MS));
    await settle();
    expect(reads("/api/security/repositories")).toBe(3);
    await act(async () => vi.advanceTimersByTime(SCAN_REFRESH_MS));
    await settle();
    // The scan is over: the row says when, and the findings are read again (once already when
    // the server answered Scan now, as after every action).
    expect(reads("/api/security/repositories")).toBe(4);
    expect(screen.getByRole("button", { name: "Scan web now" })).toBeTruthy();
    expect(reads("/api/security/findings")).toBe(3);
  });

  it("says why a scan did not start, in the person's words", async () => {
    const calls = openRepositories({
      "GET /api/security/repositories": { status: 200, body: repos({ repos: [WEB] }) },
      "POST /api/security/scans": { status: 409, body: { error: SECURITY_SAID.scanning } },
    });
    await cells(REPOSITORIES);
    fireEvent.click(screen.getByRole("button", { name: "Scan web now" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The scan did not start. A scan of this repository is going already.");
    fireEvent.click(within(alert).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
  });

  it("offers no scan where none can be started, and says why", async () => {
    openRepositories({
      "GET /api/security/repositories": {
        status: 200,
        body: repos({ repos: [WEB], canScan: false, whyNot: "Autopilot has no bucket to keep security findings in yet." }),
      },
    });
    await cells(REPOSITORIES);
    expect((screen.getByRole("button", { name: "Scan web now" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Scans cannot be started here yet. Autopilot has no bucket to keep security findings in yet.")).toBeTruthy();
  });

  it("opens a repository's findings from its name", async () => {
    openRepositories();
    await cells(REPOSITORIES);
    const name = within(screen.getByRole("table", { name: REPOSITORIES })).getByRole("link", { name: "web" });
    expect(name.getAttribute("href")).toBe("?repo=example-org%2Fweb");
    fireEvent.click(name);
    // Its one open finding was sent to Autopilot: nothing in it needs you, and the count says where it is.
    expect(await cells(FINDINGS)).toEqual([["No finding fits the filters."]]);
    expect(stateChoices().names.slice(0, 2)).toEqual(["Needs you, 0", "Sent to Autopilot, 1"]);
    expect(window.location.search).toBe("?repo=example-org%2Fweb");
    expect(screen.getByRole("tab", { name: "Findings, 2" }).getAttribute("aria-selected")).toBe("true");
    choose("Sent to Autopilot");
    expect((await cells(FINDINGS)).map((row) => row[1])).toEqual([expect.stringContaining("CVE-2025-29927")]);
  });

  it("says so when the App can see no repository", async () => {
    openRepositories({ "GET /api/security/repositories": { status: 200, body: repos({ repos: [] }) } });
    expect(await screen.findByText("No repository to scan")).toBeTruthy();
  });
});

describe("A finding's page", () => {
  const region = (name: string) => screen.getByRole("region", { name });

  it("shows a vulnerability with its CVE, why it matters, the evidence, the fix, its sources and its history", async () => {
    openFinding();
    expect(await screen.findByRole("heading", { level: 1, name: LOG4J.title })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Security" }).getAttribute("href")).toBe("/security");
    const header = screen.getByRole("banner");
    expect(header.textContent).toContain("CriticalCVSS 10.0");
    expect(header.textContent).toContain("Known exploited");
    expect(header.textContent).toContain("New");

    // Where it stands: the first of four steps, and nothing done yet.
    const stands = region("Where it stands");
    expect(within(stands).getByRole("list", { name: "Where it stands: Found, step 1 of 4" })).toBeTruthy();
    expect(within(stands).getAllByRole("listitem").map((step) => step.textContent)).toEqual([
      "Found · needs you",
      "Ticket",
      "Pull request",
      "Fixed and verified",
    ]);
    expect(stands.textContent).toContain("Nothing has been done about it yet.");

    expect(region("Why it matters here").textContent).toContain("payments-service logs the User-Agent header of every request.");

    const evidence = region("Evidence");
    expect(evidence.textContent).toContain("At commit 5b8842c");
    expect(within(evidence).getByRole("link", { name: /^pom\.xml:49/ }).getAttribute("href")).toBe(
      "https://example.com/payments-service/pom.xml#L49",
    );
    const lines = within(evidence).getByLabelText("pom.xml:49, as it was scanned");
    expect(lines.textContent).toContain("48    <artifactId>log4j-core</artifactId>");
    expect(lines.querySelector("[data-hit]")?.textContent).toBe("49The finding is on this line:     <version>2.14.1</version>");

    const fix = region("How to fix it");
    expect(within(fix).getAllByRole("listitem")).toHaveLength(2);
    expect(within(fix).getByLabelText("Command").textContent).toBe("<version>2.17.1</version>");

    const facts = region("Details");
    const fact = (term: string) => within(facts).getByText(term).nextElementSibling?.textContent;
    expect(fact("CVE")).toBe("CVE-2021-44228");
    expect(fact("Also known as")).toBe("GHSA-jfh8-c2jp-5v3q, CWE-502");
    expect(fact("Severity")).toBe("Critical · CVSS 10.0CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H");
    expect(fact("Known exploited")).toBe("Yes, on CISA's list of exploited vulnerabilities");
    expect(fact("Package")).toBe("org.apache.logging.log4j:log4j-core · Maven");
    expect(fact("Version found")).toBe("2.14.1");
    expect(fact("Fixed in")).toBe("2.15.0");
    expect(within(facts).getByRole("link", { name: "example-org/payments-service" }).getAttribute("href")).toBe(
      "/security?repo=example-org%2Fpayments-service",
    );
    expect(fact("First seen")).toBe("6 d ago");

    const reports = within(region("Reported by")).getAllByRole("listitem").map((item) => item.textContent);
    expect(reports).toEqual(["OSVGHSA-jfh8-c2jp-5v3q (opens in a new tab) · 6 d ago", "GitHub alerts5 d ago"]);
    expect(region("History").textContent).toContain("Found by OSV and GitHub alerts.");
    expect(within(region("Read more")).getByRole("link", { name: /The advisory/ }).getAttribute("href")).toBe(
      "https://example.com/advisories/log4shell",
    );
  });

  it("never shows a line of a file with a secret in it: only where it is", async () => {
    openFinding(
      detail({
        ...SECRET,
        summary: "An AWS access key and its secret are written in a file in the repository.",
        why: null,
        vector: null,
        evidence: [
          {
            place: { path: "scripts/seed_data.py", line: 12, url: "https://example.com/backend/scripts/seed_data.py#L12" },
            note: "An AWS access key ID and its secret key, on lines 12 and 13.",
            lines: null,
          },
        ],
        fix: [{ text: "Make the key useless first: deactivate it, then delete it.", command: null }],
        reports: [{ source: GITLEAKS, ref: "aws-access-token", url: null, at: ago(2 * DAY) }],
      }),
    );
    expect(await screen.findByRole("heading", { level: 1, name: SECRET.title })).toBeTruthy();
    const evidence = screen.getByRole("region", { name: "Evidence" });
    expect(evidence.querySelector("pre")).toBeNull();
    expect(evidence.textContent).toContain("scripts/seed_data.py:12");
    expect(evidence.textContent).toContain("The secret's value is never kept or shown here: only where it is.");
    const facts = screen.getByRole("region", { name: "Details" });
    expect(within(facts).getByText("Known as").nextElementSibling?.textContent).toBe("aws-access-token");
    expect(within(facts).queryByText("Package")).toBeNull();
    expect(within(facts).queryByText("Known exploited")).toBeNull();
  });

  it("does not read an answer that carries a secret's lines at all", async () => {
    openFinding(
      detail({
        ...SECRET,
        evidence: [
          {
            place: { path: "scripts/seed_data.py", line: 12, url: "https://example.com/backend/scripts/seed_data.py#L12" },
            note: null,
            lines: [{ n: 12, text: "AWS_SECRET_ACCESS_KEY = 'made-up-not-a-key'", hit: true }],
          },
        ],
      }),
    );
    expect((await screen.findByRole("alert")).textContent).toContain("The finding could not be loaded.");
    expect(document.body.textContent).not.toContain("made-up-not-a-key");
  });

  it("makes a ticket with Create ticket, and shows it once it exists", async () => {
    const made = detail({
      state: "ticket",
      ticket: { key: "ENG-961", url: "https://example.com/linear/ENG-961", status: null },
      can: { ...NO_ACTIONS, accept: true, dismiss: true },
    });
    const calls = openFinding(detail(), {
      [`POST /api/security/findings/${LOG4J.id}/ticket`]: { status: 200, body: { finding: made, started: false, notStarted: null } },
    });
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    const stands = () => screen.getByRole("region", { name: "Where it stands" });
    expect(within(stands()).getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Create and start",
      "Create ticket",
      "Accept the risk",
      "Not a problem",
    ]);
    fireEvent.click(within(stands()).getByRole("button", { name: "Create ticket" }));
    expect((await screen.findByRole("status")).textContent).toContain(
      "ENG-961 is made. It is not started: Start sends it to Autopilot when you want it worked on.",
    );
    expect(sentBody(calls, "POST", `/api/security/findings/${LOG4J.id}/ticket`)).toEqual([{ start: false }]);
    // The ticket is linked; one that is not with Autopilot opens where it is kept.
    expect(within(stands()).getByRole("link", { name: /^ENG-961/ }).getAttribute("href")).toBe("https://example.com/linear/ENG-961");
    expect(stands().textContent).toContain("Not with Autopilot");
    expect(within(stands()).queryByRole("button", { name: "Create ticket" })).toBeNull();
    expect(within(stands()).getByRole("list", { name: "Where it stands: Ticket, step 2 of 4" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Watch live" })).toBeNull();
    // Start opens the Send sheet for the ticket, which asks before anything starts.
    expect(within(stands()).getByRole("link", { name: "Send ENG-961 to Autopilot" }).getAttribute("href")).toBe("/run/ENG-961?send=1");
    expect(within(stands()).getAllByRole("button").map((button) => button.textContent)).toEqual(["Accept the risk", "Not a problem"]);
  });

  it("leads to the run at once after Create and start, and waits for the run as every screen does", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const can = { ...NO_ACTIONS, accept: true, dismiss: true };
    const queued = detail({ state: "ticket", ticket: { key: "ENG-961", url: "https://example.com/linear/ENG-961", status: "queued" }, can });
    const working = detail({ ...queued, ticket: { ...queued.ticket!, status: "agent_working" } });
    const url = `/api/security/findings/${LOG4J.id}`;
    const ticket = { key: "ENG-961", title: LOG4J.title, url: "https://example.com/linear/ENG-961" };
    const run = {
      runId: "0123456789ab",
      kind: "run",
      ticketKey: "ENG-961",
      ticketTitle: LOG4J.title,
      ticketUrl: ticket.url,
      repo: "web",
      state: "running",
      phase: 1,
      doing: "",
      command: null,
      filesChanged: 0,
      startedAt: new Date(NOW).toISOString(),
      endedAt: null,
      pullUrl: null,
    };
    const calls = openFinding(detail(), {
      [`GET ${url}`]: [
        { status: 200, body: detail() },
        { status: 200, body: queued },
        { status: 200, body: working },
      ],
      [`POST ${url}/ticket`]: { status: 200, body: { finding: queued, started: true, notStarted: null } },
      "GET /api/tickets/ENG-961/runs": [
        { status: 200, body: { ticket, current: null, earlier: [], generatedAt: new Date(NOW).toISOString() } },
        { status: 200, body: { ticket, current: run, earlier: [], generatedAt: new Date(NOW).toISOString() } },
      ],
    });
    const looks = () => calls.filter((call) => call.method === "GET" && call.url === "/api/tickets/ENG-961/runs").length;
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Create and start" }));
    await settle();
    expect(sentBody(calls, "POST", `${url}/ticket`)).toEqual([{ start: true }]);
    expect(screen.getByRole("status").textContent).toContain("ENG-961 is made and sent to Autopilot, which starts on it.");
    // Sent: Watch live leads to the run page, which waits for the run too.
    expect(screen.getByRole("link", { name: "Watch live" }).getAttribute("href")).toBe(`/run/ENG-961?sent=${NOW}`);
    expect(screen.getByRole("link", { name: "ENG-961" }).getAttribute("href")).toBe("/features/ENG-961");
    expect(screen.queryByRole("link", { name: "Send ENG-961 to Autopilot" })).toBeNull();
    // The shared wait asks for the ticket's runs, not this page's own timer.
    expect(looks()).toBe(1);

    await act(async () => vi.advanceTimersByTime(WAIT_FIRST_MS[0]));
    await settle();
    await act(async () => vi.advanceTimersByTime(WAIT_SETTLE_MS));
    await settle();
    // The run shows: the wait is over, and the finding, read again, says Autopilot is at work.
    expect(looks()).toBe(2);
    expect(screen.getByRole("region", { name: "Where it stands" }).textContent).toContain("Autopilot is working on ENG-961.");
    expect(screen.queryByRole("link", { name: "Watch live" })).toBeNull();
  });

  it("says so when the ticket was made but could not be started, and when no ticket was made", async () => {
    const made = detail({
      state: "ticket",
      ticket: { key: "ENG-961", url: "https://example.com/linear/ENG-961", status: null },
      can: NO_ACTIONS,
    });
    const url = `/api/security/findings/${LOG4J.id}`;
    openFinding(detail(), {
      [`POST ${url}/ticket`]: { status: 200, body: { finding: made, started: false, notStarted: "Every agent slot is in use." } },
    });
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    fireEvent.click(screen.getByRole("button", { name: "Create and start" }));
    expect((await screen.findByRole("alert")).textContent).toContain("ENG-961 is made, but it was not started. Every agent slot is in use.");
    expect(screen.queryByRole("link", { name: "Watch live" })).toBeNull();
    cleanup();
    resetBrowser();

    vi.stubGlobal("scrollTo", vi.fn());
    openFinding(detail(), { [`POST ${url}/ticket`]: { status: 409, body: { error: SECURITY_SAID.hasTicket } } });
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    fireEvent.click(screen.getByRole("button", { name: "Create ticket" }));
    expect((await screen.findByRole("alert")).textContent).toContain("No ticket was made. It has a ticket already. Refresh to see it.");
  });

  it("accepts the risk until a day, with a reason, and takes it back with Reopen", async () => {
    const url = `/api/security/findings/${LOG4J.id}`;
    const accepted = detail({
      state: "accepted",
      acceptedUntil: "2026-04-15",
      decision: { until: "2026-04-15", reason: "The service is being retired in April.", by: "sample-approver", at: ago(0) },
      can: { ...NO_ACTIONS, reopen: true },
    });
    const calls = openFinding(detail(), {
      [`POST ${url}/state`]: [
        { status: 200, body: accepted },
        { status: 200, body: detail() },
      ],
    });
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    fireEvent.click(screen.getByRole("button", { name: "Accept the risk" }));
    // The day starts a quarter on, and may be any day up to a year from today.
    const until = screen.getByLabelText("Until") as HTMLInputElement;
    expect(until.value).toBe("2026-05-31");
    expect(until.min).toBe("2026-03-02");
    expect(until.max).toBe("2027-03-02");

    // A reason is asked for, and a day past the year is refused, before anything is sent.
    fireEvent.click(screen.getByRole("button", { name: "Accept the risk" }));
    expect(screen.getByRole("alert").textContent).toMatch(/^Say why the risk is accepted/);
    fireEvent.change(screen.getByLabelText("Why"), { target: { value: "The service is being retired in April." } });
    fireEvent.change(until, { target: { value: "2028-01-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Accept the risk" }));
    expect(screen.getByRole("alert").textContent).toBe("A risk can be accepted for 365 days at most.");
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);

    fireEvent.change(until, { target: { value: "2026-04-15" } });
    fireEvent.click(screen.getByRole("button", { name: "Accept the risk" }));
    expect((await screen.findByRole("status")).textContent).toContain("The risk is accepted until 15 Apr 2026.");
    expect(sentBody(calls, "POST", `${url}/state`)).toEqual([
      { state: "accepted", until: "2026-04-15", reason: "The service is being retired in April." },
    ]);
    const stands = () => screen.getByRole("region", { name: "Where it stands" });
    expect(stands().textContent).toContain("The risk is accepted until 15 Apr 2026, by sample-approver. The day after, it is new again.");
    expect(stands().textContent).toContain("The reason given: The service is being retired in April.");
    expect(within(stands()).getAllByRole("listitem")[0]?.textContent).toBe("Found · set aside");
    expect(within(stands()).getAllByRole("button").map((button) => button.textContent)).toEqual(["Reopen"]);

    fireEvent.click(screen.getByRole("button", { name: "Reopen" }));
    expect(await screen.findByText("It is new again.")).toBeTruthy();
    expect(sentBody(calls, "POST", `${url}/state`)[1]).toEqual({ state: "new" });
    expect(within(stands()).getByRole("button", { name: "Create and start" })).toBeTruthy();
  });

  it("marks a finding as not a problem with a reason, and keeps the form when the server refuses", async () => {
    const url = `/api/security/findings/${LOG4J.id}`;
    const dismissed = detail({
      state: "dismissed",
      decision: { until: null, reason: "The class is never loaded in this build.", by: "sample-approver", at: ago(0) },
      can: { ...NO_ACTIONS, reopen: true },
    });
    const calls = openFinding(detail(), {
      [`POST ${url}/state`]: [
        { status: 409, body: { error: SECURITY_SAID.busy } },
        { status: 200, body: dismissed },
      ],
    });
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    fireEvent.click(screen.getByRole("button", { name: "Not a problem" }));
    expect(screen.queryByLabelText("Until")).toBeNull();
    fireEvent.change(screen.getByLabelText("Why"), { target: { value: "The class is never loaded in this build." } });
    fireEvent.click(screen.getByRole("button", { name: "Mark as not a problem" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Not saved. Another change is being saved. Try again in a moment.");
    expect((screen.getByLabelText("Why") as HTMLTextAreaElement).value).toBe("The class is never loaded in this build.");

    fireEvent.click(screen.getByRole("button", { name: "Mark as not a problem" }));
    expect(await screen.findByText("Marked as not a problem.")).toBeTruthy();
    expect(sentBody(calls, "POST", `${url}/state`)[1]).toEqual({ state: "dismissed", reason: "The class is never loaded in this build." });
    expect(screen.getByRole("region", { name: "Where it stands" }).textContent).toContain("Marked as not a problem by sample-approver.");

    // Cancel closes the form and sends nothing.
    cleanup();
    resetBrowser();
    vi.stubGlobal("scrollTo", vi.fn());
    const again = openFinding();
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    fireEvent.click(screen.getByRole("button", { name: "Not a problem" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Why")).toBeNull();
    expect(again.filter((call) => call.method === "POST")).toHaveLength(0);
  });

  it("links the ticket and the pull request once they exist, through to fixed and verified", async () => {
    openFinding(
      detail({
        state: "fixing",
        ticket: { key: "ENG-951", url: "https://example.com/linear/ENG-951", status: "needs_you" },
        pull: { repo: "example-org/payments-service", number: 214, url: "https://example.com/payments-service/pull/214", state: "open" },
        can: { ...NO_ACTIONS, accept: true, dismiss: true },
      }),
    );
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    const stands = screen.getByRole("region", { name: "Where it stands" });
    expect(within(stands).getByRole("list", { name: "Where it stands: Pull request, step 3 of 4" })).toBeTruthy();
    expect(stands.textContent).toContain("payments-service #214 is open.");
    expect(within(stands).getByRole("link", { name: "ENG-951" }).getAttribute("href")).toBe("/features/ENG-951");
    expect(within(stands).getByRole("link", { name: /Open in Linear/ }).getAttribute("href")).toBe("https://example.com/linear/ENG-951");
    expect(within(stands).getByRole("link", { name: /payments-service #214/ }).getAttribute("href")).toBe(
      "https://example.com/payments-service/pull/214",
    );
    expect(within(stands).getAllByRole("button").map((button) => button.textContent)).toEqual(["Accept the risk", "Not a problem"]);
    cleanup();
    resetBrowser();

    vi.stubGlobal("scrollTo", vi.fn());
    openFinding(
      detail({
        state: "fixed",
        stateAt: ago(DAY),
        ticket: { key: "ENG-951", url: "https://example.com/linear/ENG-951", status: "merged" },
        pull: { repo: "example-org/payments-service", number: 214, url: "https://example.com/payments-service/pull/214", state: "merged" },
        can: NO_ACTIONS,
      }),
    );
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    const fixed = screen.getByRole("region", { name: "Where it stands" });
    expect(within(fixed).getByRole("list", { name: "Where it stands: Fixed and verified, step 4 of 4" })).toBeTruthy();
    expect(fixed.textContent).toContain("Fixed and verified: a scan on 1 Mar 2026 no longer saw it.");
    expect(within(fixed).queryAllByRole("button")).toHaveLength(0);
  });

  it("says a ticket sent to Autopilot is with it, or that its run stopped, and offers Start only for one that was only made", async () => {
    const ticket = { key: "ENG-953", url: "https://example.com/linear/ENG-953" };
    openFinding(detail({ state: "ticket", ticket: { ...ticket, status: null, sent: true }, can: NO_ACTIONS }));
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    let stands = screen.getByRole("region", { name: "Where it stands" });
    expect(stands.textContent).toContain("ENG-953 was sent to Autopilot.");
    expect(stands.textContent).toContain("Sent to Autopilot");
    expect(within(stands).queryByRole("link", { name: /^Send .* to Autopilot$/ })).toBeNull();
    cleanup();
    resetBrowser();

    openFinding(detail({ state: "ticket", ticket: { ...ticket, status: "blocked", sent: true }, can: NO_ACTIONS }));
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    stands = screen.getByRole("region", { name: "Where it stands" });
    expect(stands.textContent).toContain("Autopilot's run on ENG-953 stopped. The ticket's page says why.");
    cleanup();
    resetBrowser();

    openFinding(detail({ state: "ticket", ticket: { ...ticket, status: null, sent: false }, can: NO_ACTIONS }));
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    stands = screen.getByRole("region", { name: "Where it stands" });
    expect(stands.textContent).toContain("It is not with Autopilot");
    expect(within(stands).getByRole("link", { name: /^Send .* to Autopilot$/ })).toBeTruthy();
  });

  it("offers a new ticket for a finding its merged pull request left, and says so truthfully", async () => {
    openFinding(
      detail({
        state: "ticket",
        ticket: { key: "ENG-951", url: "https://example.com/linear/ENG-951", status: "done" },
        pull: { repo: "example-org/payments-service", number: 214, url: "https://example.com/payments-service/pull/214", state: "merged" },
        can: { ...NO_ACTIONS, ticket: true, start: true, accept: true, dismiss: true },
      }),
    );
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    const stands = screen.getByRole("region", { name: "Where it stands" });
    const steps = within(stands).getByRole("list", { name: "Where it stands: Ticket, step 2 of 4" });
    expect(within(steps).getAllByRole("listitem").map((step) => step.textContent)).toEqual([
      "Found",
      "Ticket · needs you",
      "Pull request",
      "Fixed and verified",
    ]);
    expect(stands.textContent).toContain(
      "Pull request payments-service #214 was merged, and the scan after it still saw this finding. Send it again and Autopilot makes a new ticket.",
    );
    expect(stands.textContent).not.toContain("closed as done");
    expect(within(stands).getAllByRole("button").map((button) => button.textContent)).toEqual([
      "Create and start",
      "Create ticket",
      "Accept the risk",
      "Not a problem",
    ]);
  });

  it("says why nothing can be done here, when the server says so", async () => {
    openFinding(detail({ can: { ...NO_ACTIONS, whyNot: "Linear is not connected, so no ticket can be made." } }));
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    const stands = screen.getByRole("region", { name: "Where it stands" });
    expect(within(stands).queryAllByRole("button")).toHaveLength(0);
    expect(stands.textContent).toContain("Linear is not connected, so no ticket can be made.");
  });

  it("says so when the finding is gone, when the server has no Security, and when the request fails", async () => {
    const url = `GET /api/security/findings/${LOG4J.id}`;
    openFinding(detail(), { [url]: { status: 404, body: { error: SECURITY_SAID.noFinding } } });
    expect(await screen.findByText("No such finding")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open Security" }).getAttribute("href")).toBe("/security");
    cleanup();
    resetBrowser();

    vi.stubGlobal("scrollTo", vi.fn());
    openFinding(detail(), { [url]: NOT_FOUND });
    expect(await screen.findByText("Security is not there yet")).toBeTruthy();
    cleanup();
    resetBrowser();

    vi.stubGlobal("scrollTo", vi.fn());
    openFinding(detail(), { [url]: { status: 500, body: { error: "the finding could not be read" } } });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The finding could not be loaded.");
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});

describe("Settings, Security", () => {
  it("shows when scans run, the ticket rule off, and each source on or off", async () => {
    openSettings();
    expect(await screen.findByRole("heading", { level: 2, name: "When scans run" })).toBeTruthy();
    expect((screen.getByRole("combobox", { name: "How often" }) as HTMLSelectElement).value).toBe("off");
    expect(screen.queryByRole("combobox", { name: "Hour, in UTC" })).toBeNull();
    expect((screen.getByRole("checkbox", { name: "Also scan each pull request Autopilot opens" }) as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText("None: every repository goes by the setting above.")).toBeTruthy();
    const rule = screen.getByRole("checkbox", { name: /Make a ticket for each new critical or high finding/ }) as HTMLInputElement;
    expect(rule.checked).toBe(false);
    const sources = ["OSV", "GitHub alerts", "EPSS"].map((name) => (screen.getByRole("checkbox", { name }) as HTMLInputElement).checked);
    expect(sources).toEqual([true, true, false]);
    expect(screen.getByText("Dependabot alerts are turned off in example-org/edge-gateway.")).toBeTruthy();
    // Nothing to save until something changes.
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/^Nobody has changed these yet\./)).toBeTruthy();
  });

  it("saves a schedule, a repository's own, the ticket rule and the sources in one request", async () => {
    const saved = settings({
      when: { schedule: { every: "week", hour: 9, weekday: 3 }, onPull: true },
      each: [{ repo: "example-org/docs-site", schedule: { every: "off", hour: 9, weekday: 3 }, onPull: false }],
      autoTicket: { on: true },
      sources: settings().sources.map((source) => ({ ...source, on: true })),
      changedBy: "sample-approver",
      changedAt: ago(0),
    });
    const calls = openSettings({ "PUT /api/security/settings": { status: 200, body: saved } });
    await screen.findByRole("heading", { level: 2, name: "When scans run" });
    pick("How often", "week");
    pick("Day of the week", "3");
    pick("Hour, in UTC", "9");
    expect(screen.getByText(/^09:00 UTC is .+ on .+, your time\.$/)).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Also scan each pull request Autopilot opens" }));

    // One repository differently: it starts from the setting for all, and is then its own.
    pick("Repository to set differently", "example-org/docs-site");
    fireEvent.click(screen.getByRole("button", { name: "Set it differently" }));
    const own = screen.getByRole("group", { name: "docs-site" });
    fireEvent.change(within(own).getByRole("combobox", { name: "How often" }), { target: { value: "off" } });
    fireEvent.click(within(own).getByRole("checkbox", { name: "Also scan each pull request Autopilot opens" }));
    // It is no longer offered for another setting of its own.
    const offered = within(screen.getByRole("combobox", { name: "Repository to set differently" })).getAllByRole("option");
    expect(offered.map((option) => option.textContent)).toEqual(["web", "backend"]);

    fireEvent.click(screen.getByRole("checkbox", { name: /Make a ticket for each new critical or high finding/ }));
    fireEvent.click(screen.getByRole("checkbox", { name: "EPSS" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("status")).textContent).toBe(
      "Saved. Repositories are scanned every Wednesday at 09:00 UTC, and on each pull request Autopilot opens. 1 repository has its own setting. New critical and high findings get a ticket by themselves.",
    );
    expect(sentBody(calls, "PUT", "/api/security/settings")).toEqual([
      {
        when: { schedule: { every: "week", hour: 9, weekday: 3 }, onPull: true },
        each: [{ repo: "example-org/docs-site", schedule: { every: "off", hour: 9, weekday: 3 }, onPull: false }],
        autoTicket: { on: true },
        sources: [
          { key: "osv", on: true },
          { key: "github-alerts", on: true },
          { key: "epss", on: true },
        ],
      },
    ]);
    // The form starts again from what is kept now.
    expect(screen.getByRole("group", { name: "docs-site" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/^Last changed by sample-approver just now\./)).toBeTruthy();
  });

  it("takes a repository's own setting away again", async () => {
    openSettings({
      "GET /api/security/settings": {
        status: 200,
        body: settings({ each: [{ repo: "example-org/docs-site", schedule: { every: "week", hour: 6, weekday: 1 }, onPull: false }] }),
      },
    });
    await screen.findByRole("group", { name: "docs-site" });
    fireEvent.click(screen.getByRole("button", { name: "Remove docs-site's own setting" }));
    expect(screen.queryByRole("group", { name: "docs-site" })).toBeNull();
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("says why a save was refused, and keeps what was chosen", async () => {
    openSettings({ "PUT /api/security/settings": { status: 409, body: { error: SECURITY_SAID.busy } } });
    await screen.findByRole("heading", { level: 2, name: "When scans run" });
    pick("How often", "day");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Another change is being saved. Try again in a moment.");
    expect((screen.getByRole("combobox", { name: "How often" }) as HTMLSelectElement).value).toBe("day");
  });

  it("takes no change where nothing can be saved, and says why", async () => {
    openSettings({
      "GET /api/security/settings": {
        status: 200,
        body: settings({ canSave: false, whyNot: "Autopilot has no bucket to keep security findings in yet." }),
      },
    });
    expect((await screen.findByRole("alert")).textContent).toBe(
      "These cannot be saved yet. Autopilot has no bucket to keep security findings in yet.",
    );
    // The whole form is switched off, not field by field.
    expect((screen.getByRole("group", { name: "Security settings" }) as HTMLFieldSetElement).disabled).toBe(true);
    expect(screen.getByRole("combobox", { name: "How often" }).closest("fieldset[disabled]")).not.toBeNull();
    expect((screen.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says Security is not there yet on a server without it", async () => {
    openSettings({ "GET /api/security/settings": NOT_FOUND });
    expect(await screen.findByText("Security is not there yet")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("is a tab of Settings, opened by its address", async () => {
    signedIn();
    window.history.replaceState(null, "", "/settings?tab=security");
    serve({
      "GET /api/session": { status: 200, body: SESSION },
      "GET /api/home": { status: 200, body: homeData() },
      "GET /api/shell": { status: 200, body: shellData() },
      "GET /api/security/settings": { status: 200, body: settings() },
    });
    // Four tabs do not fit a phone's width: the chosen one is brought into view. jsdom has no such method.
    const shown: string[] = [];
    const proto = Element.prototype as { scrollIntoView?: () => void };
    const before = proto.scrollIntoView;
    proto.scrollIntoView = function (this: Element) {
      shown.push(this.textContent ?? "");
    };
    try {
      render(<App arrival={arrive()} />);
      expect(await screen.findByRole("heading", { level: 2, name: "When scans run" })).toBeTruthy();
      expect(screen.getByRole("tab", { name: "Security" }).getAttribute("aria-selected")).toBe("true");
      expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Connectors", "Repositories", "Agent tools", "Skills", "Models", "Runs", "Security", "Team", "Your account"]);
      expect(shown).toEqual(["Security"]);
      fireEvent.click(screen.getByRole("tab", { name: "Runs" }));
      expect(shown).toEqual(["Security", "Runs"]);
    } finally {
      if (before === undefined) delete proto.scrollIntoView;
      else proto.scrollIntoView = before;
    }
  });
});

describe("Security's words", () => {
  it("names repositories by name alone while one owner has them all, and in full otherwise", () => {
    expect(repoNamer(["example-org/web", "example-org/backend"])("example-org/web")).toBe("web");
    expect(repoNamer(["example-org/web", "another-org/web"])("example-org/web")).toBe("example-org/web");
    expect(repoNamer([])("example-org/web")).toBe("web");
  });

  it("says versions, counts and what a state adds, in words", () => {
    expect(versionsText("2.14.1", "2.15.0")).toBe("2.14.1 → 2.15.0");
    expect(versionsText("1.2.5", null)).toBe("1.2.5, no fix yet");
    expect(versionsText(null, "4.17.19")).toBe("fixed in 4.17.19");
    expect(versionsText(null, null)).toBeNull();
    expect([kindCount("dependency", 1), kindCount("dependency", 2), kindCount("code", 1), kindCount("workflow", 3)]).toEqual([
      "1 dependency",
      "2 dependencies",
      "1 in code",
      "3 workflows",
    ]);
    expect(stateDetail(SQL)).toBe("ENG-949 · #88");
    expect(stateDetail(MINIMIST)).toBe("until 1 May 2026");
    expect(stateDetail(LOG4J)).toBeNull();
  });

  it("says how far a sent finding's ticket is, from what the list has, and its state when nothing more is known", () => {
    const ticket = (status: Status | null, sent?: boolean) => ({ key: "ENG-1", url: "https://example.com/linear/ENG-1", status, ...(sent === undefined ? {} : { sent }) });
    const pull = (state: "open" | "merged" | "closed") => ({ repo: "example-org/web", number: 7, url: "https://example.com/web/pull/7", state });
    const words = (over: Partial<FindingRow>) => {
      const progress = ticketProgress(finding({ state: "ticket", ...over }));
      return progress === null ? null : [progress.label, progress.next, progress.working];
    };
    expect(words({ ticket: ticket("queued") })).toEqual(["Waiting to start", null, false]);
    expect(words({ ticket: ticket("agent_working") })).toEqual(["In progress", null, true]);
    expect(words({ state: "fixing", ticket: ticket("needs_you"), pull: pull("open") })).toEqual(["Pull request open", null, false]);
    // Autopilot's own word on a pull request the fix loop has not seen yet.
    expect(words({ ticket: ticket("needs_you") })).toEqual(["Pull request open", null, false]);
    expect(words({ state: "fixing", ticket: ticket("merged"), pull: pull("merged") })).toEqual(["Fix merged", NEXT_SCAN_CONFIRMS, false]);
    expect(words({ ticket: ticket("merged") })).toEqual(["Fix merged", NEXT_SCAN_CONFIRMS, false]);
    expect(words({ ticket: ticket("blocked") })).toEqual(["Stopped", null, false]);
    expect(words({ ticket: ticket("failed") })).toEqual(["Stopped", null, false]);
    expect(words({ ticket: ticket("cancelled"), pull: pull("closed") })).toEqual(["Pull request closed", null, false]);
    expect(words({ ticket: ticket("done") })).toEqual(["Ticket closed", null, false]);
    // Only made in Linear: nothing starts on it until a person does.
    expect(words({ ticket: ticket(null, false) })).toEqual(["Not started", null, false]);
    // Its fix was merged and the scan after still saw it: it waits on a person again.
    expect(words({ ticket: ticket("merged"), pull: pull("merged") })).toEqual(["Fix fell short", null, false]);
    // Nothing more is known (sent, or a server from before it says nothing): its state says it, as before.
    expect(words({ ticket: ticket(null, true) })).toBeNull();
    expect(words({ ticket: ticket(null) })).toBeNull();
    // Only a finding with a ticket at work has a ticket's progress.
    for (const state of ["new", "fixed", "accepted", "dismissed"] as const) expect(words({ state, ticket: ticket("merged") }), state).toBeNull();
  });
});

describe("Back from a finding's page", () => {
  it("goes back to the list it was opened from, cut as Home's card cut it, and to Security when opened from none", async () => {
    signedIn();
    window.history.replaceState(null, "", "/security?need=decision");
    window.history.pushState({ from: "/security?need=decision" }, "", `/security/findings/${LOG4J.id}`);
    serve({ [`GET /api/security/findings/${LOG4J.id}`]: { status: 200, body: detail() } });
    render(
      <ResourceProvider>
        <FindingPage params={{ id: LOG4J.id }} />
      </ResourceProvider>,
    );
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    const back = screen.getAllByRole("link", { name: /Security$/ })[0]!;
    expect(back.getAttribute("href")).toBe("/security?need=decision");
    expect(back.textContent).toBe("← Back to Security");
    cleanup();
    resetBrowser();

    openFinding();
    await screen.findByRole("heading", { level: 1, name: LOG4J.title });
    expect(screen.getAllByRole("link", { name: /Security$/ })[0]!.getAttribute("href")).toBe("/security");
  });
});

describe("Send to Autopilot from the list", () => {
  // Rows that can be sent: two CVEs of one upgrade in backend, another fix there, and one in web.
  const PYYAML = finding({
    id: "d48a02b6e913",
    severity: "critical",
    exploited: false,
    score: 9.8,
    title: "Code can be run by loading a YAML file with PyYAML",
    cve: "CVE-2020-14343",
    names: [],
    package: { ecosystem: "PyPI", name: "pyyaml", found: "5.3.1", fixed: "5.4" },
    repo: "example-org/backend",
    place: { path: "requirements.txt", line: 14, url: "https://example.com/backend/requirements.txt#L14" },
    send: { fix: "backend-pyyaml" },
  });
  const PYYAML_2 = finding({
    ...PYYAML,
    id: "d48a02b6e914",
    severity: "high",
    score: 7.5,
    cve: "CVE-2020-1747",
    title: "Code can be run through PyYAML's full loader",
  });
  const SECRET_SENDABLE = { ...SECRET, send: { fix: "a90f4be7d215" } };
  const NEXT_SENDABLE = { ...NEXT, state: "new" as const, ticket: null, send: { fix: "web-next" } };
  const SEND_ROWS = [PYYAML, PYYAML_2, SECRET_SENDABLE, NEXT_SENDABLE, SQL, LOG4J];
  const sendFindings = () => findings({ findings: SEND_ROWS, totals: totalsOf(SEND_ROWS) });
  const box = (name: string) => screen.getByRole("checkbox", { name: `Tick ${name}` }) as HTMLInputElement;
  const all = () => screen.getByRole("checkbox", { name: "Tick every finding shown that can be sent" }) as HTMLInputElement;
  const bar = () => screen.getByRole("group", { name: "Ticked findings" });

  it("puts a tick box on each row that can be sent, and a bar with the count once one is ticked", async () => {
    openSecurity({ "GET /api/security/findings": { status: 200, body: sendFindings() } });
    await cells(FINDINGS);
    // A finding with a ticket at work, or one Autopilot does not work on, has no box.
    expect(screen.getAllByRole("checkbox").map((one) => one.getAttribute("aria-label"))).toEqual([
      "Tick every finding shown that can be sent",
      "Tick CVE-2020-14343",
      "Tick CVE-2025-29927",
      "Tick aws-access-token",
      "Tick CVE-2020-1747",
    ]);
    expect(screen.queryByRole("group", { name: "Ticked findings" })).toBeNull();

    fireEvent.click(box("CVE-2020-14343"));
    expect(within(bar()).getByText("1 finding ticked")).toBeTruthy();
    expect(within(bar()).getAllByRole("button").map((one) => one.textContent)).toEqual(["Send to Autopilot", "Clear"]);
    // Ticking a box does not open the finding.
    expect(window.location.pathname).toBe("/security");

    // The header's box ticks every row shown that can be sent, and unticks them.
    fireEvent.click(all());
    expect(within(bar()).getByText("4 findings ticked")).toBeTruthy();
    expect(all().checked).toBe(true);
    fireEvent.click(box("CVE-2020-1747"));
    expect(all().indeterminate).toBe(true);
    fireEvent.click(all());
    expect(within(bar()).getByText("4 findings ticked")).toBeTruthy();
    fireEvent.click(all());
    expect(screen.queryByRole("group", { name: "Ticked findings" })).toBeNull();

    fireEvent.click(box("CVE-2025-29927"));
    fireEvent.click(within(bar()).getByRole("button", { name: "Clear" }));
    expect(box("CVE-2025-29927").checked).toBe(false);
    expect(screen.queryByRole("group", { name: "Ticked findings" })).toBeNull();
    // The selection is not kept in the address.
    expect(window.location.search).toBe("");
  });

  it("unticks a finding a filter or the search hides, so none is sent unseen", async () => {
    openSecurity({ "GET /api/security/findings": { status: 200, body: sendFindings() } });
    await cells(FINDINGS);
    fireEvent.click(all());
    expect(within(bar()).getByText("4 findings ticked")).toBeTruthy();
    pick("Repository", "example-org/backend");
    await cells(FINDINGS);
    expect(within(bar()).getByText("3 findings ticked")).toBeTruthy();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "pyyaml" } });
    await cells(FINDINGS);
    expect(within(bar()).getByText("2 findings ticked")).toBeTruthy();
    // Shown again, it stays unticked.
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await cells(FINDINGS);
    expect(box("aws-access-token").checked).toBe(false);
    expect(box("CVE-2025-29927").checked).toBe(false);
    expect(within(bar()).getByText("2 findings ticked")).toBeTruthy();
  });

  it("asks once, in the bar, with what each repository's ticket will carry, and Cancel goes back", async () => {
    const calls = openSecurity({ "GET /api/security/findings": { status: 200, body: sendFindings() } });
    await cells(FINDINGS);
    fireEvent.click(box("CVE-2020-14343"));
    fireEvent.click(box("aws-access-token"));
    fireEvent.click(box("CVE-2025-29927"));
    fireEvent.click(within(bar()).getByRole("button", { name: "Send to Autopilot" }));
    const ask = screen.getByRole("group", { name: "Send to Autopilot" });
    expect(ask.textContent).toContain("Send 3 findings to Autopilot? Autopilot makes one ticket for each repository and starts on each.");
    // What each ticket carries is the server's to say: the ask promises no count beyond what was ticked.
    expect(within(ask).getAllByRole("listitem").map((one) => one.textContent)).toEqual([
      "example-org/backend: 2 findings ticked",
      "example-org/web: 1 finding ticked",
    ]);
    expect(ask.textContent).toContain(SEND_ASK_NOTE);
    expect(ask.textContent).not.toMatch(/one ticket for \d/);
    expect(within(ask).getAllByRole("button").map((one) => one.textContent)).toEqual(["Send", "Cancel"]);
    expect(document.activeElement?.textContent).toBe("Send");
    fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    expect(within(bar()).getByText("3 findings ticked")).toBeTruthy();
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
  });

  it("sends them, says so while it goes, then says what came of each repository and shows each row's ticket", async () => {
    const sending = held();
    const result = {
      repos: [
        { repo: "example-org/backend", outcome: "sent", ticket: { key: "ENG-712", url: "https://example.com/linear/ENG-712" }, findings: 3, fellows: 1, why: null, hasTicket: 0, notOpen: 0, notFit: 0 },
        {
          repo: "example-org/mobile",
          outcome: "notStarted",
          ticket: { key: "ENG-713", url: "https://example.com/linear/ENG-713" },
          findings: 1,
          fellows: 0,
          why: "Every agent slot is in use (3 of 3). Send it once one is free.",
          hasTicket: 0,
          notOpen: 0,
          notFit: 0,
        },
        { repo: "example-org/web", outcome: "notMade", ticket: null, findings: 0, fellows: 0, why: null, hasTicket: 2, notOpen: 0, notFit: 0 },
      ],
    };
    const after = SEND_ROWS.map((row) => (row.send ? { ...row, send: undefined, state: "ticket" as const, ticket: { key: "ENG-712", url: "https://example.com/linear/ENG-712", status: "queued" as const } } : row));
    const calls = openSecurity({
      "GET /api/security/findings": [
        { status: 200, body: sendFindings() },
        { status: 200, body: findings({ findings: after, totals: totalsOf(after) }) },
      ],
      "POST /api/security/send": sending.reply,
    });
    await cells(FINDINGS);
    fireEvent.click(all());
    fireEvent.click(within(bar()).getByRole("button", { name: "Send to Autopilot" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    // While it goes, the bar says so and no box moves.
    expect(screen.getByRole("group", { name: "Send to Autopilot" }).textContent).toContain("Sending 4 findings to Autopilot");
    expect(screen.getByRole("button", { name: "Sending" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getAllByRole("checkbox").every((one) => (one as HTMLInputElement).disabled)).toBe(true);
    expect(sentBody(calls, "POST", "/api/security/send")).toEqual([{ ids: ["d48a02b6e913", "c3d91f7e0a26", "a90f4be7d215", "d48a02b6e914"] }]);

    await act(async () => sending.give({ status: 200, body: result }));
    await settle();
    const told = screen.getByRole("alert");
    const lines = [...told.querySelectorAll(".sec-send__result")].map((one) => one.textContent);
    expect(lines).toEqual([
      "ENG-712 was made for 3 findings in example-org/backend and sent to Autopilot.",
      "ENG-713 was made for 1 finding in example-org/mobile, but it was not started. Every agent slot is in use (3 of 3). Send it once one is free.Send to Autopilot",
      "No ticket was made for example-org/web. Linear could not make it. Send again in a moment.",
      "2 were left out: they already have a ticket.",
    ]);
    // Each ticket leads to its page in Autopilot, never to Linear; one not started can be started from here.
    expect(within(told).getByRole("link", { name: "ENG-712" }).getAttribute("href")).toBe("/features/ENG-712");
    expect(within(told).getByRole("link", { name: "ENG-713" }).getAttribute("href")).toBe("/features/ENG-713");
    expect(within(told).getByRole("link", { name: "Send ENG-713 to Autopilot" }).getAttribute("href")).toBe("/run/ENG-713?send=1");
    // The selection is cleared, and the list, read again by itself, shows each row's ticket.
    expect(screen.queryByRole("group", { name: "Ticked findings" })).toBeNull();
    expect(calls.filter((call) => call.method === "GET" && call.url === "/api/security/findings").length).toBeGreaterThanOrEqual(2);
    expect(screen.queryAllByRole("checkbox")).toEqual([]);
  });

  it("says it worked when every ticket was sent, and counts what was no longer open", async () => {
    const result = {
      repos: [{ repo: "example-org/web", outcome: "sent", ticket: { key: "ENG-720", url: "https://example.com/linear/ENG-720" }, findings: 1, fellows: 0, why: null, hasTicket: 1, notOpen: 1, notFit: 0 }],
    };
    openSecurity({
      "GET /api/security/findings": { status: 200, body: sendFindings() },
      "POST /api/security/send": { status: 200, body: result },
    });
    await cells(FINDINGS);
    fireEvent.click(box("CVE-2025-29927"));
    fireEvent.click(within(bar()).getByRole("button", { name: "Send to Autopilot" }));
    expect(screen.getByRole("group", { name: "Send to Autopilot" }).textContent).toContain("Send 1 finding to Autopilot? Autopilot makes one ticket and starts on it.");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await settle();
    const told = screen.getByRole("status");
    expect([...told.querySelectorAll(".sec-send__result")].map((one) => one.textContent)).toEqual([
      "ENG-720 was made for 1 finding in example-org/web and sent to Autopilot.",
      "2 were left out: 1 already has a ticket and 1 is no longer open.",
    ]);
    fireEvent.click(within(told).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says, for each repository, how many did not fit in its ticket and are still in the list", async () => {
    const result = {
      repos: [
        { repo: "example-org/backend", outcome: "sent", ticket: { key: "ENG-730", url: "https://example.com/linear/ENG-730" }, findings: 17, fellows: 0, why: null, hasTicket: 0, notOpen: 0, notFit: 12 },
        { repo: "example-org/web", outcome: "sent", ticket: { key: "ENG-731", url: "https://example.com/linear/ENG-731" }, findings: 3, fellows: 0, why: null, hasTicket: 0, notOpen: 0, notFit: 1 },
      ],
    };
    openSecurity({
      "GET /api/security/findings": { status: 200, body: sendFindings() },
      "POST /api/security/send": { status: 200, body: result },
    });
    await cells(FINDINGS);
    fireEvent.click(all());
    fireEvent.click(within(bar()).getByRole("button", { name: "Send to Autopilot" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await settle();
    // Nothing went wrong: what did not fit waits in the list, said in the calm line, not as an alert.
    expect(screen.queryByRole("alert")).toBeNull();
    const told = screen.getByRole("status");
    expect([...told.querySelectorAll(".sec-send__result")].map((one) => one.textContent)).toEqual([
      "ENG-730 was made for 17 findings in example-org/backend and sent to Autopilot.",
      "12 findings in example-org/backend did not fit in ENG-730 and are still in the list. Send them next.",
      "ENG-731 was made for 3 findings in example-org/web and sent to Autopilot.",
      "1 finding in example-org/web did not fit in ENG-731 and is still in the list. Send it next.",
    ]);
  });

  it("keeps what was ticked, and says so, when nothing could be sent", async () => {
    openSecurity({
      "GET /api/security/findings": { status: 200, body: sendFindings() },
      "POST /api/security/send": { status: 409, body: { error: SECURITY_SAID.busy } },
    });
    await cells(FINDINGS);
    fireEvent.click(box("CVE-2025-29927"));
    fireEvent.click(within(bar()).getByRole("button", { name: "Send to Autopilot" }));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("Nothing was sent. Another change is being saved. Try again in a moment.");
    expect(screen.getByRole("group", { name: "Send to Autopilot" })).toBeTruthy();
    expect(box("CVE-2025-29927").checked).toBe(true);
  });

  // The answer did not arrive, or the server failed part way: some tickets may have been made.
  for (const [how, reply] of [
    ["the answer never arrives", "unreachable"],
    ["the server fails part way", { status: 500, body: { error: "internal" } }],
  ] as const) {
    it(`says some may have been sent, and reads the list again, when ${how}`, async () => {
      // Read again, the list shows the ticket the server made for next before it failed.
      const after = SEND_ROWS.map((row) =>
        row.id === NEXT_SENDABLE.id
          ? { ...row, send: undefined, state: "ticket" as const, ticket: { key: "ENG-740", url: "https://example.com/linear/ENG-740", status: "queued" as const } }
          : row,
      );
      const calls = openSecurity({
        "GET /api/security/findings": [
          { status: 200, body: sendFindings() },
          { status: 200, body: findings({ findings: after, totals: totalsOf(after) }) },
        ],
        "POST /api/security/send": reply,
      });
      await cells(FINDINGS);
      fireEvent.click(box("CVE-2025-29927"));
      fireEvent.click(box("CVE-2020-14343"));
      fireEvent.click(within(bar()).getByRole("button", { name: "Send to Autopilot" }));
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
      await settle();
      await settle();
      expect(screen.getByRole("alert").textContent).toContain(SOME_MAY_BE_SENT);
      expect(screen.getByRole("alert").textContent).not.toContain("Nothing was sent");
      expect(calls.filter((call) => call.method === "GET" && call.url === "/api/security/findings").length).toBeGreaterThanOrEqual(2);
      // The one that has a ticket now is no longer ticked, nor tickable; the other waits to be sent again.
      expect(screen.queryByRole("checkbox", { name: "Tick CVE-2025-29927" })).toBeNull();
      expect(box("CVE-2020-14343").checked).toBe(true);
    });
  }

  it("keeps the bar at the bottom of the screen, under the list", async () => {
    openSecurity({ "GET /api/security/findings": { status: 200, body: sendFindings() } });
    await cells(FINDINGS);
    fireEvent.click(box("CVE-2025-29927"));
    expect(bar().parentElement?.className).toBe("sec-send-dock");
    // The box fills a cell a thumb can hit.
    expect(box("CVE-2025-29927").parentElement?.className).toBe("sec-tick");
  });

  it("says what is ticked in each repository, never a count the answer may not keep, and when more are ticked than one send takes", () => {
    const parts = sendPlan(SEND_ROWS, new Set([PYYAML.id, NEXT_SENDABLE.id]));
    expect(parts).toEqual([
      { repo: "example-org/backend", ticked: 1 },
      { repo: "example-org/web", ticked: 1 },
    ]);
    expect(planLine(parts[0]!)).toBe("example-org/backend: 1 finding ticked");
    expect(planLine({ repo: "example-org/web", ticked: 3 })).toBe("example-org/web: 3 findings ticked");
    expect(overLimit(2, parts)).toBeNull();
    expect(overLimit(101, parts)).toBe("Tick at most 100 findings at a time.");
    const six = Array.from({ length: 6 }, (_, at) => ({ repo: `example-org/repo-${at}`, ticked: 1 }));
    expect(overLimit(6, six)).toBe("Send the findings of at most 5 repositories at a time.");
  });
});
