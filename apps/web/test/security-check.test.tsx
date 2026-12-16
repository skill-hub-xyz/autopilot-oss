// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceProvider } from "../src/api/resource";
import type { FeatureDetail, FeatureExplanations, PullExplanation, PullSecurityCheck } from "../src/api/types";
import { FixExplained } from "../src/screens/feature/FixExplained";
import { SecurityCheck } from "../src/screens/feature/SecurityCheck";
import { withSampleChecks } from "../src/sample/pull-check";
import { NOW, resetBrowser, serve, signedIn } from "./support";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  signedIn();
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  resetBrowser();
  vi.unstubAllGlobals();
});

const BACKEND_SHA = "a".repeat(40);
const WEB_SHA = "b".repeat(40);

const detail = (pulls: Array<{ repo: string; number: number; headSha: string }>, explained: PullExplanation[] = []) =>
  ({
    key: "ENG-310",
    repos: pulls.map((pull) => ({ repo: pull.repo.split("/")[1], pull: { ...pull, url: "https://example.com/pull/1", state: "open" } })),
    runs: [],
    explanations: answer(explained),
  }) as unknown as FeatureDetail;

const entry = (repo: string, number: number, headSha: string, security?: unknown): PullExplanation =>
  ({
    repo: repo.split("/")[1],
    pull: { repo, number, url: `https://example.com/pull/${number}`, state: "open" },
    headSha,
    state: "none",
    explanation: null,
    error: null,
    startedAt: null,
    ...(security === undefined ? {} : { security }),
  }) as PullExplanation;

const answer = (pulls: PullExplanation[]): FeatureExplanations => ({ key: "ENG-310", pulls, canExplain: true, generatedAt: new Date(NOW).toISOString() });

const check = (change: Partial<PullSecurityCheck> = {}): PullSecurityCheck => ({
  ran: true,
  commit: BACKEND_SHA,
  atHead: true,
  at: new Date(NOW).toISOString(),
  count: 0,
  findings: [],
  more: false,
  note: null,
  ...change,
});

const BACKEND = { repo: "example-org/backend", number: 12, headSha: BACKEND_SHA };
const WEB = { repo: "example-org/web", number: 40, headSha: WEB_SHA };

function show(pulls: PullExplanation[], rows = [BACKEND]) {
  const calls = serve({});
  render(
    <ResourceProvider>
      <SecurityCheck detail={detail(rows, pulls)} />
    </ResourceProvider>,
  );
  return calls;
}

const card = () => screen.findByRole("region", { name: "Security check" });

describe("Feature detail's Security check", () => {
  it("nothing new: one quiet line", async () => {
    show([entry(BACKEND.repo, 12, BACKEND_SHA, check())]);
    expect((await card()).textContent).toBe("Security checkNothing new in this change");
  });

  it("new findings: how many, then each with its severity, what it is and where", async () => {
    show([
      entry(
        BACKEND.repo,
        12,
        BACKEND_SHA,
        check({
          count: 7,
          more: true,
          findings: [
            { severity: "critical", title: "Prototype pollution in lodash", place: "pnpm-lock.yaml:812" },
            { severity: "high", title: "A leaked secret", place: "src/sms.ts" },
          ],
        }),
      ),
    ]);
    const region = await card();
    expect(region.textContent).toContain("7 new findings in this change");
    const rows = region.querySelectorAll("li");
    expect([...rows].map((row) => row.textContent)).toEqual(["CriticalPrototype pollution in lodashpnpm-lock.yaml:812", "HighA leaked secretsrc/sms.ts"]);
    expect(region.textContent).toContain("And 5 more.");
  });

  it("a check that could not run says why, and one of an older commit says it is from before the latest", async () => {
    show([entry(BACKEND.repo, 12, BACKEND_SHA, check({ ran: false, atHead: false, commit: "c".repeat(40), note: "There was no time left in the run to check it." }))]);
    const region = await card();
    expect(region.textContent).toContain("The check could not run: There was no time left in the run to check it.");
    expect(region.textContent).toContain("From before the latest commit: it looked at ccccccc.");
  });

  it("names each pull request when there are several, and leaves out one with no check", async () => {
    show([entry(BACKEND.repo, 12, BACKEND_SHA, check()), entry(WEB.repo, 40, WEB_SHA, check({ commit: WEB_SHA, count: 1, findings: [{ severity: "low", title: "Old action", place: null }] }))], [BACKEND, WEB]);
    const region = await card();
    expect([...region.querySelectorAll("h3")].map((one) => one.textContent)).toEqual(["backend #12", "web #40"]);
  });

  it("leaves out a pull request with no check", async () => {
    show([entry(BACKEND.repo, 12, BACKEND_SHA, check()), entry(WEB.repo, 40, WEB_SHA)], [BACKEND, WEB]);
    const region = await card();
    expect(region.querySelectorAll("h3")).toHaveLength(0);
    expect(region.textContent).toBe("Security checkNothing new in this change");
  });

  it("no card without a check, nor for one it cannot read", async () => {
    show([entry(BACKEND.repo, 12, BACKEND_SHA), entry(WEB.repo, 40, WEB_SHA, { ran: "yes" })], [BACKEND, WEB]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByRole("region", { name: "Security check" })).toBeNull();
  });

  it("asks nothing of its own: it reads what The fix, explained reads, from the page", async () => {
    const calls = serve({});
    const page = detail([BACKEND], [entry(BACKEND.repo, 12, BACKEND_SHA, check())]);
    render(
      <ResourceProvider>
        <FixExplained detail={page} />
        <SecurityCheck detail={page} />
      </ResourceProvider>,
    );
    await card();
    // Neither card reads the explanations: they come with the page.
    expect(calls.filter((call) => call.url.endsWith("/explanations"))).toEqual([]);
  });

  it("the sample data has each state", () => {
    const samples = withSampleChecks({ ...answer([entry("example-org/backend", 35, BACKEND_SHA), entry("example-org/web", 14, WEB_SHA)]), key: "ENG-911" }, NOW);
    expect(samples.pulls.map((one) => one.security?.count)).toEqual([2, 0]);
    const failed = withSampleChecks({ ...answer([entry("example-org/web", 12, WEB_SHA)]), key: "ENG-901" }, NOW);
    expect(failed.pulls[0]?.security).toMatchObject({ ran: false, atHead: false });
    expect({ ...withSampleChecks({ ...answer([entry("example-org/web", 12, WEB_SHA)]), key: "ENG-311" }, NOW) }.pulls[0]?.security).toBeUndefined();
  });
});
