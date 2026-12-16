// @vitest-environment jsdom
import { SECURITY_SAID, totalsOf } from "@autopilot/core/screens";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceProvider } from "../src/api/resource";
import type { FindingDetail, SecurityRepo } from "../src/api/types";
import { needsYouCount } from "@autopilot/core/web";
import { Home } from "../src/screens/home/Home";
import { NeedsYou } from "../src/screens/home/NeedsYou";
import { FindingPage } from "../src/screens/security/FindingPage";
import { SecurityPage } from "../src/screens/security/SecurityPage";
import { needsDecision, securityCardLine, securityCardTitle, type HomeSecurityCount } from "../src/screens/security/HomeCard";
import { epssText } from "../src/screens/security/labels";
import { DAY, HOUR, NOW, ago, homeData, resetBrowser, serve, signedIn } from "./support";

/** EPSS on a finding's page, a ticket that is done, and Home's Security card. */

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

async function settle() {
  for (let i = 0; i < 8; i++) await act(async () => {});
}

const OSV = { key: "osv", name: "OSV" };

function detail(over: Partial<FindingDetail> = {}): FindingDetail {
  return {
    id: "f1a0c94e2b71",
    kind: "dependency",
    severity: "critical",
    state: "new",
    title: "Remote code execution in Log4j (Log4Shell)",
    cve: "CVE-2021-44228",
    names: ["GHSA-jfh8-c2jp-5v3q"],
    score: 10,
    exploited: true,
    package: { ecosystem: "Maven", name: "org.apache.logging.log4j:log4j-core", found: "2.14.1", fixed: "2.15.0" },
    repo: "example-org/payments-service",
    place: { path: "pom.xml", line: 49, url: "https://example.com/payments-service/pom.xml#L49" },
    sources: [OSV],
    firstSeenAt: ago(6 * DAY),
    lastSeenAt: ago(2 * HOUR),
    stateAt: ago(6 * DAY),
    ticket: null,
    pull: null,
    acceptedUntil: null,
    generatedAt: ago(0),
    summary: "Log4j 2 looks up JNDI names it finds in the text it logs.",
    why: null,
    vector: null,
    commit: null,
    evidence: [],
    fix: [{ text: "Raise log4j-core to 2.17.1 or later in pom.xml.", command: null }],
    reports: [{ source: OSV, ref: "GHSA-jfh8-c2jp-5v3q", url: null, at: ago(6 * DAY) }],
    history: [{ at: ago(6 * DAY), kind: "found", text: "Found by OSV.", by: null, url: null }],
    decision: null,
    links: [],
    can: { ticket: true, start: true, accept: true, dismiss: true, reopen: false, whyNot: null },
    ...over,
  };
}

async function openFinding(body: FindingDetail) {
  signedIn();
  window.history.replaceState(null, "", `/security/findings/${body.id}`);
  serve({ [`GET /api/security/findings/${body.id}`]: { status: 200, body } });
  render(
    <ResourceProvider>
      <FindingPage params={{ id: body.id }} />
    </ResourceProvider>,
  );
  await settle();
  await screen.findByRole("heading", { level: 1, name: body.title });
}

describe("EPSS in plain words", () => {
  it("says the chance and how it ranks", () => {
    expect(epssText({ probability: 0.04, percentile: 0.913 })).toBe("Likely to be exploited in the next 30 days: 4% (higher than 91% of CVEs)");
    expect(epssText({ probability: 0.944, percentile: 0.9999 })).toBe("Likely to be exploited in the next 30 days: 94% (higher than 99% of CVEs)");
    expect(epssText({ probability: 0.0007, percentile: 0.29 })).toBe("Likely to be exploited in the next 30 days: 0.07% (higher than 29% of CVEs)");
    expect(epssText({ probability: 0, percentile: 0.001 })).toBe("Likely to be exploited in the next 30 days: 0% (among the lowest of all CVEs)");
  });

  it("shows it under Details when the finding has one", async () => {
    await openFinding(detail({ epss: { probability: 0.944, percentile: 0.9999 } }));
    const details = screen.getByRole("region", { name: "Details" });
    expect(details.textContent).toContain("EPSS");
    expect(details.textContent).toContain("Likely to be exploited in the next 30 days: 94% (higher than 99% of CVEs)");
  });

  it("leaves it out when the finding has none", async () => {
    await openFinding(detail());
    const details = screen.getByRole("region", { name: "Details" });
    expect(details.textContent).not.toContain("EPSS");
    expect(details.textContent).not.toContain("Likely to be exploited");
  });
});

