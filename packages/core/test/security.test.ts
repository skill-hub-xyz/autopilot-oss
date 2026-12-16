import { describe, expect, it } from "vitest";
import {
  FINDING_KINDS,
  FINDING_STATES,
  SECURITY_LIMITS,
  SEVERITIES,
  checkFindingState,
  checkFindingTicket,
  checkScan,
  checkSecuritySettings,
  compareFindings,
  isDay,
  isFindingDetail,
  isFindingRow,
  isFindingTicketResult,
  isFindingsData,
  isOpenState,
  isScanStarted,
  isSecurityRepo,
  isSecurityReposData,
  isSecuritySettingsData,
  isUrgent,
  isWithAutopilot,
  needAndSent,
  needsYou,
  STATE_CHOICES,
  lastAcceptDay,
  totalsOf,
  urgentCount,
  type FindingDetail,
  type FindingRow,
  type FindingsData,
  type SaveSecuritySettingsRequest,
  type SecurityRepo,
  type SecuritySettingsData,
} from "../src/screens";

const AT = "2026-03-02T12:00:00.000Z";
const TODAY = "2026-03-02";

/** A finding as the list shows it: a vulnerable package, new. Nothing in it is a real repository. */
function row(over: Partial<FindingRow> = {}): FindingRow {
  return {
    id: "a1b2c3d4e5f6",
    kind: "dependency",
    severity: "high",
    state: "new",
    title: "A made-up problem in a made-up package",
    cve: "CVE-2099-10001",
    names: ["GHSA-aaaa-bbbb-cccc"],
    score: 7.5,
    exploited: false,
    package: { ecosystem: "npm", name: "made-up", found: "1.0.0", fixed: "1.0.1" },
    repo: "example-org/web",
    place: { path: "package-lock.json", line: 12, url: "https://example.com/github/web/blob/abc1234/package-lock.json#L12" },
    sources: [{ key: "osv", name: "OSV" }],
    firstSeenAt: AT,
    lastSeenAt: AT,
    stateAt: AT,
    ticket: null,
    pull: null,
    acceptedUntil: null,
    ...over,
  };
}

function detail(over: Partial<FindingDetail> = {}): FindingDetail {
  return {
    ...row(),
    generatedAt: AT,
    summary: "What it is.",
    why: "Why it matters here.",
    vector: "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H",
    commit: "abc1234",
    evidence: [
      {
        place: { path: "package-lock.json", line: 12, url: null },
        note: "made-up 1.0.0",
        lines: [{ n: 12, text: '"version": "1.0.0"', hit: true }],
      },
    ],
    fix: [{ text: "Raise made-up to 1.0.1.", command: "npm install made-up@1.0.1" }],
    reports: [{ source: { key: "osv", name: "OSV" }, ref: "GHSA-aaaa-bbbb-cccc", url: "https://example.com/osv", at: AT }],
    history: [{ at: AT, kind: "found", text: "Found by OSV.", by: null, url: null }],
    decision: null,
    links: [{ label: "Advisory", url: "https://example.com/advisory" }],
    can: { ticket: true, start: true, accept: true, dismiss: true, reopen: false, whyNot: null },
    ...over,
  };
}

const zero = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };

function list(over: Partial<FindingsData> = {}): FindingsData {
  return {
    generatedAt: AT,
    findings: [row()],
    more: false,
    totals: { open: { ...zero, high: 1 }, exploited: 0 },
    lastScanAt: AT,
    trend: [{ day: TODAY, open: { ...zero, high: 1 }, found: 1, fixed: 0 }],
    ...over,
  };
}

function repo(over: Partial<SecurityRepo> = {}): SecurityRepo {
  return {
    fullName: "example-org/web",
    url: "https://example.com/github/web",
    language: "TypeScript",
    branch: "main",
    lastScan: { at: AT, commit: "abc1234", ok: true, detail: null, looked: ["dependency", "code"], trigger: "schedule", by: null },
    scanning: null,
    nextScanAt: AT,
    open: { kinds: { dependency: 1, code: 0, secret: 0, image: 0, workflow: 0 }, severities: { ...zero, high: 1 } },
    ...over,
  };
}

