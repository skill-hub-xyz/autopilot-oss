// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceProvider } from "../src/api/resource";
import type { FailedRunDetail, LogJob, LogLine, LogStep, RunLog } from "../src/api/types";
import { LogText, colourValue } from "../src/components/LogText";
import { chunksOf, hitsOf, rowsOf, shownRows, targetIn } from "../src/screens/run-log/derive";
import { RunLogPage } from "../src/screens/run-log/RunLogPage";
import { LIVE_MS } from "../src/screens/run-log/useRunLog";
import { PATHS, isReady, routeFor } from "../src/routes";
import { resetBrowser, serve, signedIn } from "./support";

/**
 * Run log (/runners/:id): any run of Runners, opened as GitHub shows its logs. Read from a
 * stand-in server; the times are counted back from the real clock, as the page counts them.
 */

const ESC = String.fromCharCode(27);
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const recent = (ms: number) => new Date(Date.now() - ms).toISOString();

const ID = "gh-mobile-3";
const LOG = `GET /api/runners/runs/${ID}/log`;
const DETAIL = `GET /api/runners/runs/${ID}`;

function step(number: number, name: string, lines: (string | Partial<LogLine>)[], over: Partial<LogStep> = {}): LogStep {
  return {
    number,
    name,
    status: "passed",
    startedAt: recent(5 * MINUTE),
    completedAt: recent(5 * MINUTE - 3 * SECOND),
    lines: lines.map((line, index) => ({ n: index + 1, text: "", ...(typeof line === "string" ? { text: line } : line) })),
    cut: 0,
    ...over,
  };
}

/** Jest: set up, an install with a fold, the tests that failed, and a step that did not run. */
function jest(over: Partial<LogJob> = {}): LogJob {
  return {
    id: "72",
    name: "Jest",
    status: "failed",
    startedAt: recent(6 * MINUTE),
    completedAt: recent(MINUTE),
    url: "https://example.com/runs/gh-mobile-3/job/72",
    log: "read",
    steps: [
      step(1, "Set up job", [
        "Current runner version: '2.321.0'",
        { text: "Operating System", mark: "group" },
        "Ubuntu",
        { text: "", mark: "endgroup" },
        "Prepare workflow directory",
      ]),
      step(2, "Install dependencies", [
        { text: "Run pnpm install", mark: "group" },
        "shell: bash",
        { text: "", mark: "endgroup" },
        { text: "pnpm install --frozen-lockfile", mark: "command" },
        { text: "deprecated inflight: leaks memory", mark: "warning" },
        "Done in 37.2s",
      ]),
      step(
        3,
        "Run tests",
        [
          `${ESC}[7m${ESC}[1m${ESC}[31m FAIL ${ESC}[39m${ESC}[22m${ESC}[27m hooks.test.ts`,
          `${ESC}[32m- Expected${ESC}[39m`,
          `${ESC}[31m+ Received${ESC}[39m`,
          { text: "Coverage", mark: "group" },
          `${ESC}[38;5;208m78.40${ESC}[39m of the branches`,
          { text: "", mark: "endgroup" },
          { text: "Process completed with exit code 1.", mark: "error", at: recent(MINUTE) },
        ],
        { status: "failed" },
      ),
      step(4, "Upload coverage", [], { status: "skipped", startedAt: null, completedAt: null }),
    ],
    ...over,
  };
}

function typecheck(over: Partial<LogJob> = {}): LogJob {
  return {
    id: "71",
    name: "TypeScript check",
    status: "passed",
    startedAt: recent(6 * MINUTE),
    completedAt: recent(6 * MINUTE - 74 * SECOND),
    url: "https://example.com/runs/gh-mobile-3/job/71",
    log: "elsewhere",
    steps: [step(1, "Set up job", []), step(2, "Type-check", [])],
    ...over,
  };
}

function runLog(over: Partial<RunLog> = {}): RunLog {
  return {
    runnerId: ID,
    kind: "actions",
    title: "Test",
    repo: "mobile",
    branch: "autopilot/eng-310-project-hub-sections",
    commit: "4f2c9e1",
    trigger: "pull request",
    status: "failed",
    startedAt: recent(6 * MINUTE),
    durationSeconds: 312,
    runAttempt: 1,
    url: "https://example.com/runs/gh-mobile-3",
    ticketKey: "ENG-310",
    pr: { number: 52, url: "https://example.com/pull/52" },
    jobs: [typecheck(), jest()],
    job: "72",
    live: false,
    generatedAt: recent(0),
    ...over,
  };
}

