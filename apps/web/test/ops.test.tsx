// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  EnvironmentsData,
  FailedRunDetail,
  ReleasesData,
  RunnerRow,
  RunnersData,
  ServiceRow,
  SourceState,
} from "../src/api/types";
import { EnvironmentsPage } from "../src/screens/environments/EnvironmentsPage";
import { ReleasesPage } from "../src/screens/releases/ReleasesPage";
import { RunnersPage } from "../src/screens/runners/RunnersPage";
import { formatDuration, joinWords, regionAge } from "../src/screens/runners/sources";
import { PATHS, isReady, routeFor } from "../src/routes";
import { resetBrowser, serve, signedIn } from "./support";

/**
 * Runners, Releases and Environments, each read from a stand-in server. The times are
 * counted back from the real clock: the screens say how old their data is.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const recent = (ms: number) => new Date(Date.now() - ms).toISOString();
const fresh = (): SourceState => ({ at: recent(0), failed: false, off: false });
const NAMES = { backend: "example-backend", mobile: "example-app", web: "example-web" } as const;

beforeEach(() => signedIn());

afterEach(() => {
  cleanup();
  resetBrowser();
});

const params = {};

// --- Runners ----------------------------------------------------------------------------

function runRow(over: Partial<RunnerRow> & Pick<RunnerRow, "id">): RunnerRow {
  return {
    kind: "actions",
    title: "Test",
    repo: "mobile",
    trigger: "pull request",
    branch: "autopilot/eng-310-sections",
    status: "passed",
    durationSeconds: 245,
    startedAt: recent(HOUR),
    url: `https://example.com/runs/${over.id}`,
    flaky: false,
    ticketKey: null,
    ...over,
  };
}

function runnersData(over: Partial<RunnersData> = {}): RunnersData {
  return {
    agentsActive: { used: 1, total: 2 },
    ciRunning: 0,
    failedId: "gh-mobile-3",
    failed24h: 1,
    passRate30d: 86.4,
    passRateRuns: 44,
    passRateRepos: [
      { repo: "mobile", passed: 22, failed: 5 },
      { repo: "web", passed: 16, failed: 1 },
    ],
    withoutChecks: ["backend", "web"],
    checkTickets: [],
    runs: [
      runRow({
        id: "agent-1",
        kind: "agent",
        title: "ENG-616",
        trigger: "Fargate",
        status: "running",
        durationSeconds: null,
        startedAt: recent(6 * MINUTE),
        url: null,
        ticketKey: "ENG-616",
      }),
      runRow({ id: "gh-mobile-3", status: "failed", durationSeconds: 312, flaky: true }),
      runRow({ id: "gh-mobile-2", status: "fixed", durationSeconds: 65 }),
      runRow({ id: "gh-backend-1", title: "Deploy", repo: "backend", trigger: "push to main", branch: "main" }),
    ],
    more: false,
    sources: { actions: fresh(), agents: fresh() },
    names: { ...NAMES },
    generatedAt: recent(0),
    ...over,
  };
}

function failedRun(over: Partial<FailedRunDetail> = {}): FailedRunDetail {
  return {
    runnerId: "gh-mobile-3",
    title: "Test",
    repo: "mobile",
    branch: "autopilot/eng-310-sections",
    jobs: [
      { id: 71, name: "TypeScript check", status: "passed" },
      { id: 72, name: "Jest", status: "failed" },
    ],
    failedJob: { id: 72, name: "Jest", step: "Run tests" },
    log: "FAIL __tests__/hooks.test.ts\nError: Process completed with exit code 1.",
    diagnosis: "The new hook was not in the query-key factory.",
    attempt: { number: 1, of: 2 },
    runAttempt: 1,
    flaky: false,
    url: "https://example.com/runs/gh-mobile-3/job/72",
    canRerun: true,
    rerunNote: null,
    deploys: null,
    generatedAt: recent(0),
    ...over,
  };
}

/**
 * A table once its rows are in. While a screen loads, the same table stands there with grey
 * bars, which are hidden from screen readers.
 */