function settings(over: Partial<SecuritySettingsData> = {}): SecuritySettingsData {
  return {
    generatedAt: AT,
    when: { schedule: { every: "day", hour: 6, weekday: 1 }, onPull: true },
    each: [{ repo: "example-org/docs", schedule: { every: "week", hour: 6, weekday: 1 }, onPull: false }],
    autoTicket: { on: false },
    sources: [{ key: "osv", name: "OSV", what: "Looks packages up.", kinds: ["dependency"], on: true, note: null }],
    repos: ["example-org/web", "example-org/docs"],
    changedBy: null,
    changedAt: null,
    canSave: true,
    whyNot: null,
    ...over,
  };
}

describe("security: the contract's words", () => {
  it("names the severities, kinds and states the two sides agreed on, in order", () => {
    expect(SEVERITIES).toEqual(["critical", "high", "medium", "low", "info"]);
    expect(FINDING_KINDS).toEqual(["dependency", "code", "secret", "image", "workflow"]);
    expect(FINDING_STATES).toEqual(["new", "ticket", "fixing", "fixed", "accepted", "dismissed"]);
  });

  it("counts as open what is still there to deal with", () => {
    expect(FINDING_STATES.filter(isOpenState)).toEqual(["new", "ticket", "fixing"]);
  });

  it("counts for the sidebar only the critical and high findings that wait on a person", () => {
    const merged = { state: "merged" as const };
    expect(isUrgent({ state: "new", severity: "critical", pull: null })).toBe(true);
    // Handed to Autopilot: in hand, not counted.
    expect(isUrgent({ state: "fixing", severity: "high", pull: { state: "open" } })).toBe(false);
    expect(isUrgent({ state: "ticket", severity: "critical", pull: null })).toBe(false);
    // Its ticket is done with it (merged, and the scan after still saw it): back with a person.
    expect(isUrgent({ state: "ticket", severity: "critical", pull: merged })).toBe(true);
    expect(isUrgent({ state: "new", severity: "medium", pull: null })).toBe(false);
    expect(isUrgent({ state: "accepted", severity: "critical", pull: null })).toBe(false);
    expect(isUrgent({ state: "fixed", severity: "high", pull: merged })).toBe(false);
    const totals = totalsOf([
      row({ severity: "critical", exploited: true }),
      row({ severity: "high", state: "ticket" }),
      row({ severity: "high", state: "dismissed", exploited: true }),
      row({ severity: "low" }),
    ]);
    expect(totals).toEqual({ open: { ...zero, critical: 1, high: 1, low: 1 }, exploited: 1, sent: { ...zero, high: 1 } });
    expect(urgentCount(totals)).toBe(1);
    expect(needAndSent(totals)).toEqual({ needYou: 2, sent: 1 });
    // Totals from a server before it say nothing of what is sent: every open one counts.
    expect(urgentCount({ open: totals.open, exploited: 1 })).toBe(2);
    expect(needAndSent({ open: totals.open, exploited: 1 })).toBeNull();
  });

  it("splits what is open into what waits on a person and what is with Autopilot", () => {
    const merged = { state: "merged" as const };
    const open = { state: "open" as const };
    expect(needsYou({ state: "new", pull: null })).toBe(true);
    expect(needsYou({ state: "ticket", pull: merged })).toBe(true);
    expect(needsYou({ state: "ticket", pull: null })).toBe(false);
    expect(needsYou({ state: "ticket", pull: { state: "closed" } })).toBe(false);
    expect(needsYou({ state: "fixing", pull: merged })).toBe(false);
    expect(isWithAutopilot({ state: "ticket", pull: null })).toBe(true);
    expect(isWithAutopilot({ state: "fixing", pull: open })).toBe(true);
    // A merged fix waits for the next scan to confirm it: still with Autopilot.
    expect(isWithAutopilot({ state: "fixing", pull: merged })).toBe(true);
    expect(isWithAutopilot({ state: "new", pull: null })).toBe(false);
    expect(isWithAutopilot({ state: "ticket", pull: merged })).toBe(false);
    for (const state of ["fixed", "accepted", "dismissed"] as const) {
      expect(needsYou({ state, pull: null })).toBe(false);
      expect(isWithAutopilot({ state, pull: null })).toBe(false);
    }
    expect(STATE_CHOICES).toEqual(["need", "sent", "fixed", "accepted", "dismissed", "all"]);
  });
});