describe("a ticket that is done", () => {
  it("says it was closed with nothing merged, and that the next scan tells", async () => {
    await openFinding(
      detail({ state: "ticket", ticket: { key: "ENG-952", url: "https://example.com/linear/ENG-952", status: "done" } }),
    );
    expect(screen.getByRole("region", { name: "Where it stands" }).textContent).toContain(
      "ENG-952 was closed as done, with no pull request merged. The next scan says whether the finding is gone.",
    );
  });
});

describe("Home's Security card", () => {
  const needsYou = () => screen.getByRole("region", { name: "Needs you" });
  const renderHome = (security: HomeSecurityCount | undefined, gates = homeData().gates) =>
    render(
      <Home
        home={{ data: { ...homeData({ gates }), ...(security ? { security } : {}) }, at: NOW, loading: false, error: null, reload: () => {} }}
        now={NOW}
      />,
    );

  it("words what waits on a decision as one number, and the exploited part of it", () => {
    expect(securityCardTitle({ count: 4, exploited: 2, repos: 3 })).toBe("4 critical findings need a decision");
    expect(securityCardLine({ count: 4, exploited: 2, repos: 3 })).toBe("2 known to be exploited · in 3 repositories");
    expect(securityCardTitle({ count: 1, exploited: 0, repos: 1 })).toBe("1 critical finding needs a decision");
    expect(securityCardLine({ count: 1, exploited: 0, repos: 1 })).toBe("In 1 repository");
  });

  it("is one card among the others, leading to Security cut to what it counts", () => {
    renderHome({ count: 4, exploited: 2, repos: 3 });
    const region = needsYou();
    const card = region.querySelector<HTMLElement>('[data-kind="security"]')!;
    expect(card.textContent).toContain("4 critical findings need a decision");
    expect(card.textContent).toContain("2 known to be exploited · in 3 repositories");
    expect(within(card).getByRole("link", { name: "See the findings" }).getAttribute("href")).toBe("/security?need=decision");
    // One thing that needs you, however many findings it holds: the same number the top bar says.
    expect(region.textContent).toContain(`${needsYouCount({ gates: homeData().gates, security: { count: 4, exploited: 2, repos: 3 } })} decisions waiting`);
    expect(needsYouCount({ gates: homeData().gates, security: { count: 4, exploited: 2, repos: 3 } })).toBe(homeData().gates.length + 1);
  });

  it("shows Needs you for it alone when nothing else waits", () => {
    render(<NeedsYou gates={[]} now={NOW} security={{ count: 1, exploited: 0, repos: 1 }} />);
    expect(needsYou().textContent).toContain("1 decision waiting");
    expect(needsYou().textContent).toContain("In 1 repository");
  });

  it("is not there when there is nothing to show", () => {
    renderHome(undefined, []);
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
    cleanup();
    renderHome(undefined);
    expect(document.querySelector('[data-kind="security"]')).toBeNull();
  });

  it("counts only what has no ticket and is not set aside", () => {
    expect(needsDecision({ state: "new", severity: "critical", exploited: null })).toBe(true);
    expect(needsDecision({ state: "new", severity: "high", exploited: true })).toBe(true);
    expect(needsDecision({ state: "new", severity: "high", exploited: false })).toBe(false);
    for (const state of ["ticket", "fixing", "fixed", "accepted", "dismissed"] as const) {
      expect(needsDecision({ state, severity: "critical", exploited: true }), state).toBe(false);
    }
  });

  it("cuts Security's list to what the card counts, from the address", async () => {
    signedIn();
    window.history.replaceState(null, "", "/security?need=decision");
    const row = (id: string, over: Partial<FindingDetail>) => {
      const { generatedAt, summary, why, vector, commit, evidence, fix, reports, history, decision, links, can, ...rest } = detail({ id, ...over });
      void [generatedAt, summary, why, vector, commit, evidence, fix, reports, history, decision, links, can];
      return rest;
    };
    const rows = [
      row("aaaaaaaaaaaa", { title: "Waits on a decision" }),
      row("bbbbbbbbbbbb", { title: "Has a ticket", state: "ticket", ticket: { key: "ENG-1", url: "https://example.com/linear/ENG-1", status: "queued" } }),
      row("cccccccccccc", { title: "Only medium", severity: "medium", exploited: false }),
    ];
    serve({
      "GET /api/security/findings": {
        status: 200,
        body: { generatedAt: ago(0), findings: rows, more: false, totals: totalsOf(rows), lastScanAt: ago(HOUR), trend: [] },
      },
      "GET /api/security/repositories": { status: 200, body: { generatedAt: ago(0), repos: [], more: false, canScan: true, whyNot: null } },
    });
    render(
      <ResourceProvider>
        <SecurityPage params={{}} />
      </ResourceProvider>,
    );
    await settle();
    await settle();
    const table = () => screen.getByRole("table", { name: "Findings, most urgent first" }).textContent ?? "";
    expect(table()).toContain("Waits on a decision");
    expect(table()).not.toContain("Has a ticket");
    expect(table()).not.toContain("Only medium");
    fireEvent.click(screen.getByRole("button", { name: "Show more than what needs a decision" }));
    await settle();
    // Back to what needs you: a finding with a ticket was sent to Autopilot, and is a choice away.
    expect(table()).toContain("Only medium");
    expect(table()).not.toContain("Has a ticket");
    fireEvent.click(screen.getByRole("radio", { name: "Sent to Autopilot, 1" }));
    await settle();
    expect(table()).toContain("Has a ticket");
  });
});