function loadedTable(name: string): Promise<HTMLElement> {
  return waitFor(() => {
    const table = screen.getByRole("table", { name });
    expect(within(table).getAllByRole("row").length).toBeGreaterThan(1);
    return table;
  });
}

const runsTable = () => loadedTable("Runs");
const runsAge = () => within(screen.getByRole("region", { name: "Runs" })).getByText(/^Data/);

describe("Runners", () => {
  it("is on the sidebar's list of built screens", () => {
    expect(isReady(PATHS.runners)).toBe(true);
    expect(routeFor("/runners")?.route.path).toBe("/runners");
  });

  it("shows the four numbers, with a dash for one that is not known", async () => {
    serve({
      "GET /api/runners": { status: 200, body: runnersData({ ciRunning: null }) },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
    });
    render(<RunnersPage params={params} />);
    const tiles = await screen.findAllByRole("term");
    expect(tiles.map((tile) => tile.textContent)).toEqual([
      "Agent workers active",
      "CI running",
      "Failed, 24 h",
      "PR pass rate, 30 days",
    ]);
    const values = screen.getAllByRole("definition").map((value) => value.textContent);
    expect(values).toEqual([
      "1 of 2",
      "–not known",
      "1",
      "86% of 44 runsexample-app: 22 of 27 passedexample-web: 16 of 17 passed",
    ]);
  });

  it("says no limit beside the agents at work when Settings sets none", async () => {
    serve({
      "GET /api/runners": { status: 200, body: runnersData({ agentsActive: { used: 3, total: null } }) },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
    });
    render(<RunnersPage params={params} />);
    const counts = await screen.findByRole("region", { name: "Counts" });
    expect(within(counts).getAllByRole("definition")[0]?.textContent).toBe("3 · no limit");
  });

  it("names the repositories behind the pass rate, so that a low one reads as a finding", async () => {
    serve({
      "GET /api/runners": {
        status: 200,
        body: runnersData({ passRate30d: 0, passRateRuns: 40, passRateRepos: [{ repo: "web", passed: 0, failed: 40 }] }),
      },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
    });
    render(<RunnersPage params={params} />);
    expect(await screen.findByText("example-web: 0 of 40 passed")).toBeTruthy();
  });

  it("lists the runs with where they ran, their branch, how they went and how long they took", async () => {
    serve({
      "GET /api/runners": { status: 200, body: runnersData() },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
    });
    render(<RunnersPage params={params} />);
    const rows = within(await runsTable()).getAllByRole("row").slice(1);
    // On a narrow screen only the first column shows, with what the others say under the title.
    const narrow = ".runners__run-more, .runners__run-branch";
    const wide = (cell: HTMLElement) => {
      const copy = cell.cloneNode(true) as HTMLElement;
      copy.querySelectorAll(narrow).forEach((line) => line.remove());
      return copy.textContent;
    };
    expect(rows.map((row) => within(row).getAllByRole("cell").map(wide))).toEqual([
      ["Agent worker: ENG-616example-app · Fargate", "autopilot/eng-310-sections", "Running", "6 min"],
      ["Testexample-app · pull request", "autopilot/eng-310-sections", "FailedFlaky", "5 min 12 s"],
      ["Testexample-app · pull request", "autopilot/eng-310-sections", "Failed · fixed", "1 min 05 s"],
      ["Deployexample-backend · push to main", "main", "Passed", "4 min 05 s"],
    ]);
    // A long branch name ends in "…" in its column, and shows whole on hover.
    const branch = within(rows[0]!).getAllByText("autopilot/eng-310-sections")[0]!;
    expect(branch.getAttribute("title")).toBe("autopilot/eng-310-sections");
    expect(rows.map((row) => [...row.querySelectorAll(narrow)].map((line) => line.textContent))).toEqual([
      ["Running· 6 min", "autopilot/eng-310-sections"],
      ["FailedFlaky· 5 min 12 s", "autopilot/eng-310-sections"],
      ["Failed · fixed· 1 min 05 s", "autopilot/eng-310-sections"],
      ["Passed· 4 min 05 s", "main"],
    ]);
    expect(runsAge().textContent).toBe("Data just now");
  });

  it("opens the newest failed run beside the list, with its log and Claude's diagnosis", async () => {
    serve({
      "GET /api/runners": { status: 200, body: runnersData() },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
    });
    render(<RunnersPage params={params} />);
    const panel = await screen.findByRole("region", { name: "Failed run" });
    await within(panel).findByText("Claude's diagnosis");
    expect(panel.textContent).toContain("Attempt 1 of 2");
    expect(within(panel).getByLabelText("The end of the log of Jest").textContent).toContain("exit code 1");
    expect(within(panel).getByText("The new hook was not in the query-key factory.")).toBeTruthy();
    expect(within(within(panel).getByRole("list", { name: "Jobs" })).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "TypeScript check: Passed",
      "Jest: Failed",
    ]);
    expect(within(panel).getByRole("link", { name: /Open on GitHub/ }).getAttribute("href")).toBe(
      "https://example.com/runs/gh-mobile-3/job/72",
    );
    expect(within(panel).getByRole("link", { name: "Open the whole log of Jest" }).getAttribute("href")).toBe(
      "/runners/gh-mobile-3?job=72",
    );
  });

  it("shows the end of the failed job's log in its colours, never its codes", async () => {
    const ESC = String.fromCharCode(27);
    serve({
      "GET /api/runners": { status: 200, body: runnersData() },
      "GET /api/runners/runs/gh-mobile-3": {
        status: 200,
        body: failedRun({ log: `${ESC}[1m${ESC}[31m FAIL ${ESC}[39m${ESC}[22m hooks.test.ts\n${ESC}[90m 105 |${ESC}[39m expect(key)` }),
      },
    });
    render(<RunnersPage params={params} />);
    const panel = await screen.findByRole("region", { name: "Failed run" });
    const log = await within(panel).findByLabelText("The end of the log of Jest");
    expect(log.textContent).toBe(" FAIL  hooks.test.ts\n 105 | expect(key)");
    expect(log.textContent).not.toContain(ESC);
    expect(within(log).getByText("FAIL", { exact: false }).className).toBe("log-fg-1 log-bold");
    expect(within(log).getByText("105 |", { exact: false }).className).toBe("log-fg-8");
  });

  it("re-runs the failed job and says it is queued", async () => {
    const calls = serve({
      "GET /api/runners": { status: 200, body: runnersData() },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
      "POST /api/runners/rerun": { status: 200, body: { runnerId: "gh-mobile-3", jobId: 72, status: "queued" } },
    });
    render(<RunnersPage params={params} />);
    const panel = await screen.findByRole("region", { name: "Failed run" });
    fireEvent.click(await within(panel).findByRole("button", { name: "Re-run job" }));
    await within(panel).findByText("Jest is queued to run again.");
    const post = calls.find((call) => call.method === "POST");
    expect(post?.body).toBe(JSON.stringify({ runnerId: "gh-mobile-3", jobId: 72 }));
  });

  it("asks before a re-run that may deploy, and says which commit it may send to production", async () => {
    const calls = serve({
      "GET /api/runners": { status: 200, body: runnersData() },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun({ deploys: "4f2c9e1" }) },
      "POST /api/runners/rerun": { status: 200, body: { runnerId: "gh-mobile-3", jobId: 72, status: "queued" } },
    });
    render(<RunnersPage params={params} />);
    const panel = await screen.findByRole("region", { name: "Failed run" });
    const rerun = await within(panel).findByRole("button", { name: "Re-run job" });
    fireEvent.click(rerun);
    const confirm = within(panel).getByRole("group", { name: "Re-running Jest may deploy commit 4f2c9e1 to production." });
    expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "Cancel" }));
    expect((rerun as HTMLButtonElement).disabled).toBe(true);

    // Cancel asks nothing of the server.
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(within(panel).queryByRole("group")).toBeNull();
    expect(calls.some((call) => call.method === "POST")).toBe(false);

    fireEvent.click(rerun);
    fireEvent.click(within(panel).getByRole("button", { name: "Re-run and deploy" }));
    await within(panel).findByText("Jest is queued to run again at commit 4f2c9e1.");
    expect(calls.find((call) => call.method === "POST")?.body).toBe(
      JSON.stringify({ runnerId: "gh-mobile-3", jobId: 72, deploys: "4f2c9e1" }),
    );
  });

  it("says why a failed job cannot be re-run, and offers no re-run", async () => {
    const note = "A newer run of this workflow has run on this branch since. Only the newest run can be re-run: an older one would run old code again.";
    serve({
      "GET /api/runners": { status: 200, body: runnersData() },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun({ canRerun: false, rerunNote: note }) },
    });
    render(<RunnersPage params={params} />);
    const panel = await screen.findByRole("region", { name: "Failed run" });
    expect(await within(panel).findByText(note)).toBeTruthy();
    expect((within(panel).getByRole("button", { name: "Re-run job" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("marks a run as flaky, and then offers to take the mark off", async () => {
    const calls = serve({
      "GET /api/runners": { status: 200, body: runnersData() },
      "GET /api/runners/runs/gh-mobile-3": [
        { status: 200, body: failedRun() },
        { status: 200, body: failedRun({ flaky: true }) },
      ],
      "POST /api/runners/flaky": { status: 200, body: { runnerId: "gh-mobile-3", flaky: true } },
    });
    render(<RunnersPage params={params} />);
    const panel = await screen.findByRole("region", { name: "Failed run" });
    fireEvent.click(await within(panel).findByRole("button", { name: "Mark as flaky" }));
    await within(panel).findByText("Marked as flaky.");
    await within(panel).findByRole("button", { name: "Unmark as flaky" });
    expect(calls.find((call) => call.method === "POST")?.body).toBe(JSON.stringify({ runnerId: "gh-mobile-3", flaky: true }));
  });

  it("says in plain words why a run cannot be marked as flaky yet", async () => {
    serve({
      "GET /api/runners": { status: 200, body: runnersData() },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
      "POST /api/runners/flaky": { status: 409, body: { error: "Autopilot has no bucket to keep the setting in yet" } },
    });
    render(<RunnersPage params={params} />);
    const panel = await screen.findByRole("region", { name: "Failed run" });
    fireEvent.click(await within(panel).findByRole("button", { name: "Mark as flaky" }));
    expect((await within(panel).findByRole("alert")).textContent).toBe(
      "Runs cannot be marked yet: Autopilot's settings have nowhere to be kept.",
    );
  });

  it("leaves saved flaky marks it cannot read as they are, and says so", async () => {
    serve({
      "GET /api/runners": { status: 200, body: runnersData() },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
      "POST /api/runners/flaky": { status: 409, body: { error: "the saved flaky marks cannot be read" } },
    });
    render(<RunnersPage params={params} />);
    const panel = await screen.findByRole("region", { name: "Failed run" });
    fireEvent.click(await within(panel).findByRole("button", { name: "Mark as flaky" }));
    expect((await within(panel).findByRole("alert")).textContent).toBe(
      "Autopilot cannot read the flaky marks saved in its bucket (config/flaky.json), so it left them as they are.",
    );
  });

  it("opens each run's log from its title, and from anywhere on its row", async () => {
    vi.stubGlobal("scrollTo", vi.fn());
    serve({
      "GET /api/runners": { status: 200, body: runnersData() },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
    });
    render(<RunnersPage params={params} />);
    const table = await runsTable();
    const titles = within(table).getAllByRole("link");
    expect(titles.map((title) => [title.textContent, title.getAttribute("href")])).toEqual([
      ["ENG-616", "/runners/agent-1"],
      ["Test", "/runners/gh-mobile-3"],
      ["Test", "/runners/gh-mobile-2"],
      ["Deploy", "/runners/gh-backend-1"],
    ]);
    // A press on the row's words opens the run as its title does.
    fireEvent.click(within(table).getByText("example-backend · push to main"));
    expect(window.location.pathname).toBe("/runners/gh-backend-1");
    fireEvent.click(titles[2]!);
    expect(window.location.pathname).toBe("/runners/gh-mobile-2");
    // A press that chose words to copy opens nothing.
    window.history.replaceState(null, "", "/runners");
    const choose = vi.spyOn(window, "getSelection").mockReturnValue({ isCollapsed: false } as Selection);
    fireEvent.click(within(table).getByText("example-backend · push to main"));
    expect(window.location.pathname).toBe("/runners");
    choose.mockRestore();
  });

  it("names the repositories whose pull requests nothing checks, and makes their tickets", async () => {
    const calls = serve({
      "GET /api/runners": [
        { status: 200, body: runnersData() },
        {
          status: 200,
          body: runnersData({
            checkTickets: [
              { repo: "backend", key: "ENG-940", url: "https://example.com/linear/ENG-940" },
              { repo: "web", key: "ENG-941", url: "https://example.com/linear/ENG-941" },
            ],
          }),
        },
      ],
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
      "POST /api/runners/tickets": { status: 200, body: { created: [], skipped: [] } },
    });
    render(<RunnersPage params={params} />);
    const callout = await screen.findByRole("region", { name: "Pull requests without checks" });
    expect(callout.textContent).toContain("example-backend and example-web run no checks on pull requests.");
    expect(callout.textContent).toContain("only Codex review stands between");
    fireEvent.click(within(callout).getByRole("button", { name: "Create 2 tickets" }));
    await within(callout).findByText("ENG-940");
    expect(calls.find((call) => call.method === "POST")?.body).toBe(JSON.stringify({ repos: ["backend", "web"] }));
    expect(within(callout).queryByRole("button")).toBeNull();
  });

  it("says no ticket was made when the checks could not be read", async () => {
    serve({
      "GET /api/runners": { status: 200, body: runnersData() },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
      "POST /api/runners/tickets": { status: 503, body: { error: "the checks could not be read" } },
    });
    render(<RunnersPage params={params} />);
    const callout = await screen.findByRole("region", { name: "Pull requests without checks" });
    fireEvent.click(within(callout).getByRole("button", { name: "Create 2 tickets" }));
    expect((await within(callout).findByRole("alert")).textContent).toBe(
      "Autopilot could not read which repositories run checks, so it made no tickets. Try again in a moment.",
    );
  });

  it("counts nothing when a repository's runs could not be read, and says how old the rest is", async () => {
    serve({
      "GET /api/runners": {
        status: 200,
        body: runnersData({
          ciRunning: null,
          failed24h: null,
          passRate30d: null,
          passRateRuns: 0,
          sources: { actions: { at: recent(6 * MINUTE), failed: true, off: false }, agents: fresh() },
        }),
      },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
    });
    render(<RunnersPage params={params} />);
    const counts = await screen.findByRole("region", { name: "Counts" });
    expect(within(counts).getAllByRole("definition").map((value) => value.textContent)).toEqual([
      "1 of 2",
      "–not known",
      "–not known",
      "–not known",
    ]);
    expect(counts.textContent).toContain("Not every repository's runs could be read, so they are not counted.");
    expect(within(counts).getByText(/^Data/).textContent).toBe("Data 6 min old · could not refresh");
  });

  it("counts nothing when a repository has more runs than were read, and says so", async () => {
    serve({
      "GET /api/runners": {
        status: 200,
        body: runnersData({
          ciRunning: null,
          failed24h: null,
          passRate30d: null,
          passRateRuns: 0,
          more: true,
          sources: { actions: { ...fresh(), partial: true }, agents: fresh() },
        }),
      },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
    });
    render(<RunnersPage params={params} />);
    const counts = await screen.findByRole("region", { name: "Counts" });
    expect(within(counts).getAllByRole("definition").map((value) => value.textContent)).toEqual([
      "1 of 2",
      "–not known",
      "–not known",
      "–not known",
    ]);
    expect(counts.textContent).toContain("A repository has more runs in 30 days than Autopilot reads, so they are not counted.");
    expect(within(counts).getByText(/^Data/).textContent).toBe("Data just now");
  });

  it("says in plain words why a re-run did not go out", async () => {
    serve({
      "GET /api/runners": { status: 200, body: runnersData() },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
      "POST /api/runners/rerun": { status: 409, body: { error: "another re-run of this workflow is under way" } },
    });
    render(<RunnersPage params={params} />);
    const panel = await screen.findByRole("region", { name: "Failed run" });
    fireEvent.click(await within(panel).findByRole("button", { name: "Re-run job" }));
    expect((await within(panel).findByRole("alert")).textContent).toBe(
      "Another re-run of this workflow is under way. Try again in a moment.",
    );
  });

  it("says agent workers may be missing while older days of the log are read", async () => {
    serve({
      "GET /api/runners": { status: 200, body: runnersData({ sources: { actions: fresh(), agents: { ...fresh(), partial: true } } }) },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
    });
    render(<RunnersPage params={params} />);
    await runsTable();
    expect(
      within(screen.getByRole("region", { name: "Runs" })).getByText(
        "Older days of the worker's log are still being read, so some agent workers may be missing.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/so they are not counted/)).toBeNull();
  });

  it("says when its data could not be refreshed, and keeps showing it", async () => {
    serve({
      "GET /api/runners": {
        status: 200,
        body: runnersData({ sources: { actions: { at: recent(6 * MINUTE), failed: true, off: false }, agents: fresh() } }),
      },
      "GET /api/runners/runs/gh-mobile-3": { status: 200, body: failedRun() },
    });
    render(<RunnersPage params={params} />);
    await runsTable();
    expect(runsAge().textContent).toBe("Data 6 min old · could not refresh");
  });

  it("says why there is nothing to show when the first answer fails, with a way to try again", async () => {
    serve({ "GET /api/runners": { status: 502, body: { error: "upstream", connector: "GitHub" } } });
    render(<RunnersPage params={params} />);
    expect((await screen.findByRole("alert")).textContent).toContain("GitHub could not be reached.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("has nothing to open when nothing failed", async () => {
    serve({ "GET /api/runners": { status: 200, body: runnersData({ failedId: null, runs: [], withoutChecks: [] }) } });
    render(<RunnersPage params={params} />);
    expect(await screen.findByText("Nothing is failing right now.")).toBeTruthy();
    expect(screen.getByText("No runs in the last 30 days.")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Pull requests without checks" })).toBeNull();
  });
});

describe("Runners' words", () => {
  it("says durations, lists and ages as a person would", () => {
    expect(formatDuration(45)).toBe("45 s");
    expect(formatDuration(245)).toBe("4 min 05 s");
    expect(formatDuration(720)).toBe("12 min");
    expect(formatDuration(4_800)).toBe("1 h 20 min");
    expect(joinWords(["a", "b", "c"])).toBe("a, b and c");
    expect(
      regionAge(
        [
          { at: "2026-01-02T00:00:00Z", failed: false, off: false },
          { at: "2026-01-01T00:00:00Z", failed: false, off: false },
          { at: null, failed: false, off: true },
        ],
        { at: 5, error: null },
      ),
    ).toEqual({ at: "2026-01-01T00:00:00Z", failed: false });
  });
});

// --- Releases ---------------------------------------------------------------------------

function releasesData(over: Partial<ReleasesData> = {}): ReleasesData {
  return {
    next: [{ ticketKey: "ENG-310", title: "Project Hub sections", href: "https://example.com/pull/52", repos: ["backend", "mobile"] }],
    releases: [
      {
        id: "backend-ecs-1",
        repo: "backend",
        via: "ecs",
        commit: "4f2a9c1",
        commitUrl: "https://example.com/commit/4f2a9c1",
        state: "live",
        outcome: "ECS rollout completed",
        detail: "task definition revision 57",
        at: recent(DAY),
        url: "https://example.com/runs/1",
        branch: null,
        pulls: [
          {
            number: 45,
            title: "Part of ENG-611: refund gate",
            url: "https://example.com/pull/45",
            author: "dev",
            mergedBy: "sample-approver",
            mergedAt: recent(DAY + MINUTE),
            tickets: ["ENG-611"],
            notes: "Adds a review step before a refund.",
          },
        ],
        pullsMore: false,
      },
      {
        id: "web-amplify-9",
        repo: "web",
        via: "amplify",
        commit: "b71e0d4",
        commitUrl: "https://example.com/commit/b71e0d4",
        state: "failed",
        outcome: "Amplify build failed",
        detail: null,
        at: recent(2 * DAY),
        url: null,
        branch: null,
        pulls: [],
        pullsMore: false,
      },
    ],
    ships: [
      { repo: "backend", via: "ecs", when: "merge" },
      { repo: "mobile", via: "ota", when: "hand" },
      { repo: "web", via: "amplify", when: "merge" },
    ],
    since: recent(30 * DAY),
    sources: { backend: fresh(), mobile: fresh(), web: fresh(), next: fresh() },
    names: { ...NAMES },
    generatedAt: recent(0),
    ...over,
  };
}

describe("Releases", () => {
  it("shows what ships on the next merge, in the order to merge it", async () => {
    serve({ "GET /api/releases": { status: 200, body: releasesData() } });
    render(<ReleasesPage params={params} />);
    const next = await screen.findByRole("region", { name: "Ships on merge" });
    expect(next.textContent).toContain("ENG-310 Project Hub sections");
    expect(next.textContent).toContain("Backend to ECS, then mobile by OTA. Backend goes first.");
    expect(within(next).getByRole("link", { name: /Review and merge/ })).toBeTruthy();
  });

  it("logs each deploy with its commit, how it went, its tickets and its pull requests' own notes", async () => {
    serve({ "GET /api/releases": { status: 200, body: releasesData() } });
    render(<ReleasesPage params={params} />);
    const log = await screen.findByRole("region", { name: "Deploys" });
    const items = within(log).getAllByRole("listitem").filter((item) => item.classList.contains("releases__item"));
    expect(items).toHaveLength(2);
    expect(items[0]!.textContent).toContain("example-backend");
    expect(items[0]!.textContent).toContain("4f2a9c1");
    expect(items[0]!.textContent).toContain("Live");
    expect(items[0]!.textContent).toContain("ENG-611");
    expect(items[0]!.textContent).toContain("ECS rollout completed (opens in a new tab) · task definition revision 57");
    expect(items[0]!.textContent).toContain("1 pull request · merged by sample-approver");
    expect(items[0]!.textContent).toContain("Adds a review step before a refund.");
    expect(items[1]!.textContent).toContain("Failed");
    expect(log.textContent).toContain("example-app ships by OTA, started by hand.");
  });

  it("shows one repository's deploys when it is picked", async () => {
    serve({ "GET /api/releases": { status: 200, body: releasesData() } });
    render(<ReleasesPage params={params} />);
    const log = await screen.findByRole("region", { name: "Deploys" });
    fireEvent.click(within(log).getByRole("button", { name: "example-web" }));
    const items = within(log).getAllByRole("listitem").filter((item) => item.classList.contains("releases__item"));
    expect(items.map((item) => item.textContent?.slice(0, 11))).toEqual(["example-web"]);
    expect(within(log).getByRole("button", { name: "example-web" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("says when nothing is waiting and nothing went out", async () => {
    serve({ "GET /api/releases": { status: 200, body: releasesData({ next: [], releases: [] }) } });
    render(<ReleasesPage params={params} />);
    expect(await screen.findByText("Nothing is ready to merge right now.")).toBeTruthy();
    expect(screen.getByText("No deploys in the last 30 days.")).toBeTruthy();
  });
});

// --- Environments -----------------------------------------------------------------------

function service(over: Partial<ServiceRow> & Pick<ServiceRow, "key" | "name">): ServiceRow {
  return {
    host: null,
    place: "",
    runsOn: "",
    state: "",
    at: null,
    commit: null,
    commitUrl: null,
    uptime: null,
    uptimeDays: null,
    health: "unknown",
    healthNote: null,
    byHand: false,
    ...over,
  };
}

function environmentsData(over: Partial<EnvironmentsData> = {}): EnvironmentsData {
  return {
    services: [
      service({
        key: "api",
        name: "API",
        host: "api.example.com",
        place: "api.example.com",
        runsOn: "ECS · example-production",
        state: "1 of 1 tasks · rollout completed",
        at: recent(DAY),
        commit: "4f2a9c1",
        commitUrl: "https://example.com/commit/4f2a9c1",
        uptime: 99.97,
        uptimeDays: 7,
        health: "healthy",
        healthNote: "Route 53: 16 of 16 checkers",
      }),
      service({
        key: "website",
        name: "Website",
        host: "example.com",
        place: "example.com",
        runsOn: "Amplify · main",
        state: "Last build succeeded",
        uptime: 100,
        uptimeDays: 1.4,
        health: "healthy",
      }),
      service({ key: "ios", name: "iOS app", place: "TestFlight", runsOn: "Build plus OTA", state: "OTA update published", byHand: true }),
    ],
    overall: "healthy",
    sync: [
      { repo: "backend", inSync: true },
      { repo: "mobile", inSync: true },
      { repo: "web", inSync: true },
    ],
    lastDeploy: { repo: "backend", at: recent(DAY), tickets: ["ENG-611"], by: "sample-approver" },
    sources: { aws: fresh(), github: fresh() },
    generatedAt: recent(0),
    ...over,
  };
}

describe("Environments", () => {
  it("says how production is as a whole: its health, whether it runs main, and its last deploy", async () => {
    serve({ "GET /api/environments": { status: 200, body: environmentsData() } });
    render(<EnvironmentsPage params={params} />);
    await screen.findByText("All healthy");
    const card = screen.getByRole("region", { name: "Production" });
    expect(card.textContent).toContain("In sync with main in all 3 repos");
    expect(card.textContent).toContain("Last deploy 1 d ago · Backend · ENG-611 · by sample-approver");
  });

  it("gives each service a row: where it runs, its state, its commit, its uptime and its health", async () => {
    serve({ "GET /api/environments": { status: 200, body: environmentsData() } });
    render(<EnvironmentsPage params={params} />);
    const table = await loadedTable("Production");
    const rows = within(table).getAllByRole("row").slice(1);
    const cells = rows.map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent));
    expect(cells[0]).toEqual([
      "APIapi.example.com",
      "ECS · example-production",
      "1 of 1 tasks · rollout completed1 d ago",
      "4f2a9c1 (opens in a new tab)",
      "99.97%",
      "HealthyRoute 53: 16 of 16 checkers",
    ]);
    expect(cells[1]?.[4]).toBe("100%over 1 day");
    expect(cells[2]?.slice(4)).toEqual(["not tracked", "Confirm by hand"]);
  });

  it("says which repositories production is behind, and what is not set up yet", async () => {
    serve({
      "GET /api/environments": {
        status: 200,
        body: environmentsData({
          overall: "unknown",
          sync: [
            { repo: "backend", inSync: null },
            { repo: "mobile", inSync: true },
            { repo: "web", inSync: false },
          ],
          sources: { aws: { at: null, failed: false, off: true }, github: fresh() },
        }),
      },
    });
    render(<EnvironmentsPage params={params} />);
    await screen.findByText("Health not known");
    const card = screen.getByRole("region", { name: "Production" });
    expect(card.textContent).toContain("Web is behind main · sync with main not known for backend");
    expect(card.textContent).toContain("read-only access to production is set up");
  });

  it("says AWS could not be reached when the first answer fails", async () => {
    serve({ "GET /api/environments": { status: 502, body: { error: "upstream", connector: "AWS" } } });
    render(<EnvironmentsPage params={params} />);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("AWS could not be reached."));
    expect(screen.getByText("One environment today")).toBeTruthy();
  });
});