describe("security: the list's order", () => {
  const ordered = (rows: FindingRow[]) => [...rows].sort(compareFindings).map((one) => one.id);

  it("puts what is open before what is settled, whatever its severity", () => {
    expect(ordered([row({ id: "fixed", severity: "critical", state: "fixed" }), row({ id: "open", severity: "low" })])).toEqual([
      "open",
      "fixed",
    ]);
  });

  it("puts what is known to be exploited before what is worse on paper", () => {
    expect(
      ordered([row({ id: "critical", severity: "critical", score: 9.8 }), row({ id: "exploited", severity: "high", exploited: true })]),
    ).toEqual(["exploited", "critical"]);
  });

  it("then goes by severity, by score, and by the one seen first", () => {
    expect(
      ordered([
        row({ id: "medium", severity: "medium" }),
        row({ id: "high-7", severity: "high", score: 7.2 }),
        row({ id: "high-none", severity: "high", score: null }),
        row({ id: "high-8-newer", severity: "high", score: 8.1, firstSeenAt: "2026-03-01T00:00:00Z" }),
        row({ id: "high-8-older", severity: "high", score: 8.1, firstSeenAt: "2026-01-01T00:00:00Z" }),
      ]),
    ).toEqual(["high-8-older", "high-8-newer", "high-7", "high-none", "medium"]);
  });
});