function failedRun(over: Partial<FailedRunDetail> = {}): FailedRunDetail {
  return {
    runnerId: ID,
    title: "Test",
    repo: "mobile",
    branch: "autopilot/eng-310-project-hub-sections",
    jobs: [
      { id: 71, name: "TypeScript check", status: "passed" },
      { id: 72, name: "Jest", status: "failed" },
    ],
    failedJob: { id: 72, name: "Jest", step: "Run tests" },
    log: "FAIL hooks.test.ts",
    diagnosis: "The new hook was not in the query-key factory.",
    attempt: { number: 1, of: 2 },
    runAttempt: 1,
    flaky: false,
    url: "https://example.com/runs/gh-mobile-3",
    canRerun: true,
    rerunNote: null,
    deploys: null,
    generatedAt: recent(0),
    ...over,
  };
}

/** The run's log, asked for without a job and with the job it shows. */
function logs(body: RunLog) {
  const path = `GET /api/runners/runs/${body.runnerId}/log`;
  return { [path]: { status: 200, body }, [`${path}?job=${body.job}`]: { status: 200, body } };
}

/** Opens the page at an address, as the router would, with the app's shared answers. */
function open(address = `/runners/${ID}`, id = ID) {
  window.history.replaceState(null, "", address);
  return render(
    <ResourceProvider>
      <RunLogPage params={{ id }} />
    </ResourceProvider>,
  );
}

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => {});
}

/** A step's row: its status, its name and how long it took. */
const stepButton = (name: string) => screen.getByRole("button", { name: new RegExp(name) });
const lineOf = (step: number, n: number) => document.getElementById(`step:${step}:${n}`);

beforeEach(() => signedIn());

afterEach(() => {
  cleanup();
  resetBrowser();
});