describe("a scan that cannot start", () => {
  const WEB: SecurityRepo = {
    fullName: "example-org/web",
    url: "https://example.com/web",
    language: "TypeScript",
    branch: "main",
    lastScan: null,
    scanning: null,
    nextScanAt: null,
    open: null,
  };

  it.each([
    [SECURITY_SAID.slotsFull, "Every agent slot is in use. Try again when a run ends."],
    [SECURITY_SAID.nothingToScan, "The repository's branch has no commit yet, so there is nothing to scan."],
    [SECURITY_SAID.noAddress, "Autopilot does not know its own address yet, so the scan could not report back. Try again in a few minutes."],
  ])("says why in the person's words: %s", async (said, words) => {
    signedIn();
    window.history.replaceState(null, "", "/security?tab=repositories");
    serve({
      "GET /api/security/findings": {
        status: 200,
        body: { generatedAt: ago(0), findings: [], more: false, totals: totalsOf([]), lastScanAt: null, trend: [] },
      },
      "GET /api/security/repositories": {
        status: 200,
        body: { generatedAt: ago(0), repos: [WEB], more: false, canScan: true, whyNot: null },
      },
      "POST /api/security/scans": { status: 409, body: { error: said } },
    });
    render(
      <ResourceProvider>
        <SecurityPage params={{}} />
      </ResourceProvider>,
    );
    await settle();
    fireEvent.click(await screen.findByRole("button", { name: "Scan web now" }));
    const alert = await screen.findByRole("alert");
    await waitFor(() => expect(alert.textContent).toContain(`The scan did not start. ${words}`));
    expect(alert.textContent).not.toContain("409");
  });
});