describe("security: what an answer must be", () => {
  it("reads a list, a finding, the repositories and the settings as the server sends them", () => {
    expect(isFindingsData(list())).toBe(true);
    expect(isFindingsData(list({ findings: [], trend: [], lastScanAt: null }))).toBe(true);
    expect(isFindingDetail(detail())).toBe(true);
    expect(isFindingTicketResult({ finding: detail(), started: true, notStarted: null })).toBe(true);
    expect(isSecurityReposData({ generatedAt: AT, repos: [repo()], more: false, canScan: true, whyNot: null })).toBe(true);
    expect(isScanStarted({ repo: repo({ scanning: { since: AT, trigger: "person", by: "sample-admin" } }) })).toBe(true);
    expect(isSecuritySettingsData(settings())).toBe(true);
  });

  it("reads a finding that has no CVE, no package, no score and no place: a secret has none", () => {
    expect(
      isFindingRow(row({ kind: "secret", cve: null, names: [], score: null, exploited: null, package: null, place: null })),
    ).toBe(true);
  });

  it("reads a finding's EPSS score when it has one, as two shares from 0 to 1, and a finding without one", () => {
    expect("epss" in row()).toBe(false);
    expect(isFindingRow(row())).toBe(true);
    expect(isFindingRow(row({ epss: { probability: 0.9441, percentile: 0.9993 } }))).toBe(true);
    expect(isFindingRow(row({ epss: { probability: 0, percentile: 0 } }))).toBe(true);
    expect(isFindingRow(row({ epss: { probability: 1, percentile: 1 } }))).toBe(true);
    expect(isFindingDetail(detail({ epss: { probability: 0.0004, percentile: 0.12 } }))).toBe(true);
    expect(isFindingsData(list({ findings: [row({ epss: { probability: 0.02, percentile: 0.83 } }), row({ id: "b2" })] }))).toBe(true);

    // It is left out, never null, and never half of one or a percentage.
    const bad: unknown[] = [
      null,
      0.5,
      "0.5",
      [],
      {},
      { probability: 0.5 },
      { percentile: 0.5 },
      { probability: 1.01, percentile: 0.5 },
      { probability: 0.5, percentile: 94 },
      { probability: -0.1, percentile: 0.5 },
      { probability: "0.5", percentile: 0.5 },
      { probability: Number.NaN, percentile: 0.5 },
      { probability: 0.5, percentile: Number.POSITIVE_INFINITY },
    ];
    for (const epss of bad) {
      expect(isFindingRow({ ...row(), epss }), JSON.stringify(epss)).toBe(false);
      expect(isFindingDetail({ ...detail(), epss }), JSON.stringify(epss)).toBe(false);
      expect(isFindingsData(list({ findings: [row(), { ...row(), epss } as FindingRow] }))).toBe(false);
    }
  });

  it("reads a repository that was never scanned", () => {
    expect(isSecurityRepo(repo({ lastScan: null, open: null, nextScanAt: null, language: null }))).toBe(true);
  });

  it("does not read a list in which one finding does not read", () => {
    const bad: unknown[] = [
      { ...row(), severity: "urgent" },
      { ...row(), kind: "infrastructure" },
      { ...row(), state: "open" },
      { ...row(), id: "../settings" },
      { ...row(), id: "a/b" },
      { ...row(), cve: "CVE-21-1" },
      { ...row(), score: 11 },
      { ...row(), repo: "web" },
      { ...row(), title: " " },
      { ...row(), firstSeenAt: "yesterday" },
      { ...row(), acceptedUntil: "2026-02-30" },
      { ...row(), sources: [{ key: "Not A Key", name: "x" }] },
      { ...row(), names: Array.from({ length: SECURITY_LIMITS.names + 1 }, (_, index) => `name-${index}`) },
      { ...row(), exploited: "yes" },
    ];
    for (const one of bad) {
      expect(isFindingRow(one), JSON.stringify(one)).toBe(false);
      expect(isFindingsData(list({ findings: [row(), one as FindingRow] }))).toBe(false);
    }
  });

  it("takes only https addresses, so nothing a page links to can run a script", () => {
    expect(isFindingRow(row({ place: { path: "a.js", line: 1, url: "javascript:alert(1)" } }))).toBe(false);
    expect(isFindingRow(row({ place: { path: "a.js", line: 1, url: "http://example.com/a.js" } }))).toBe(false);
    expect(isFindingRow(row({ ticket: { key: "ENG-1", url: "javascript:alert(1)", status: null } }))).toBe(false);
    expect(isFindingDetail(detail({ links: [{ label: "Advisory", url: "data:text/html,x" }] }))).toBe(false);
    expect(isSecurityRepo(repo({ url: "//example.com" }))).toBe(false);
  });

  it("does not read a secret's finding that carries lines of the file", () => {
    const place = { path: "scripts/seed.py", line: 3, url: null };
    const secret = { kind: "secret" as const, cve: null, score: null, exploited: null, package: null };
    expect(isFindingDetail(detail({ ...secret, evidence: [{ place, note: "A key, on line 3.", lines: null }] }))).toBe(true);
    expect(
      isFindingDetail(detail({ ...secret, evidence: [{ place, note: null, lines: [{ n: 3, text: "KEY = [removed]", hit: true }] }] })),
    ).toBe(false);
  });

  it("does not read a finding's page without what it may do, or with a history it does not know", () => {
    const { can: _can, ...without } = detail();
    expect(isFindingDetail(without)).toBe(false);
    expect(isFindingDetail(detail({ history: [{ at: AT, kind: "escalated" as never, text: "x", by: null, url: null }] }))).toBe(false);
  });

  it("does not read totals, a trend or settings that are not whole", () => {
    expect(isFindingsData(list({ totals: { open: { ...zero, high: -1 }, exploited: 0 } }))).toBe(false);
    expect(isFindingsData({ ...list(), totals: { open: { critical: 1 }, exploited: 0 } })).toBe(false);
    expect(isFindingsData(list({ trend: [{ day: "2 March", open: zero, found: 0, fixed: 0 }] }))).toBe(false);
    expect(isSecuritySettingsData(settings({ when: { schedule: { every: "day", hour: 24, weekday: 1 }, onPull: true } }))).toBe(false);
    expect(isSecuritySettingsData({ ...settings(), autoTicket: true })).toBe(false);
    expect(isSecurityReposData({ generatedAt: AT, repos: [{ ...repo(), fullName: "web" }], more: false, canScan: true, whyNot: null })).toBe(false);
  });

  it("reads what is with Autopilot in the totals, and whether a ticket was sent, when they are there and whole", () => {
    const ticket = { key: "ENG-1", url: "https://example.com/linear/ENG-1", status: null };
    const sentRow = row({ state: "ticket", ticket: { ...ticket, sent: true } });
    expect(isFindingsData(list({ findings: [sentRow], totals: { open: { ...zero, high: 1 }, exploited: 0, sent: { ...zero, high: 1 } } }))).toBe(true);
    // A server from before them leaves both out.
    expect(isFindingRow(row({ state: "ticket", ticket }))).toBe(true);
    expect(isFindingRow(row({ state: "ticket", ticket: { ...ticket, sent: "yes" as never } }))).toBe(false);
    expect(isFindingsData(list({ totals: { open: { ...zero, high: 1 }, exploited: 0, sent: { ...zero, high: 2 } } }))).toBe(false);
    expect(isFindingsData(list({ totals: { open: { ...zero, high: 1 }, exploited: 0, sent: { high: 1 } as never } }))).toBe(false);
  });
});