describe("Run log", () => {
  it("is a built screen, at /runners/:id", () => {
    expect(isReady(PATHS.runLog)).toBe(true);
    expect(routeFor("/runners/gh-web-1")?.route.path).toBe("/runners/:id");
  });

  it("names the repository as the run's log says, even when Runners was never opened", async () => {
    serve({ ...logs({ ...runLog(), repoName: "app" }), [DETAIL]: { status: 200, body: failedRun() } });
    open();
    await screen.findByRole("heading", { level: 1 });
    const facts = screen.getAllByRole("term").map((term) => [term.textContent, term.nextElementSibling?.textContent]);
    expect(facts[0]).toEqual(["Repository", "app"]);
  });

  it("shows the run: its name, how it went, what it ran, and where else to see it", async () => {
    serve({ ...logs(runLog()), [DETAIL]: { status: 200, body: failedRun() } });
    open();
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("Test");
    expect(screen.getByRole("link", { name: "Runners" }).getAttribute("href")).toBe("/runners");
    const facts = screen.getAllByRole("term").map((term) => [term.textContent, term.nextElementSibling?.textContent]);
    expect(facts).toEqual([
      ["Repository", "Mobile"],
      ["Branch", "autopilot/eng-310-project-hub-sections"],
      ["Commit", "4f2c9e1"],
      ["Trigger", "pull request"],
      ["Took", "5 min 12 s"],
      ["Attempt", "1"],
    ]);
    expect(screen.getByText("autopilot/eng-310-project-hub-sections").getAttribute("title")).toBe(
      "autopilot/eng-310-project-hub-sections",
    );
    expect(screen.getByText("Failed", { selector: ".status__label" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /^Run on GitHub/ }).getAttribute("href")).toBe("https://example.com/runs/gh-mobile-3");
    expect(screen.getByRole("link", { name: /^Pull request #52/ }).getAttribute("href")).toBe("https://example.com/pull/52");
    expect(screen.getAllByText("Data just now").length).toBeGreaterThan(0);
  });

  it("lists the jobs with how each went and how long it took, the one shown marked", async () => {
    serve({ ...logs(runLog()), [DETAIL]: { status: 200, body: failedRun() } });
    open();
    const jobs = await screen.findByRole("navigation", { name: "Jobs" });
    const links = within(jobs).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual(["TypeScript check1 min 14 s", "Jest5 min"]);
    expect(links.map((link) => link.getAttribute("aria-current"))).toEqual([null, "page"]);
    expect(links.map((link) => link.getAttribute("href"))).toEqual([`/runners/${ID}?job=71`, `/runners/${ID}?job=72`]);
    expect(within(jobs).getAllByRole("img").map((icon) => icon.getAttribute("aria-label"))).toEqual(["Passed", "Failed"]);
  });

  it("opens the failed step on its lines, numbered from 1 within each step as GitHub numbers them", async () => {
    serve({ ...logs(runLog()), [DETAIL]: { status: 200, body: failedRun() } });
    open();
    await screen.findByRole("heading", { level: 2, name: "Jest" });
    expect(stepButton("Set up job").getAttribute("aria-expanded")).toBe("false");
    expect(stepButton("Install dependencies").getAttribute("aria-expanded")).toBe("false");
    const failed = stepButton("Run tests");
    expect(failed.getAttribute("aria-expanded")).toBe("true");
    expect(failed.textContent).toBe("Run tests3 s");
    const lines = document.getElementById(failed.getAttribute("aria-controls") ?? "");
    expect(lines?.hidden).toBe(false);
    // A step that did not run has nothing to open.
    expect(screen.queryByRole("button", { name: /^Upload coverage/ })).toBeNull();
    expect(screen.getByText("Upload coverage")).toBeTruthy();
    // Lines of a closed step are not drawn at all.
    expect(lineOf(1, 1)).toBeNull();
    const numbers = within(lines!).getAllByRole("link").map((link) => link.textContent);
    // The fold's last line (an endgroup) is not shown, and the lines in the closed fold are not.
    expect(numbers).toEqual(["1", "2", "3", "4", "7"]);
    expect(lineOf(3, 7)?.textContent).toContain("Error: Process completed with exit code 1.");
    expect(lineOf(3, 7)?.getAttribute("data-mark")).toBe("error");
  });

  it("draws the log's colours, never its codes: the 16 named ones as tokens, the others as their own", async () => {
    serve({ ...logs(runLog()), [DETAIL]: { status: 200, body: failedRun() } });
    open();
    await screen.findByRole("heading", { level: 2, name: "Jest" });
    const fail = lineOf(3, 1)!;
    expect(fail.textContent).not.toContain(ESC);
    // Jest's badge: dark words on a red ground.
    expect(within(fail).getByText("FAIL", { exact: false }).className).toBe("log-fg-ground log-badge-1 log-bold");
    expect(within(lineOf(3, 2)!).getByText("- Expected").className).toBe("log-fg-2");
    expect(within(lineOf(3, 3)!).getByText("+ Received").className).toBe("log-fg-1");
  });

  it("colours a line's 256-colour and RGB codes as the log has them", () => {
    render(
      <p data-testid="line">
        <LogText text={`${ESC}[38;5;208morange${ESC}[39m ${ESC}[38;2;95;215;135mmint${ESC}[0m ${ESC}[48;5;236mgrey${ESC}[49m plain`} />
      </p>,
    );
    const line = screen.getByTestId("line");
    expect(line.textContent).toBe("orange mint grey plain");
    expect(within(line).getByText("orange").getAttribute("style")).toBe("color: rgb(255, 135, 0);");
    expect(within(line).getByText("mint").getAttribute("style")).toBe("color: rgb(95, 215, 135);");
    expect(within(line).getByText("grey").getAttribute("style")).toBe("background-color: rgb(48, 48, 48);");
    expect(colourValue(16)).toBe("#000000");
    expect(colourValue(231)).toBe("#ffffff");
    expect(colourValue(244)).toBe("#808080");
    expect(colourValue(3)).toBeNull();
  });

  it("folds GitHub's groups: closed until opened, but open when they hold an error", async () => {
    const withError = jest();
    withError.steps[2] = step(
      3,
      "Run tests",
      [
        { text: "Jest", mark: "group" },
        { text: "1 test failed", mark: "error" },
        { text: "", mark: "endgroup" },
      ],
      { status: "failed" },
    );
    serve({ ...logs(runLog({ jobs: [typecheck(), withError] })), [DETAIL]: { status: 200, body: failedRun() } });
    open();
    await screen.findByRole("heading", { level: 2, name: "Jest" });
    expect(screen.getByRole("button", { name: "Jest" }).getAttribute("aria-expanded")).toBe("true");
    expect(lineOf(3, 2)).not.toBeNull();

    fireEvent.click(stepButton("Install dependencies"));
    const fold = screen.getByRole("button", { name: "Run pnpm install" });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(lineOf(2, 2)).toBeNull();
    fireEvent.click(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(lineOf(2, 2)?.textContent).toContain("shell: bash");
    fireEvent.click(fold);
    expect(lineOf(2, 2)).toBeNull();
  });

  it("finds words in all of the job's lines, opening the steps they are in", async () => {
    serve({ ...logs(runLog()), [DETAIL]: { status: 200, body: failedRun() } });
    open();
    await screen.findByRole("heading", { level: 2, name: "Jest" });
    const search = screen.getByRole("searchbox", { name: "Search this job's lines" });
    fireEvent.change(search, { target: { value: "DIR" } });
    // Only "directory", in Set up job, which opens; case aside.
    await waitFor(() => expect(countText()).toBe("1 of 1"));
    expect(stepButton("Set up job").getAttribute("aria-expanded")).toBe("true");
    expect(stepButton("Install dependencies").getAttribute("aria-expanded")).toBe("false");
    expect(document.querySelectorAll("mark.log-hit")).toHaveLength(1);

    // Every "e" of the job's 18 lines: 8 in Set up job, 9 in Install dependencies, 16 in Run tests.
    fireEvent.change(search, { target: { value: "e" } });
    const total = 33;
    await waitFor(() => expect(countText()).toBe(`1 of ${total}`));
    expect(stepButton("Install dependencies").getAttribute("aria-expanded")).toBe("true");
    // The fold a hit is in opens while the search finds it.
    expect(lineOf(2, 2)?.textContent).toContain("shell: bash");
    expect(document.querySelectorAll("mark.log-hit[data-current]")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Next match" }));
    expect(countText()).toBe(`2 of ${total}`);
    fireEvent.keyDown(search, { key: "Enter" });
    expect(countText()).toBe(`3 of ${total}`);
    fireEvent.keyDown(search, { key: "Enter", shiftKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Previous match" }));
    expect(countText()).toBe("1 of " + total);
    fireEvent.click(screen.getByRole("button", { name: "Previous match" }));
    expect(countText()).toBe(`${total} of ${total}`);

    fireEvent.change(search, { target: { value: "nowhere to be found" } });
    await waitFor(() => expect(countText()).toBe("No matches"));
    expect((screen.getByRole("button", { name: "Next match" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(search, { key: "Escape" });
    expect((search as HTMLInputElement).value).toBe("");
  });

  it("links each line: its number marks it and puts it in the address", async () => {
    serve({ ...logs(runLog()), [DETAIL]: { status: 200, body: failedRun() } });
    open();
    await screen.findByRole("heading", { level: 2, name: "Jest" });
    const number = within(lineOf(3, 2)!).getByRole("link", { name: "Line 2" });
    expect(number.getAttribute("href")).toBe(`/runners/${ID}?job=72#step:3:2`);
    fireEvent.click(number);
    expect(window.location.pathname + window.location.search + window.location.hash).toBe(`/runners/${ID}?job=72#step:3:2`);
    expect(lineOf(3, 2)?.hasAttribute("data-target")).toBe(true);
  });

  it("opens the line an address names, in a closed step and in a fold, and marks it", async () => {
    serve({ ...logs(runLog()), [DETAIL]: { status: 200, body: failedRun() } });
    open(`/runners/${ID}?job=72#step:2:2`);
    await screen.findByRole("heading", { level: 2, name: "Jest" });
    expect(stepButton("Install dependencies").getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Run pnpm install" }).getAttribute("aria-expanded")).toBe("true");
    expect(lineOf(2, 2)?.hasAttribute("data-target")).toBe(true);

    // A link to another line, followed on the page.
    window.location.hash = "#step:1:5";
    await waitFor(() => expect(lineOf(1, 5)?.hasAttribute("data-target")).toBe(true));
    expect(stepButton("Set up job").getAttribute("aria-expanded")).toBe("true");
  });

  it("shows when each line was written, on request", async () => {
    const log = runLog();
    serve({ ...logs(log), [DETAIL]: { status: 200, body: failedRun() } });
    open();
    await screen.findByRole("heading", { level: 2, name: "Jest" });
    expect(document.querySelector("time")).toBeNull();
    const times = screen.getByRole("button", { name: "Show times" });
    expect(times.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(times);
    expect(times.getAttribute("aria-pressed")).toBe("true");
    const written = lineOf(3, 7)?.querySelector("time");
    expect(written?.getAttribute("datetime")).toBe(log.jobs[1]?.steps[2]?.lines[6]?.at);
    expect(written?.textContent).toMatch(/^\d\d:\d\d:\d\d$/);
  });

  it("shows another job's lines when it is chosen, and puts the job in the address", async () => {
    const calls = serve({
      ...logs(runLog()),
      [`${LOG}?job=71`]: {
        status: 200,
        body: runLog({
          job: "71",
          jobs: [
            typecheck({ log: "read", steps: [step(1, "Set up job", ["Prepare"]), step(2, "Type-check", ["tsc --noEmit"])] }),
            jest({ log: "elsewhere", steps: jest().steps.map((one) => ({ ...one, lines: [] })) }),
          ],
        }),
      },
      [DETAIL]: { status: 200, body: failedRun() },
    });
    open();
    await screen.findByRole("heading", { level: 2, name: "Jest" });
    fireEvent.click(screen.getByRole("link", { name: /TypeScript check/ }));
    expect(window.location.search).toBe("?job=71");
    await screen.findByRole("heading", { level: 2, name: "TypeScript check" });
    expect(calls.map((call) => call.url)).toContain(`/api/runners/runs/${ID}/log?job=71`);
    expect(screen.getByRole("link", { name: /TypeScript check/ }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(stepButton("Type-check"));
    expect(lineOf(2, 1)?.textContent).toContain("tsc --noEmit");
  });

  it("says why a job has no lines yet: GitHub gives a job's log once it is over", async () => {
    const running = jest({ status: "running", completedAt: null, log: "running", steps: jest().steps.map((one) => ({ ...one, lines: [] })) });
    serve(logs(runLog({ status: "running", durationSeconds: null, live: true, jobs: [typecheck(), running] })));
    open();
    expect(await screen.findByText(/^The log comes when the job ends/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Run tests/ })).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.getAllByRole("term").map((term) => term.textContent)).toContain("Running for");
  });

  it("says when GitHub no longer keeps the log", async () => {
    const gone = jest({ log: "gone", steps: jest().steps.map((one) => ({ ...one, lines: [] })) });
    serve({ ...logs(runLog({ jobs: [typecheck(), gone] })), [DETAIL]: { status: 200, body: failedRun() } });
    open();
    expect(await screen.findByText("GitHub no longer keeps this log. It keeps a run's logs for a limited time.")).toBeTruthy();
  });

  it("says when the log could not be read, and reads it again on Try again", async () => {
    const failed = jest({ log: "failed", steps: jest().steps.map((one) => ({ ...one, lines: [] })) });
    // Try again asks for the job the first answer showed.
    serve({
      [LOG]: { status: 200, body: runLog({ jobs: [typecheck(), failed] }) },
      [`${LOG}?job=72`]: { status: 200, body: runLog() },
      [DETAIL]: { status: 200, body: failedRun() },
    });
    open();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The log could not be read just now.");
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(lineOf(3, 7)).not.toBeNull());
  });

  it("says how many lines a long step left out, and links the whole log", async () => {
    const cut = jest();
    cut.steps[2] = { ...cut.steps[2]!, cut: 1_250, lines: cut.steps[2]!.lines.map((line) => ({ ...line, n: line.n + 1_250 })) };
    serve({ ...logs(runLog({ jobs: [typecheck(), cut] })), [DETAIL]: { status: 200, body: failedRun() } });
    open();
    const notice = await screen.findByText(/^1,250 earlier lines are not shown\./);
    expect(within(notice).getByRole("link", { name: /^The whole log is on GitHub/ }).getAttribute("href")).toBe(
      "https://example.com/runs/gh-mobile-3/job/72",
    );
    // The lines keep GitHub's numbers.
    expect(lineOf(3, 1251)).not.toBeNull();
  });

  it("says the run is not there when the server has no such run", async () => {
    serve({ [LOG]: { status: 404, body: { error: "no such run" } } });
    open();
    expect((await screen.findByRole("alert")).textContent).toContain("That run is not there any more.");
  });

  it("opens the run when the address names a job it does not have", async () => {
    serve({
      [`${LOG}?job=99`]: { status: 404, body: { error: "no such job in this run" } },
      ...logs(runLog()),
      [DETAIL]: { status: 200, body: failedRun() },
    });
    open(`/runners/${ID}?job=99`);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("That job is not part of this run.");
    fireEvent.click(within(alert).getByRole("button", { name: "Open the run" }));
    expect(window.location.search).toBe("");
    expect(await screen.findByRole("heading", { level: 2, name: "Jest" })).toBeTruthy();
  });

  it("shows Claude's diagnosis of a failed run, and re-runs its failed job", async () => {
    const calls = serve({
      ...logs(runLog()),
      [DETAIL]: { status: 200, body: failedRun() },
      "POST /api/runners/rerun": { status: 200, body: { runnerId: ID, jobId: 72, status: "queued" } },
    });
    open();
    const band = await screen.findByRole("region", { name: "Failed run" });
    expect(await within(band).findByText("The new hook was not in the query-key factory.")).toBeTruthy();
    expect(within(band).getByText("Fix 1 of 2")).toBeTruthy();
    fireEvent.click(within(band).getByRole("button", { name: "Re-run job" }));
    await within(band).findByText("Jest is queued to run again.");
    expect(calls.find((call) => call.method === "POST")?.body).toBe(JSON.stringify({ runnerId: ID, jobId: 72 }));
    // The run's log is read again: the job is queued now.
    await waitFor(() => expect(calls.filter((call) => call.url.startsWith(`/api/runners/runs/${ID}/log`))).toHaveLength(2));
  });

  it("opens an agent worker's log: its phases as steps, its commands as folds, and its live run", async () => {
    const worker: LogJob = {
      id: "worker",
      name: "Agent worker",
      status: "passed",
      startedAt: recent(40 * MINUTE),
      completedAt: recent(10 * MINUTE),
      url: null,
      log: "read",
      steps: [
        step(1, "Intake", ["Read ENG-611", { text: "Cloned example-backend", meta: "main at 7c8d9e0" }]),
        step(2, "Implement", [
          { text: "Ran pnpm test", mark: "group", meta: "14 s" },
          "Tests: 12 passed",
          { text: "", mark: "endgroup" },
        ]),
      ],
    };
    serve(
      logs(
        runLog({
          runnerId: "agent-1",
          kind: "agent",
          title: "ENG-611",
          repo: "backend",
          trigger: "Fargate",
          status: "passed",
          runAttempt: null,
          url: null,
          ticketKey: "ENG-611",
          pr: { number: 45, url: "https://example.com/pull/45" },
          jobs: [worker],
          job: "worker",
        }),
      ),
    );
    open("/runners/agent-1", "agent-1");
    expect((await screen.findByRole("heading", { level: 1 })).textContent).toBe("ENG-611");
    expect(screen.getByText("Agent worker:")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Live run of ENG-611" }).getAttribute("href")).toBe("/run/ENG-611");
    expect(screen.queryByRole("link", { name: /^Run on GitHub/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "Failed run" })).toBeNull();
    expect(screen.getByRole("navigation", { name: "Jobs" }).textContent).toContain("Worker");
    fireEvent.click(stepButton("Intake"));
    expect(lineOf(1, 2)?.textContent).toContain("main at 7c8d9e0");
    fireEvent.click(stepButton("Implement"));
    const command = screen.getByRole("button", { name: "Ran pnpm test" });
    expect(command.getAttribute("aria-expanded")).toBe("false");
    expect(lineOf(2, 1)?.textContent).toContain("14 s");
    fireEvent.click(command);
    expect(lineOf(2, 2)?.textContent).toContain("Tests: 12 passed");
  });

  it("has steps a keyboard can open, named status marks, and a log a keyboard can scroll", async () => {
    serve({ ...logs(runLog()), [DETAIL]: { status: 200, body: failedRun() } });
    open();
    await screen.findByRole("heading", { level: 2, name: "Jest" });
    const steps = screen.getByLabelText("Steps of Jest");
    expect(steps.tabIndex).toBe(0);
    for (const button of within(steps).getAllByRole("button", { expanded: false })) {
      expect(button.tagName).toBe("BUTTON");
    }
    const setUp = stepButton("Set up job");
    expect(document.getElementById(setUp.getAttribute("aria-controls") ?? "")).not.toBeNull();
    expect(within(steps).getAllByRole("img").map((icon) => icon.getAttribute("aria-label"))).toEqual([
      "Passed",
      "Passed",
      "Failed",
      "Skipped",
    ]);
    // A line's number is a link screen readers list, outside the tab order of 2,000 lines.
    const number = within(lineOf(3, 1)!).getByRole("link", { name: "Line 1" });
    expect(number.tabIndex).toBe(-1);
  });
});

/** The search's count, as a screen reader is told it. */
function countText(): string {
  return document.querySelector(".log-search__count")?.textContent ?? "";
}

describe("a run that goes", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  });

  /** A worker still writing: its lines so far, and whether it can still change. */
  function writing(count: number, live = true): RunLog {
    const worker: LogJob = {
      id: "worker",
      name: "Agent worker",
      status: live ? "running" : "passed",
      startedAt: recent(5 * MINUTE),
      completedAt: live ? null : recent(0),
      url: null,
      log: "read",
      steps: [
        step(1, "Implement", Array.from({ length: count }, (_, index) => `Edited file ${index + 1}`), {
          status: live ? "running" : "passed",
          completedAt: live ? null : recent(0),
        }),
      ],
    };
    return runLog({
      runnerId: "agent-1",
      kind: "agent",
      title: "ENG-616",
      status: live ? "running" : "passed",
      startedAt: recent(5 * MINUTE),
      durationSeconds: live ? null : 300,
      runAttempt: null,
      url: null,
      jobs: [worker],
      job: "worker",
      live,
    });
  }

  /** Gives the log's box the sizes a browser would: each line 20 high, the box 100. */
  function sized(box: HTMLElement): { scrollTop: number } {
    const state = { scrollTop: 0 };
    Object.defineProperty(box, "clientHeight", { configurable: true, get: () => 100 });
    Object.defineProperty(box, "scrollHeight", { configurable: true, get: () => box.querySelectorAll(".log-line").length * 20 });
    Object.defineProperty(box, "scrollTop", {
      configurable: true,
      get: () => state.scrollTop,
      set: (value: number) => {
        state.scrollTop = Math.max(0, Math.min(value, box.scrollHeight - 100));
      },
    });
    return state;
  }

  it("asks again every few seconds, follows new lines at the end, and stops once it is over", async () => {
    // The first ask names no job; the next ones name the job it showed.
    const calls = serve({
      "GET /api/runners/runs/agent-1/log": { status: 200, body: writing(6) },
      "GET /api/runners/runs/agent-1/log?job=worker": [
        { status: 200, body: writing(10) },
        { status: 200, body: writing(14) },
        { status: 200, body: writing(18) },
        { status: 200, body: writing(19, false) },
      ],
    });
    const asked = () => calls.filter((call) => call.url.startsWith("/api/runners/runs/agent-1/log")).length;
    open("/runners/agent-1", "agent-1");
    await settle();
    expect(stepButton("Implement").getAttribute("aria-expanded")).toBe("true");
    const box = screen.getByLabelText("Steps of Agent worker");
    const size = sized(box);
    expect(asked()).toBe(1);

    await act(async () => vi.advanceTimersByTime(LIVE_MS));
    await settle();
    expect(asked()).toBe(2);
    expect(box.querySelectorAll(".log-line")).toHaveLength(10);
    // At the end, the log follows the new lines.
    expect(size.scrollTop).toBe(10 * 20 - 100);

    // Scrolled up, it stays where the person put it.
    box.scrollTop = 0;
    fireEvent.scroll(box);
    await act(async () => vi.advanceTimersByTime(LIVE_MS));
    await settle();
    expect(box.querySelectorAll(".log-line")).toHaveLength(14);
    expect(size.scrollTop).toBe(0);
    // Steps opened by hand stay as they were.
    expect(stepButton("Implement").getAttribute("aria-expanded")).toBe("true");

    // Back at the end, it follows again.
    box.scrollTop = 14 * 20;
    fireEvent.scroll(box);
    await act(async () => vi.advanceTimersByTime(LIVE_MS));
    await settle();
    expect(size.scrollTop).toBe(18 * 20 - 100);

    // Once it is over, it is not asked for again.
    await act(async () => vi.advanceTimersByTime(LIVE_MS));
    await settle();
    expect(asked()).toBe(5);
    expect(screen.getByText("Passed", { selector: ".status__label" })).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(10 * LIVE_MS));
    await settle();
    expect(asked()).toBe(5);
  });

  it("after Re-run job, lets the job shown go and asks again until the run shows its new attempt", async () => {
    const second = runLog({ runAttempt: 2, status: "running", live: true, jobs: [typecheck(), jest({ id: "80", status: "running" })], job: "80" });
    const calls = serve({
      // GitHub gives the attempt before for a moment after the re-run.
      [LOG]: [
        { status: 200, body: runLog() },
        { status: 200, body: runLog() },
        { status: 200, body: second },
      ],
      [`${LOG}?job=80`]: { status: 200, body: second },
      [DETAIL]: { status: 200, body: failedRun() },
      "POST /api/runners/rerun": { status: 200, body: { runnerId: ID, jobId: 72, status: "queued" } },
    });
    const asked = (url: string) => calls.filter((call) => call.method === "GET" && call.url === url).length;
    open();
    await settle();
    const band = screen.getByRole("region", { name: "Failed run" });
    fireEvent.click(within(band).getByRole("button", { name: "Re-run job" }));
    await settle();
    expect(asked(`/api/runners/runs/${ID}/log`)).toBe(2);
    // Still attempt 1, which is over: asked again all the same.
    await act(async () => vi.advanceTimersByTime(LIVE_MS));
    await settle();
    expect(asked(`/api/runners/runs/${ID}/log`)).toBe(3);
    expect(screen.getAllByRole("term").find((term) => term.textContent === "Attempt")?.nextElementSibling?.textContent).toBe("2");
    // The new attempt's job is the one followed now, while it goes.
    await act(async () => vi.advanceTimersByTime(LIVE_MS));
    await settle();
    expect(asked(`/api/runners/runs/${ID}/log?job=80`)).toBe(1);
    // The job of attempt 1 is not asked for: the new attempt's jobs are new ones.
    expect(asked(`/api/runners/runs/${ID}/log?job=72`)).toBe(0);
  });

  it("counts the run's time up while it goes", async () => {
    serve(logs(writing(2)));
    open("/runners/agent-1", "agent-1");
    await settle();
    const took = () => screen.getAllByRole("term").find((term) => term.textContent === "Running for")?.nextElementSibling?.textContent;
    expect(took()).toBe("5 min");
    await act(async () => vi.advanceTimersByTime(2 * SECOND));
    expect(took()).toBe("5 min 02 s");
  });
});

describe("what the run log works out", () => {
  const lines: LogLine[] = [
    { n: 1, text: "before" },
    { n: 2, text: "Install", mark: "group" },
    { n: 3, text: "inside" },
    { n: 4, text: "bad", mark: "error" },
    { n: 5, text: "", mark: "endgroup" },
    { n: 6, text: "after" },
  ];

  it("turns a step's lines into rows and folds, leaving out the line that closes a fold", () => {
    const { rows, folds, foldOf } = rowsOf(lines);
    expect(rows.map((row) => row.line.n)).toEqual([1, 2, 3, 4, 6]);
    expect(rows.find((row) => row.line.n === 2)?.opens).toBe(true);
    expect(folds.get(1)).toEqual({ size: 2, error: true });
    expect(foldOf).toEqual([null, null, 1, 1, null, null]);
    expect(shownRows(rows, () => false).map((row) => row.line.n)).toEqual([1, 2, 6]);
  });

  it("finds words in plain text, colour codes aside, case aside", () => {
    const step: LogStep = {
      number: 3,
      name: "Run tests",
      status: "failed",
      startedAt: null,
      completedAt: null,
      cut: 0,
      lines: [{ n: 1, text: `${ESC}[31mFA${ESC}[39mIL fail` }, { n: 2, text: "a.b" }],
    };
    expect(hitsOf([step], "fail")).toEqual([
      { step: 3, index: 0, start: 0, end: 4 },
      { step: 3, index: 0, start: 5, end: 9 },
    ]);
    // What is typed is words, not a pattern.
    expect(hitsOf([step], ".")).toEqual([{ step: 3, index: 1, start: 1, end: 2 }]);
    expect(hitsOf([step], "  ")).toEqual([]);
  });

  it("reads the line an address names, as GitHub writes it", () => {
    expect(targetIn("#step:4:12")).toEqual({ step: 4, n: 12 });
    expect(targetIn("#step:4")).toBeNull();
    expect(targetIn("#line-12")).toBeNull();
    expect(chunksOf([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});