describe("security: what a person may ask", () => {
  it("knows a day that exists", () => {
    expect(isDay("2026-03-02")).toBe(true);
    expect(isDay("2028-02-29")).toBe(true);
    expect(isDay("2026-02-29")).toBe(false);
    expect(isDay("2026-3-2")).toBe(false);
    expect(isDay("2026-03-02T00:00:00Z")).toBe(false);
    expect(isDay(20260302)).toBe(false);
  });

  it("takes a ticket with or without a start", () => {
    expect(checkFindingTicket({ start: true })).toEqual({ ok: true, value: { start: true } });
    expect(checkFindingTicket({ start: false, extra: 1 })).toEqual({ ok: true, value: { start: false } });
    expect(checkFindingTicket({})).toMatchObject({ ok: false });
    expect(checkFindingTicket({ start: "yes" })).toMatchObject({ ok: false });
    expect(checkFindingTicket(null)).toMatchObject({ ok: false });
  });

  it("accepts a risk until a day, with a reason", () => {
    expect(checkFindingState({ state: "accepted", until: "2026-06-01", reason: "  Build tools only.  " }, TODAY)).toEqual({
      ok: true,
      value: { state: "accepted", until: "2026-06-01", reason: "Build tools only." },
    });
    // Through today is the least: the day is the last one the risk is accepted.
    expect(checkFindingState({ state: "accepted", until: TODAY, reason: "x" }, TODAY)).toMatchObject({ ok: true });
  });

  it("does not accept a risk without a reason, without a day, in the past, or for longer than a year", () => {
    const why = (value: unknown) => {
      const checked = checkFindingState(value, TODAY);
      return checked.ok ? null : checked.why;
    };
    expect(why({ state: "accepted", until: "2026-06-01" })).toMatch(/why the risk is accepted/);
    expect(why({ state: "accepted", until: "2026-06-01", reason: "   " })).toMatch(/why the risk is accepted/);
    expect(why({ state: "accepted", until: "2026-06-01", reason: "x".repeat(SECURITY_LIMITS.reason + 1) })).toMatch(/at most 500/);
    expect(why({ state: "accepted", reason: "x" })).toMatch(/the day/);
    expect(why({ state: "accepted", until: "June", reason: "x" })).toMatch(/the day/);
    expect(why({ state: "accepted", until: "2026-03-01", reason: "x" })).toMatch(/in the past/);
    expect(lastAcceptDay(TODAY)).toBe("2027-03-02");
    expect(why({ state: "accepted", until: "2027-03-02", reason: "x" })).toBeNull();
    expect(why({ state: "accepted", until: "2027-03-03", reason: "x" })).toMatch(/365 days at most/);
  });

  it("dismisses with a reason, and takes a finding back to new without one", () => {
    expect(checkFindingState({ state: "dismissed", reason: "Test code only." }, TODAY)).toEqual({
      ok: true,
      value: { state: "dismissed", reason: "Test code only." },
    });
    expect(checkFindingState({ state: "dismissed" }, TODAY)).toMatchObject({ ok: false, why: expect.stringMatching(/not a problem/) });
    expect(checkFindingState({ state: "new", reason: "ignored" }, TODAY)).toEqual({ ok: true, value: { state: "new" } });
  });

  it("moves a finding to no state a person cannot set", () => {
    for (const state of ["fixed", "ticket", "fixing", "open", undefined]) {
      expect(checkFindingState({ state, reason: "x", until: "2026-06-01" }, TODAY)).toMatchObject({ ok: false });
    }
    expect(checkFindingState("accepted", TODAY)).toMatchObject({ ok: false });
  });

  it("scans a repository named as owner/name", () => {
    expect(checkScan({ repo: "example-org/web" })).toEqual({ ok: true, value: { repo: "example-org/web" } });
    for (const repoName of ["web", "a/b/c", "", "example-org/", null, 7]) {
      expect(checkScan({ repo: repoName })).toMatchObject({ ok: false });
    }
  });

  it("keeps settings whole, and nothing in them but what is kept", () => {
    const asked: SaveSecuritySettingsRequest = {
      when: { schedule: { every: "week", hour: 23, weekday: 6 }, onPull: false },
      each: [{ repo: "example-org/docs", schedule: { every: "off", hour: 0, weekday: 0 }, onPull: true }],
      autoTicket: { on: true },
      sources: [{ key: "github-alerts", on: false }],
    };
    expect(checkSecuritySettings({ ...asked, canSave: true, when: { ...asked.when, extra: 1 } })).toEqual({ ok: true, value: asked });
  });

  it("does not keep settings with an hour that is none, a repository twice, or a source twice", () => {
    const good: SaveSecuritySettingsRequest = {
      when: { schedule: { every: "day", hour: 6, weekday: 1 }, onPull: true },
      each: [],
      autoTicket: { on: false },
      sources: [],
    };
    const why = (value: unknown) => {
      const checked = checkSecuritySettings(value);
      return checked.ok ? null : checked.why;
    };
    expect(why(good)).toBeNull();
    expect(why({ ...good, when: { schedule: { every: "day", hour: 24, weekday: 1 }, onPull: true } })).toMatch(/when scans run/);
    expect(why({ ...good, when: { schedule: { every: "hour", hour: 1, weekday: 1 }, onPull: true } })).toMatch(/when scans run/);
    expect(why({ ...good, when: { schedule: { every: "week", hour: 1, weekday: 7 }, onPull: true } })).toMatch(/when scans run/);
    expect(why({ ...good, when: { schedule: { every: "day", hour: 1.5, weekday: 1 }, onPull: true } })).toMatch(/when scans run/);
    const own = { repo: "example-org/docs", schedule: { every: "off", hour: 0, weekday: 0 }, onPull: false };
    expect(why({ ...good, each: [own, { ...own, repo: "Example-Org/Docs" }] })).toMatch(/listed twice/);
    expect(why({ ...good, each: [{ ...own, repo: "docs" }] })).toMatch(/each repository/);
    expect(why({ ...good, autoTicket: true })).toMatch(/tickets/);
    expect(why({ ...good, sources: [{ key: "osv", on: true }, { key: "osv", on: false }] })).toMatch(/source is listed twice/);
    expect(why({ ...good, sources: [{ key: "OSV", on: true }] })).toMatch(/which sources/);
    expect(why(null)).toMatch(/could not be read/);
  });
});
