// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import {
  WAIT_EVERY_MS,
  WAIT_FIRST_MS,
  WAIT_FOR_MS,
  WAIT_LATE_EVERY_MS,
  WAIT_SETTLE_MS,
  type Wait,
} from "../src/api/actions";
import { arrive } from "../src/api/client";
import { ResourceProvider, type Resource } from "../src/api/resource";
import type { FeatureDetail, RunEvent, RunSummary, Screenshot, ScreenshotLinks, TicketRuns, TicketView } from "../src/api/types";
import { navigate } from "../src/lib/router";
import { usageTotal } from "@autopilot/core/screens";
import { PATHS, isReady, routeFor } from "../src/routes";
import { screen as runScreen } from "../src/screens/run";
import { getRunEvents } from "../src/screens/run/api";
import { changesOf, clockText, linksFor, planOf, shotsOf, stateWords, stepsShown } from "../src/screens/run/derive";
import { REVIEWER_STEERS_NONE, RunView } from "../src/screens/run/Run";
import { RunPage } from "../src/screens/run/RunPage";
import {
  NOT_FOUND_YET_MS,
  POLL_MS,
  RETRY_MS,
  RUNS_REFRESH_MS,
  SCREENSHOT_LINKS_REFRESH_MS,
  type RunEventsState,
  type StopState,
  type TranscriptState,
} from "../src/screens/run/useRun";
import { MINUTE, NOW, SESSION, ago, resetBrowser, serve, shellData, signedIn, type Reply } from "./support";

/** Live run: one ticket's run as it goes. Every ticket, person and address is made up. */

afterEach(() => {
  cleanup();
  resetBrowser();
});

const RUN = "0123456789ab";
const KEY = "ENG-917";
const TITLE = "Replace the manifest's placeholder names";
const BRANCH = "autopilot/eng-917-replace-manifest-placeholders";
const PULL = "https://github.com/example-org/web/pull/15";

let seq = 0;
function step(over: Partial<RunEvent> = {}): RunEvent {
  seq += 1;
  return {
    v: 1,
    seq,
    ts: ago(3 * MINUTE),
    runId: RUN,
    phase: 3,
    kind: "run",
    title: "Ran pnpm test",
    doing: "Running the tests",
    ...over,
  };
}

function run(over: Partial<RunSummary> = {}): RunSummary {
  return {
    runId: RUN,
    kind: "run",
    ticketKey: KEY,
    ticketTitle: TITLE,
    ticketUrl: `https://example.com/linear/${KEY}`,
    repo: "web",
    state: "running",
    phase: 3,
    doing: "Running the tests",
    command: "pnpm test",
    filesChanged: 2,
    startedAt: new Date(NOW - 200_000).toISOString(),
    endedAt: null,
    pullUrl: null,
    branch: BRANCH,
    planning: false,
    stoppedBy: null,
    claude: { model: "claude-opus-5-5", effort: "max" },
    ...over,
  };
}

function ticketRuns(over: Partial<TicketRuns> = {}): TicketRuns {
  return {
    ticket: { key: KEY, title: TITLE, url: `https://example.com/linear/${KEY}` },
    current: run(),
    earlier: [],
    generatedAt: ago(0),
    ...over,
  };
}

const PLAN = [
  { text: "Find where the names are used", status: "done" as const },
  { text: "Put the app's names in the manifest", status: "active" as const },
  { text: "Run the tests", status: "todo" as const },
];

function liveSteps(): RunEvent[] {
  return [
    step({ phase: 0, title: "Cloned web", meta: "main at 1a2b3c4", doing: "Preparing the agent's copy" }),
    step({ kind: "plan", title: "Made a checklist of 3 steps", items: PLAN }),
    step({ kind: "note", title: "Claude", note: "The manifest still has the template's names." }),
    step({ kind: "edit", title: "Edited public/manifest.json", meta: "+2 −2", file: "public/manifest.json", add: 2, del: 2 }),
    step({ kind: "edit", title: "Edited index.html", meta: "+1 −1", file: "index.html", add: 1, del: 1 }),
    step({ kind: "edit", title: "Edited public/manifest.json", meta: "+1 −0", file: "public/manifest.json", add: 1, del: 0 }),
    step({ title: "Ran pnpm test", meta: "failed after 6.1 s", bad: true, code: "$ pnpm test\n1 failed" }),
  ];
}

function resource(data: TicketRuns | null, over: Partial<Resource<TicketRuns>> = {}): Resource<TicketRuns> {
  return { data, at: NOW, loading: false, error: null, reload: () => {}, ...over };
}

function eventsState(over: Partial<RunEventsState> = {}): RunEventsState {
  return { runId: RUN, events: liveSteps(), done: false, missing: null, at: NOW, error: null, ...over };
}

function stopState(over: Partial<StopState> = {}): StopState {
  return { now: { step: "idle" }, ask: vi.fn(), confirm: vi.fn(), cancel: vi.fn(), ...over };
}

function transcriptState(over: Partial<TranscriptState> = {}): TranscriptState {
  return { now: { step: "idle" }, get: vi.fn(), ...over };
}

function view(
  options: {
    data?: TicketRuns | null;
    runs?: Partial<Resource<TicketRuns>>;
    events?: Partial<RunEventsState>;
    stop?: Partial<StopState>;
    transcript?: Partial<TranscriptState>;
    screenshots?: Resource<ScreenshotLinks>;
  } = {},
) {
  return render(
    <RunView
      ticketKey={KEY}
      runs={resource(options.data === undefined ? ticketRuns() : options.data, options.runs)}
      events={eventsState(options.events)}
      stop={stopState(options.stop)}
      transcript={transcriptState(options.transcript)}
      screenshots={options.screenshots}
      now={NOW}
    />,
  );
}

/** The ticket as its feature page reads it, stopped: what Try again on the run's page goes by. */
function stoppedFeature(retry = true): FeatureDetail {
  return {
    key: KEY,
    title: TITLE,
    url: `https://example.com/linear/${KEY}`,
    status: "failed",
    state: "Todo",
    doneEarly: false,
    longThread: false,
    repos: [],
    thread: [],
    runs: [],
    questions: [],
    stopped: "The run stopped at its time limit. Claude's work so far is kept: trying again carries on from there.",
    account: "Claude Code was still working after 36.6 minutes.",
    can: { merge: [], mergeWait: null, answer: false, requestChanges: false, retry, drop: true },
    ages: { linear: ago(MINUTE), github: null, readiness: null },
    generatedAt: ago(MINUTE),
  };
}

const region = (name: string) => screen.getByRole("region", { name });
const headerMeta = () => document.querySelector(".ticket-top__meta") as HTMLElement;
/** The word that the ticket was sent, which a screen reader hears. The header's state is a status too. */
function sentWordIn(): HTMLElement {
  const word = screen.getByText(/^Sent to Autopilot/);
  expect(word.getAttribute("role")).toBe("status");
  return word;
}
const sentWord = () => sentWordIn().textContent;
const items = (within_: HTMLElement) => within(within_).getAllByRole("listitem").map((item) => item.textContent);

describe("a live run", () => {
  it("shows how it stands: its state and phase, its clock, and Stop run", () => {
    const { container } = view();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(TITLE);
    expect(screen.getByText("Working · Implement")).toBeTruthy();
    const ticket = screen.getByRole("link", { name: new RegExp(`^${KEY} in Linear`) });
    expect(ticket.getAttribute("href")).toBe(`https://example.com/linear/${KEY}`);
    expect(screen.getByRole("timer").textContent).toBe("3:20");
    expect(screen.getByRole("button", { name: "Stop run" })).toBeTruthy();
    expect(container.querySelector('[aria-current="step"]')?.textContent).toBe("Implement");
  });

  it("lays the header out as the design does: the ticket, repository and state over the title, the clock and Stop run on the right", () => {
    const { container } = view();
    const header = container.querySelector("header.ticket-top__header") as HTMLElement;
    const start = header.querySelector(".ticket-top__start") as HTMLElement;
    // Over the title, in this order: the ticket in Linear, the repository, how the run stands.
    expect([...start.children].map((child) => child.className)).toEqual(["ticket-top__meta", "page-title"]);
    expect([...headerMeta().children].map((child) => child.textContent)).toEqual([
      `${KEY} in Linear (opens in a new tab)`,
      "Web",
      "Working · Implement",
      "Data just now",
    ]);
    const end = header.querySelector(".ticket-top__end") as HTMLElement;
    expect(within(end).getByRole("timer")).toBeTruthy();
    expect(within(end).getByRole("button", { name: "Stop run" })).toBeTruthy();
    // Opened from no other page: the way back leads to Development, over the header.
    expect(screen.getByRole("link", { name: "Back to Development" }).querySelector("svg")).toBeTruthy();
  });

  it("streams what the agent does, newest at the bottom, with the now bar under it", () => {
    view();
    const activity = region("Live activity");
    const steps = within(activity).getByRole("list", { name: "Steps, oldest first" });
    const rows = within(steps).getAllByRole("listitem");
    expect(rows).toHaveLength(7);
    expect(rows[0]?.textContent).toContain("Cloned web");
    expect(rows[0]?.textContent).toContain("main at 1a2b3c4");
    expect(rows[2]?.textContent).toContain("The manifest still has the template's names.");
    // A step that went wrong says so in words, not by colour alone.
    expect(rows[6]?.textContent).toContain("Went wrong: Ran pnpm test");
    expect(rows[6]?.querySelector("code")?.textContent).toBe("$ pnpm test\n1 failed");
    // How long into the run each step came.
    expect(rows[0]?.querySelector("time")?.textContent).toBe("0:20");
    expect(within(activity).getByRole("status").textContent).toContain("Running the tests…");
    expect(within(activity).getByText("Live")).toBeTruthy();
  });

  it("tells a screen reader how the run stands as that changes: a phase, then how it ended", () => {
    const { rerender } = view();
    const state = screen.getByRole("status", { name: "How the run stands" });
    expect(state.getAttribute("aria-atomic")).toBe("true");
    expect(state.textContent).toBe("Working · Implement");
    const ended = [...liveSteps(), step({ kind: "end", title: "Could not finish", status: "failed", bad: true, doing: "" })];
    rerender(
      <RunView
        ticketKey={KEY}
        runs={resource(ticketRuns())}
        events={eventsState({ events: ended, done: true })}
        stop={stopState()}
        transcript={transcriptState()}
        now={NOW}
      />,
    );
    // The same region, so the change is read out; the now bar has gone with the run.
    expect(screen.getByRole("status", { name: "How the run stands" })).toBe(state);
    expect(state.textContent).toMatch(/^Failed/);
    expect(document.querySelector(".run-now")).toBeNull();
  });

  it("marks the stream LIVE in red by its title, says it streams, and puts the violet now bar at its foot", () => {
    view();
    const activity = region("Live activity");
    // The heading is still "Live activity" to a screen reader: the mark is for the eye.
    expect(within(activity).getByRole("heading", { name: "Live activity" })).toBeTruthy();
    const mark = activity.querySelector(".run-live") as HTMLElement;
    expect(mark.getAttribute("aria-hidden")).toBe("true");
    expect(mark.closest("h2")).toBeTruthy();
    expect(within(activity).getByText("Streaming from the worker · newest at the bottom")).toBeTruthy();
    // The now bar is the card's last part, below the steps.
    const now = activity.querySelector(".run-now") as HTMLElement;
    expect(now.getAttribute("role")).toBe("status");
    expect(now.textContent).toBe("Running the tests…");
    expect(activity.lastElementChild).toBe(now);
    // The step that went wrong has its words beside the title, as the design colours them red.
    const failed = activity.querySelector(".run-event[data-bad] .run-event__meta");
    expect(failed?.textContent).toBe("failed after 6.1 s");
  });

  it("shows the checklist as the run last wrote it, and the files it has changed", () => {
    view();
    const plan = region("Plan");
    expect(within(plan).getByText("1 of 3 done")).toBeTruthy();
    expect(items(plan)).toEqual([
      "Done: Find where the names are used",
      "In progress: Put the app's names in the manifest",
      "Not started: Run the tests",
    ]);
    const changes = region("Changes so far");
    expect(items(changes)).toEqual(["public/manifest.json+3 −2", "index.html+1 −1"]);
    expect(changes.querySelector(".run-changes__total")?.textContent).toBe("+4 −3");
    // Lines added in green, taken out in red: each count is marked for its colour.
    const signs = [...changes.querySelectorAll(".run-changes__total .run-count")].map((count) => [
      count.getAttribute("data-sign"),
      count.textContent,
    ]);
    expect(signs).toEqual([
      ["add", "+4"],
      ["del", "−3"],
    ]);
  });

  it("counts no lines yet once the steps are read and no file has changed, and nothing while they are not", () => {
    view({ events: { events: liveSteps().filter((event) => event.kind !== "edit") } });
    const changes = region("Changes so far");
    expect(changes.querySelector(".run-changes__total")?.textContent).toBe("+0 −0");
    expect(within(changes).getByText("No files changed yet.")).toBeTruthy();
    cleanup();
    view({ events: { events: [], at: null } });
    expect(region("Changes so far").querySelector(".run-changes__total")).toBeNull();
  });

  it("says what the run works from, and says what is not known yet", () => {
    view();
    const from = region("Working from");
    expect(from.textContent).toContain("Web");
    expect(within(from).getByText(BRANCH)).toBeTruthy();
    expect(within(from).getByText("Opus 5.5 · Max effort")).toBeTruthy();
    cleanup();
    // A run from before notes said its model, as for the repository and the branch.
    view({ data: ticketRuns({ current: run({ repo: null, branch: null, claude: null }) }) });
    expect(within(region("Working from")).getAllByText("Not known yet")).toHaveLength(3);
  });

  it("says what the run has used: from the ticket once it has ended, from its sessions' ends while it goes, nothing before", () => {
    const usage = {
      costUsd: 3.8440,
      costMissing: 0,
      tokens: { input: 2_060, output: 45_200, cacheRead: 2_731_300, cacheWrite: 104_460 },
      ms: 12 * MINUTE + 40_000,
      sessions: 2,
      by: [],
    };
    view({ data: ticketRuns({ current: run({ usage }) }) });
    let from = region("Working from");
    const used = within(from).getByText("Used").nextElementSibling as HTMLElement;
    expect(used.textContent).toContain("$3.84 at API prices · 2.9M tokens · Claude worked 13 min");
    expect(within(used).getByText("$3.84 at API prices").getAttribute("title")).toBe(
      "$3.8440 at API prices. Your Claude plan is a subscription, so this is what the same work would cost through the API.",
    );
    expect(within(used).getByText("2.9M tokens").getAttribute("title")).toBe(
      "2,883,020 tokens: 2,060 input, 45,200 output, 2,731,300 read from the cache, 104,460 written to the cache",
    );
    expect(within(used).getByText("Claude worked 13 min").getAttribute("title")).toBe("12 min 40 s");
    expect(used.textContent).toContain("Your Claude plan is a subscription, so this is what the same work would cost through the API.");
    expect(used.textContent).not.toMatch(/charg|bill/i);
    cleanup();
    // While it goes, from the sessions that have ended: the stream does not show those steps.
    const session = {
      company: "anthropic" as const,
      step: "work" as const,
      model: "claude-opus-5-5" as const,
      effort: "max" as const,
      costUsd: null,
      tokens: { input: 5, output: 500, cacheRead: 40_000, cacheWrite: 900 },
      turns: null,
      ms: 4 * MINUTE,
    };
    view({ events: { events: [...liveSteps(), step({ title: "Claude Code finished the work", used: session })] } });
    from = region("Working from");
    expect(within(from).getByText("Used").nextElementSibling?.textContent).toContain("41K tokens · Claude worked 4 min");
    expect(within(from).queryByText(/at API prices/)).toBeNull();
    expect(within(region("Live activity")).queryByText("Claude Code finished the work")).toBeNull();
    cleanup();
    // A run from before this was recorded, or one whose first session has not ended: nothing, never zero.
    view();
    expect(within(region("Working from")).queryByText("Used")).toBeNull();
  });

  it("shows what the run used by company and model, each with how it is paid, never one summed cost", () => {
    const usage = usageTotal([
      {
        company: "anthropic",
        step: "work",
        model: "claude-opus-5-5",
        effort: "max",
        costUsd: 3.42,
        tokens: { input: 1_840, output: 41_260, cacheRead: 2_318_400, cacheWrite: 96_310 },
        turns: 38,
        ms: 11 * MINUTE,
      },
      {
        company: "openai",
        step: "code_review",
        model: "gpt-5.6-sol",
        effort: "high",
        costUsd: 0.2577,
        tokens: { input: 16_466, output: 5_318, cacheRead: 31_744, cacheWrite: 0 },
        turns: 1,
        ms: 6_000,
      },
    ])!;
    view({ data: ticketRuns({ current: run({ usage }) }) });
    const used = within(region("Working from")).getByText("Used").nextElementSibling as HTMLElement;
    expect(used.textContent).toContain("Anthropic $3.42 at API prices · OpenAI $0.26 at list prices · 2.5M tokens · Claude worked 11 min");
    expect(within(used).getByText("OpenAI $0.26 at list prices").getAttribute("title")).toBe(
      "$0.2577 at list prices. Codex signs in with an API key, so OpenAI charges for each token. This is an estimate at its list prices.",
    );
    const rows = within(within(used).getByRole("list", { name: "By company and model" })).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Anthropic · Opus 5.5 · Max effort2.5M tokens · $3.42 at API prices · On a subscription",
      "OpenAI · gpt-5.6-sol · High effort54K tokens · $0.26 at list prices · Paid by the token",
    ]);
    expect(used.textContent).toContain("Your Claude plan is a subscription");
    expect(used.textContent).toContain("This is an estimate at its list prices.");
    expect(used.textContent).not.toMatch(/\$3\.68/);
  });

  it("says what a coding run read besides the code: the ticket, the answers in it, the repo's rules and Figma", () => {
    const told = (from: RunEvent["from"]) =>
      liveSteps().map((event) => (event.title === "Cloned web" ? { ...event, from } : event));
    view({ events: { events: told({ answers: 1, comments: 0, rules: "CLAUDE.md", figma: "not_ui" }) } });
    let from = region("Working from");
    const [ticket, rules, figma] = within(from).getAllByRole("listitem");
    // Counted from the description, which anyone may edit: not said to be the viewer's.
    expect(ticket?.textContent).toBe(
      `Ticket ${KEY} (opens in a new tab), 1 answer to Claude's questionsIts title and description. Comments are not read.`,
    );
    expect(within(ticket as HTMLElement).getByRole("link", { name: new RegExp(`^${KEY}`) }).getAttribute("href")).toBe(
      `https://example.com/linear/${KEY}`,
    );
    expect(rules?.textContent).toBe("Repo rules in CLAUDE.md");
    expect(figma?.textContent).toBe("No Figma needed: not a UI change");
    // The facts follow, without the ticket again.
    expect(within(from).queryByText("Ticket", { selector: "dt" })).toBeNull();
    expect(within(from).getByText("Kind", { selector: "dt" })).toBeTruthy();
    expect(within(from).getByText(BRANCH)).toBeTruthy();
    cleanup();

    // A run that adds to its pull request reads the changes asked for since; no rules file; a design it cannot open.
    view({ events: { events: told({ answers: 2, comments: 3, rules: null, figma: "unreachable" }) } });
    from = region("Working from");
    const items_ = within(from).getAllByRole("listitem");
    expect(items_[0]?.textContent).toBe(
      `Ticket ${KEY} (opens in a new tab), 3 comments asking for changes, 2 answers to Claude's questionsIts title and description, and the changes asked for on its pull request.`,
    );
    expect(items_[1]?.textContent).toBe("No repo rules: no CLAUDE.md file at the root");
    expect(items_[1]?.hasAttribute("data-quiet")).toBe(true);
    expect(items_[2]?.textContent).toBe("The ticket links a Figma design, but Figma is not available to this run, so it cannot open it");
    expect(items_[2]?.hasAttribute("data-bad")).toBe(true);
    cleanup();

    view({ events: { events: told({ answers: 0, comments: 0, rules: "CLAUDE.md", figma: "design" }) } });
    from = region("Working from");
    expect(within(from).getAllByRole("listitem")[0]?.textContent).toBe(
      `Ticket ${KEY} (opens in a new tab)Its title and description. Comments are not read.`,
    );
    expect(within(from).getByText("Figma: the design the ticket links")).toBeTruthy();
  });

  it("says plainly when it does not know what the run read, and leaves it out of a planning run", () => {
    // Steps read, the run still going, no clone yet.
    view({ events: { events: [] } });
    expect(within(region("Working from")).getByText("What the run reads shows once it has cloned the repository.")).toBeTruthy();
    cleanup();
    view({ events: { events: [], at: null } });
    expect(within(region("Working from")).getByText("Fetching what the run read.")).toBeTruthy();
    cleanup();
    // All its steps are in, and none said: a run from before runs reported it.
    view({ events: { done: true } });
    expect(within(region("Working from")).getByText("The run's steps do not say what it read.")).toBeTruthy();
    cleanup();
    // Still going, but cloned without saying, as a worker from before did: it never will.
    for (const events of [liveSteps(), liveSteps().filter((event) => event.phase === 0)]) {
      view({ events: { events } });
      expect(within(region("Working from")).getByText("The run's steps do not say what it read.")).toBeTruthy();
      cleanup();
    }
    view({ events: { events: [], missing: "no_log" } });
    expect(within(region("Working from")).getByText("What the run read is unavailable.")).toBeTruthy();
    cleanup();
    // A planning run reads several repositories: it names its ticket among the facts instead.
    view({ data: ticketRuns({ current: run({ planning: true, repo: null, branch: null }) }) });
    const from = region("Working from");
    expect(within(from).queryByRole("list")).toBeNull();
    expect(within(from).getByText("Ticket", { selector: "dt" })).toBeTruthy();
    expect(within(from).getByText(TITLE)).toBeTruthy();
  });

  it("says how old every region's data is, and keeps its steps when a refresh fails", () => {
    view({ events: { error: "The server could not be reached.", at: NOW - 30_000 } });
    // Working from shows what a coding run read from its steps too: it is as old as they are.
    for (const name of ["Live activity", "Plan", "Changes so far", "Working from"]) {
      expect(within(region(name)).getByText(/Data 30 s old · could not refresh/)).toBeTruthy();
    }
    expect(within(region("Live activity")).getAllByRole("listitem")).toHaveLength(7);
    // The header's state and phase come from the steps, so it gives the steps' age.
    expect(headerMeta().textContent).toContain("Data 30 s old · could not refresh");
    cleanup();
    // Until a page of steps has come, they come from the ticket's runs, and so does the age.
    view({ events: { events: [], at: null }, runs: { at: NOW - 10_000 } });
    expect(headerMeta().textContent).toContain("Data 10 s old");
  });

  it("says why a run has no steps to show", () => {
    const cases: [RunEventsState["missing"], RegExp][] = [
      ["starting", /The worker is starting/],
      ["no_log", /no record of this run's steps/],
      ["not_set_up", /cannot read the workers' logs yet/],
    ];
    for (const [missing, words] of cases) {
      view({ events: { events: [], missing } });
      expect(within(region("Live activity")).getByText(words)).toBeTruthy();
      cleanup();
    }
  });

  it("claims nothing about the checklist, the files or the phase when there is no record of the steps", () => {
    for (const missing of ["no_log", "not_set_up"] as const) {
      view({ data: ticketRuns({ current: run({ phase: 0 }) }), events: { events: [], missing, done: true } });
      expect(within(region("Plan")).getByText("Checklist unavailable.")).toBeTruthy();
      expect(within(region("Changes so far")).getByText("File changes unavailable.")).toBeTruthy();
      // Not Intake for want of a word: the phase is not known.
      expect(screen.getByText("The run's phase is not known.")).toBeTruthy();
      expect(screen.queryByRole("list", { name: /Run phases/ })).toBeNull();
      expect(screen.getByText("Working")).toBeTruthy();
      cleanup();
    }
    // A row whose events were read further on still gives its phase.
    view({ data: ticketRuns({ current: run({ phase: 4 }) }), events: { events: [], missing: "no_log", done: true } });
    expect(screen.getByText("Working · CI checks")).toBeTruthy();
  });

  it("says a region is empty only once the steps are read, and that the run did nothing only once they are all in", () => {
    view({ data: ticketRuns({ current: run({ phase: 0 }) }), events: { events: [], at: null } });
    expect(screen.getByText("Fetching the run's steps.")).toBeTruthy();
    expect(within(region("Plan")).getByText("Fetching the checklist.")).toBeTruthy();
    expect(within(region("Changes so far")).getByText("Fetching the file changes.")).toBeTruthy();
    expect(screen.getByText("Fetching the run's phase.")).toBeTruthy();
    cleanup();

    // Read to the end as it stands: a starting run has none yet, and is at its first phase.
    view({ data: ticketRuns({ current: run({ state: "starting", phase: 0 }) }), events: { events: [], missing: "starting" } });
    expect(within(region("Plan")).getByText("No checklist yet.")).toBeTruthy();
    expect(within(region("Changes so far")).getByText("No files changed yet.")).toBeTruthy();
    expect(screen.getByRole("list", { name: "Run phases: Intake, 1 of 7" })).toBeTruthy();
    cleanup();

    // Every step is in.
    const last = run({ state: "failed", endedAt: ago(MINUTE), phase: 0 });
    const end = step({ kind: "end", phase: 0, title: "Could not clone web", status: "failed", doing: "", ts: ago(MINUTE) });
    view({ data: ticketRuns({ current: null, earlier: [last] }), events: { events: [end], done: true } });
    expect(within(region("Plan")).getByText("The run wrote no checklist.")).toBeTruthy();
    expect(within(region("Changes")).getByText("The run changed no files.")).toBeTruthy();
  });

  it("says plainly when ECS cannot tell how the run stands: no Live mark, no clock, no Stop run", () => {
    view({ data: ticketRuns({ current: run({ state: "unknown" }) }) });
    expect(headerMeta().textContent).toContain("State unknown");
    expect(screen.getByText(/ECS did not say how this run's task stands/).getAttribute("role")).toBe("status");
    expect(screen.queryByRole("timer")).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop run" })).toBeNull();
    // Its steps still show, but not as live.
    const activity = region("Activity");
    expect(within(activity).queryByText("Live")).toBeNull();
    expect(activity.querySelector(".run-now")).toBeNull();
    expect(within(activity).queryByText(/Streaming from the worker/)).toBeNull();
    expect(within(activity).getAllByRole("listitem")).toHaveLength(7);
    expect(region("Changes").textContent).toContain("public/manifest.json");
  });
});

function ticketView(over: Partial<TicketView> = {}): TicketView {
  return {
    key: KEY,
    title: TITLE,
    description: "Use the app's own names in public/manifest.json.",
    url: `https://example.com/linear/${KEY}`,
    repo: "web",
    readiness: "ready",
    reason: "Has acceptance criteria",
    closed: false,
    labelled: false,
    generatedAt: new Date(NOW).toISOString(),
    ...over,
  };
}

const neverRun = () => ticketRuns({ current: null, earlier: [] });

describe("a ticket that has had no run", () => {
  async function settle() {
    for (let i = 0; i < 8; i++) await act(async () => {});
  }

  /** The run page against a stand-in server: the shell, the ticket as the Send sheet reads it, and its runs. */
  function page(routes: Record<string, Reply | Reply[]>) {
    vi.stubGlobal("scrollTo", vi.fn());
    signedIn();
    const calls = serve({
      "GET /api/shell": { status: 200, body: shellData() },
      [`GET /api/tickets/${KEY}`]: { status: 200, body: ticketView() },
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: neverRun() },
      // The repository's settings, which Start run waits for.
      "GET /api/repos/web/skills": { status: 200, body: { repo: "web", skills: [], generatedAt: new Date(NOW).toISOString() } },
      "POST /api/send": { status: 200, body: { ok: true, already: false } },
      ...routes,
    });
    render(
      <ResourceProvider>
        <RunPage params={{ ticket: KEY }} />
      </ResourceProvider>,
    );
    return { calls, reads: () => calls.filter((call) => call.url === `/api/tickets/${KEY}/runs`).length };
  }

  const headings = () => screen.getAllByRole("heading", { level: 1 }).map((heading) => heading.textContent);

  it("shows the Send sheet at the top, with the page's one heading, and nothing of a run", async () => {
    page({});
    await settle();
    expect(headings()).toEqual([`Send to Autopilot: ${TITLE}`]);
    expect(screen.getByRole("button", { name: "Start run" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "No run under way" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop run" })).toBeNull();
    expect(screen.queryByRole("region", { name: /activity/i })).toBeNull();
    expect(screen.queryByRole("timer")).toBeNull();
  });

  it("keeps the notice that the ticket's runs could not be refreshed above the sheet", () => {
    vi.stubGlobal("scrollTo", vi.fn());
    signedIn();
    serve({
      "GET /api/shell": { status: 200, body: shellData() },
      [`GET /api/tickets/${KEY}`]: { status: 200, body: ticketView() },
    });
    view({ data: neverRun(), runs: { error: "The server could not be reached." } });
    expect(screen.getByRole("alert").textContent).toContain("The ticket's runs could not be refreshed");
    expect(screen.getByRole("region", { name: /Send/ })).toBeTruthy();
  });

  it("says it was sent once Start run goes through, and reads the ticket's runs at once and then often", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { calls, reads } = page({});
    await settle();
    expect(reads()).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    await settle();
    expect(calls.filter((call) => call.url === "/api/send").map((call) => call.body)).toEqual([
      JSON.stringify({ ticket: KEY, model: "claude-opus-5-6", effort: "max" }),
    ]);
    expect(sentWord()).toBe("Sent to Autopilot. The run shows here once it starts.");
    expect(screen.queryByRole("button", { name: "Start run" })).toBeNull();
    // The sheet's heading gives way to the page's own: one still.
    expect(headings()).toEqual([TITLE]);
    // Where the run's state will stand it reads Starting, and the page says it is updating.
    expect(within(headerMeta()).getByRole("status").textContent).toBe("Starting");
    expect(headerMeta().textContent).toContain("Updating");
    // Read at once, twice more two seconds apart, then every five.
    expect(reads()).toBe(2);
    for (const [pause, read] of [
      [WAIT_FIRST_MS[0], 3],
      [WAIT_FIRST_MS[1], 4],
      [WAIT_EVERY_MS, 5],
      [WAIT_EVERY_MS, 6],
    ] as const) {
      await act(async () => vi.advanceTimersByTime(pause));
      await settle();
      expect(reads()).toBe(read);
    }
  });

  it("shows the run once it is there, in place of the word that it was sent", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { reads } = page({
      [`GET /api/tickets/${KEY}/runs`]: [
        { status: 200, body: neverRun() },
        { status: 200, body: neverRun() },
        { status: 200, body: ticketRuns({ current: run({ state: "starting", phase: 0 }) }) },
      ],
      [`GET /api/runs/${RUN}/events`]: { status: 200, body: { runId: RUN, events: [], next: "c1", done: false, missing: "starting" } },
      [`GET /api/runs/${RUN}/events?after=c1`]: { status: 200, body: { runId: RUN, events: [], next: "c1", done: false, missing: "starting" } },
    });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    await settle();
    expect(screen.getByText("Sent to Autopilot. The run shows here once it starts.")).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(WAIT_FIRST_MS[0]));
    await settle();
    expect(screen.queryByText(/Sent to Autopilot/)).toBeNull();
    expect(headerMeta().textContent).toContain("Starting");
    expect(screen.getByRole("region", { name: "Live activity" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop run" })).toBeTruthy();
    // The run shows. Everything is read once more a moment later, and then the ticket's runs
    // are read at the usual pace again.
    expect(headerMeta().textContent).not.toContain("Updating");
    const shownAt = reads();
    await act(async () => vi.advanceTimersByTime(WAIT_SETTLE_MS));
    await settle();
    expect(reads()).toBe(shownAt + 1);
    await act(async () => vi.advanceTimersByTime(WAIT_EVERY_MS));
    await settle();
    expect(reads()).toBe(shownAt + 1);
  });

  it("says the run has not started after 3 minutes, and points to Runners", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { reads } = page({});
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    await settle();
    await act(async () => vi.advanceTimersByTime(WAIT_FOR_MS));
    await settle();
    const late = sentWordIn();
    expect(late.textContent).toBe("Sent to Autopilot, but its run has not started after 3 minutes. See Runners for what the agents are doing.");
    if (isReady(PATHS.runners)) expect(within(late).getByRole("link", { name: "Runners" }).getAttribute("href")).toBe(PATHS.runners);
    else expect(within(late).queryByRole("link")).toBeNull();
    // The action is back, under the word that says so: the sheet, with Start run.
    expect(screen.getByRole("button", { name: "Start run" })).toBeTruthy();
    expect(headings()).toEqual([`Send to Autopilot: ${TITLE}`]);
    // From then on the ticket's runs are read at the usual pace, and the wait looks twice a minute.
    const lateAt = reads();
    await act(async () => vi.advanceTimersByTime(WAIT_EVERY_MS));
    await settle();
    expect(reads()).toBe(lateAt);
  });

  it("shows the run after all when it starts late, in place of the sheet", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const quiet = { status: 200, body: { runId: RUN, events: [], next: "c1", done: false, missing: "starting" } };
    const { reads } = page({
      [`GET /api/runs/${RUN}/events`]: quiet,
      [`GET /api/runs/${RUN}/events?after=c1`]: quiet,
    });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    await settle();
    await act(async () => vi.advanceTimersByTime(WAIT_FOR_MS));
    await settle();
    expect(screen.getByRole("button", { name: "Start run" })).toBeTruthy();
    // The next read finds the run: the wait is over, and the page shows the run.
    const stand = vi.mocked(globalThis.fetch).getMockImplementation()!;
    let found = 0;
    vi.mocked(globalThis.fetch).mockImplementation((input, init) => {
      if (String(input) !== `/api/tickets/${KEY}/runs`) return stand(input, init);
      found += 1;
      const now = ticketRuns({ current: run({ state: "starting", phase: 0 }) });
      return Promise.resolve(new Response(JSON.stringify(now), { status: 200 }));
    });
    expect(reads()).toBeGreaterThan(2);
    await act(async () => vi.advanceTimersByTime(WAIT_LATE_EVERY_MS));
    await settle();
    expect(found).toBeGreaterThan(0);
    expect(screen.queryByText(/Sent to Autopilot/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Start run" })).toBeNull();
    expect(screen.getByRole("button", { name: "Stop run" })).toBeTruthy();
  });

  it("shows the Send sheet to a ticket with runs before when Send opened the page, then waits for its new run", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    window.history.replaceState(null, "", `/run/${KEY}?send=1`);
    const old = run({ runId: "aaaa11112222", state: "failed", startedAt: ago(90 * MINUTE), endedAt: ago(80 * MINUTE) });
    const ended = run({ state: "done", startedAt: ago(5 * MINUTE), endedAt: ago(0), pullUrl: PULL });
    const quiet = { status: 200, body: { runId: RUN, events: [], next: "c1", done: false, missing: "starting" } };
    page({
      [`GET /api/tickets/${KEY}/runs`]: [
        { status: 200, body: ticketRuns({ current: null, earlier: [old] }) },
        { status: 200, body: ticketRuns({ current: null, earlier: [old] }) },
        { status: 200, body: ticketRuns({ current: run({ state: "starting", phase: 0 }), earlier: [old] }) },
        { status: 200, body: ticketRuns({ current: null, earlier: [ended, old] }) },
      ],
      [`GET /api/runs/${RUN}/events`]: quiet,
      [`GET /api/runs/${RUN}/events?after=c1`]: quiet,
    });
    await settle();
    expect(headings()).toEqual([`Send to Autopilot: ${TITLE}`]);
    expect(region("Earlier runs").textContent).toContain("Failed");

    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    await settle();
    expect(sentWord()).toBe("Sent to Autopilot. The run shows here once it starts.");
    expect(screen.queryByRole("button", { name: "Start run" })).toBeNull();
    expect(screen.queryByRole("region", { name: "No run under way" })).toBeNull();
    // A reload from here shows the page as it is, not the sheet again.
    expect(window.location.search).toBe("");
    // Where the last run's state stood, it reads Starting.
    expect(within(headerMeta()).getByRole("status").textContent).toBe("Starting");
    expect(headerMeta().textContent).not.toContain("Failed");

    await act(async () => vi.advanceTimersByTime(WAIT_FIRST_MS[0]));
    await settle();
    expect(screen.queryByText(/Sent to Autopilot/)).toBeNull();
    expect(screen.getByRole("button", { name: "Stop run" })).toBeTruthy();

    // The run ends: the page shows it, and neither the sheet nor the word that it was sent comes back.
    await act(async () => vi.advanceTimersByTime(RUNS_REFRESH_MS));
    await settle();
    expect(screen.getByRole("heading", { name: "Last run" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start run" })).toBeNull();
    expect(screen.queryByText(/Sent to Autopilot/)).toBeNull();
  });

  it("tries a ticket whose last run stopped again from here, with Claude's words, then waits for its new run", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const stopped = run({ runId: "aaaa11112222", state: "failed", startedAt: ago(47 * MINUTE), endedAt: ago(2 * MINUTE) });
    const quiet = { status: 200, body: { runId: RUN, events: [], next: "c1", done: false, missing: "starting" } };
    const { calls } = page({
      [`GET /api/tickets/${KEY}`]: { status: 200, body: ticketView({ labelled: true }) },
      [`GET /api/tickets/${KEY}/runs`]: [
        { status: 200, body: ticketRuns({ current: null, earlier: [stopped] }) },
        { status: 200, body: ticketRuns({ current: null, earlier: [stopped] }) },
        { status: 200, body: ticketRuns({ current: run({ state: "starting", phase: 0 }), earlier: [stopped] }) },
      ],
      [`GET /api/features/${KEY}`]: { status: 200, body: stoppedFeature() },
      [`POST /api/features/${KEY}/retry`]: { status: 200, body: { ok: true, restarted: true } },
      [`GET /api/runs/${RUN}/events`]: quiet,
      [`GET /api/runs/${RUN}/events?after=c1`]: quiet,
    });
    await settle();
    const idle = region("No run under way");
    expect(idle.textContent).toContain(
      "Stopped: The run stopped at its time limit. Claude's work so far is kept: trying again carries on from there.",
    );
    fireEvent.change(within(idle).getByRole("textbox"), { target: { value: "  Carry on with the contacts table.  " } });
    fireEvent.click(within(idle).getByRole("button", { name: "Try again" }));
    await settle();
    expect(sentWord()).toBe("Sent to Autopilot. The run shows here once it starts.");
    expect(screen.queryByRole("region", { name: "No run under way" })).toBeNull();
    const posts = calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => call.url)).toEqual([`/api/features/${KEY}/retry`]);
    expect(JSON.parse(String(posts[0]!.body))).toMatchObject({ text: "Carry on with the contacts table." });

    await act(async () => vi.advanceTimersByTime(WAIT_FIRST_MS[0]));
    await settle();
    expect(screen.queryByText(/Sent to Autopilot/)).toBeNull();
    expect(screen.getByRole("button", { name: "Stop run" })).toBeTruthy();
  });

  it("offers no Try again when the ticket may not be tried again, and still says why it stopped", async () => {
    const stopped = run({ runId: "aaaa11112222", state: "failed", startedAt: ago(47 * MINUTE), endedAt: ago(2 * MINUTE) });
    page({
      [`GET /api/tickets/${KEY}`]: { status: 200, body: ticketView({ labelled: true }) },
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: ticketRuns({ current: null, earlier: [stopped] }) },
      [`GET /api/features/${KEY}`]: { status: 200, body: stoppedFeature(false) },
    });
    await settle();
    const idle = region("No run under way");
    expect(idle.textContent).toContain("Stopped: The run stopped at its time limit.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // The rest is on the ticket's page: the worker's own account, and taking it off Autopilot.
    expect(within(idle).getByRole("link", { name: "See why it stopped" }).getAttribute("href")).toBe(`/features/${KEY}`);
  });

  it("waits for the run when Create and start opened the page, without the sheet", async () => {
    window.history.replaceState(null, "", `/run/${KEY}?sent=${NOW}`);
    page({ [`GET /api/tickets/${KEY}`]: { status: 200, body: ticketView({ labelled: true }) } });
    await settle();
    expect(sentWord()).toBe("Sent to Autopilot. The run shows here once it starts.");
    expect(screen.queryByRole("button", { name: "Watch the run" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Start run" })).toBeNull();
    expect(window.location.pathname + window.location.search).toBe(`/run/${KEY}`);
  });

  it("knows the run sent for from the ticket's earlier runs by when it was sent", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    window.history.replaceState(null, "", `/run/${KEY}?sent=${NOW}`);
    const old = run({ runId: "aaaa11112222", state: "failed", startedAt: ago(90 * MINUTE), endedAt: ago(80 * MINUTE) });
    // Started and ended between two reads: it is the new run all the same.
    const quick = run({ state: "done", startedAt: ago(-1 * MINUTE), endedAt: ago(-2 * MINUTE), pullUrl: PULL });
    const { reads } = page({
      [`GET /api/tickets/${KEY}`]: { status: 200, body: ticketView({ labelled: true }) },
      [`GET /api/tickets/${KEY}/runs`]: [
        { status: 200, body: ticketRuns({ current: null, earlier: [old] }) },
        { status: 200, body: ticketRuns({ current: null, earlier: [quick, old] }) },
      ],
    });
    await settle();
    expect(sentWord()).toBe("Sent to Autopilot. The run shows here once it starts.");
    expect(screen.queryByRole("region", { name: "No run under way" })).toBeNull();
    // The page was only now shown, and is reading: the wait's first look is that read, not another.
    expect(reads()).toBe(1);

    await act(async () => vi.advanceTimersByTime(WAIT_FIRST_MS[0]));
    await settle();
    expect(reads()).toBe(2);
    expect(screen.queryByText(/Sent to Autopilot/)).toBeNull();
    expect(screen.getByRole("heading", { name: "Last run" })).toBeTruthy();
  });

  it("lands a ticket that is with Autopilot already in the same place, from Watch the run", async () => {
    page({ [`GET /api/tickets/${KEY}`]: { status: 200, body: ticketView({ labelled: true }) } });
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Watch the run" }));
    await settle();
    expect(sentWord()).toBe("Sent to Autopilot. The run shows here once it starts.");
  });

  describe("a ticket Autopilot holds for the tickets that block it", () => {
    const HELD = {
      blockers: [{ key: "ENG-633", title: "Add the orders tables", url: "https://example.com/linear/ENG-633", waits: "merge" as const }],
      circle: null,
      turn: null,
      since: ago(40 * MINUTE),
    };
    const held = () => ticketRuns({ current: null, earlier: [], held: HELD });
    const quiet = { status: 200, body: { runId: RUN, events: [], next: "c1", done: false, missing: "starting" } };
    const state = () => within(headerMeta()).getByRole("status").textContent;

    /** It reads as held, as the ticket's page has it, and promises no run. */
    function readsHeld() {
      expect(state()).toBe("Held");
      expect(headerMeta().textContent).not.toContain("Starting");
      expect(headerMeta().textContent).not.toContain("Updating");
      expect(screen.queryByText(/Sent to Autopilot/)).toBeNull();
      const card = region("Waiting to start");
      expect(card.textContent).toContain("Waits for ENG-633 to merge.");
      expect(card.textContent).toContain("It starts by itself within a few minutes of the last one finishing.");
      // A block in Linear: not waited for from here, Linear left as it is.
      expect(within(card).getByRole("button", { name: "Don't wait for it" })).toBeTruthy();
      expect(card.textContent).toContain("Blocked in Linear");
      // Named in the sentence and in its row, each a link to its page.
      for (const link of within(card).getAllByRole("link", { name: "ENG-633" })) expect(link.getAttribute("href")).toBe("/features/ENG-633");
      expect(within(card).getByRole("button", { name: "Start anyway" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Start run" })).toBeNull();
    }

    it("says it is held right after a send that ended in a hold, and never that the run has not started", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const { reads } = page({
        [`GET /api/tickets/${KEY}/runs`]: [
          { status: 200, body: neverRun() },
          { status: 200, body: neverRun() },
          { status: 200, body: held() },
        ],
      });
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Start run" }));
      await settle();
      expect(state()).toBe("Starting");
      await act(async () => vi.advanceTimersByTime(WAIT_FIRST_MS[0]));
      await settle();
      readsHeld();
      expect(headings()).toEqual([TITLE]);
      // The wait is over: the runs are read at the usual pace, and three minutes on nothing says the run is late.
      const heldAt = reads();
      await act(async () => vi.advanceTimersByTime(WAIT_SETTLE_MS));
      await settle();
      await act(async () => vi.advanceTimersByTime(WAIT_EVERY_MS));
      await settle();
      expect(reads()).toBe(heldAt + 1);
      await act(async () => vi.advanceTimersByTime(WAIT_FOR_MS));
      await settle();
      readsHeld();
      expect(screen.queryByText(/has not started/)).toBeNull();
    });

    it("says it is held on opening the page of a ticket held for a while, and when Send opened it", async () => {
      window.history.replaceState(null, "", `/run/${KEY}?send=1`);
      page({ [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: held() } });
      await settle();
      readsHeld();
      expect(headings()).toEqual([TITLE]);
    });

    it("says it is held when it arrives from Create and start", async () => {
      window.history.replaceState(null, "", `/run/${KEY}?sent=${NOW}`);
      page({ [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: held() } });
      await settle();
      readsHeld();
    });

    it("goes on to the run by itself once the hold ends and the run starts", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      page({
        [`GET /api/tickets/${KEY}/runs`]: [
          { status: 200, body: held() },
          { status: 200, body: ticketRuns({ current: run({ state: "starting", phase: 0 }) }) },
        ],
        [`GET /api/runs/${RUN}/events`]: quiet,
        [`GET /api/runs/${RUN}/events?after=c1`]: quiet,
      });
      await settle();
      readsHeld();
      await act(async () => vi.advanceTimersByTime(RUNS_REFRESH_MS));
      await settle();
      expect(screen.queryByRole("region", { name: "Waiting to start" })).toBeNull();
      expect(state()).not.toBe("Held");
      expect(screen.getByRole("button", { name: "Stop run" })).toBeTruthy();
    });

    it("starts it anyway from here, then waits for its run as after a send", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      const { calls } = page({
        [`GET /api/tickets/${KEY}/runs`]: [
          { status: 200, body: held() },
          { status: 200, body: neverRun() },
          { status: 200, body: neverRun() },
          { status: 200, body: ticketRuns({ current: run({ state: "starting", phase: 0 }) }) },
        ],
        [`POST /api/features/${KEY}/start-anyway`]: { status: 200, body: { ok: true } },
        [`GET /api/runs/${RUN}/events`]: quiet,
        [`GET /api/runs/${RUN}/events?after=c1`]: quiet,
      });
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Start anyway" }));
      await settle();
      expect(calls.filter((call) => call.method === "POST").map((call) => call.url)).toEqual([`/api/features/${KEY}/start-anyway`]);
      expect(state()).toBe("Starting");
      expect(sentWord()).toBe("Sent to Autopilot. The run shows here once it starts.");
      expect(screen.queryByRole("region", { name: "Waiting to start" })).toBeNull();
      for (let i = 0; i < 3; i++) {
        await act(async () => vi.advanceTimersByTime(WAIT_FIRST_MS[0]));
        await settle();
      }
      expect(screen.getByRole("button", { name: "Stop run" })).toBeTruthy();
    });

    it("says why Start anyway did not go through", async () => {
      page({
        [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: held() },
        [`POST /api/features/${KEY}/start-anyway`]: { status: 409, body: { error: "Autopilot is paused" } },
      });
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Start anyway" }));
      await settle();
      expect(screen.getByRole("alert").textContent).toContain("Not started.");
      readsHeld();
    });
  });
});

describe("a ticket with no run under way", () => {
  it("shows its last run below, ended, with its clock standing at the run's length", () => {
    const last = run({
      state: "done",
      startedAt: ago(30 * MINUTE),
      endedAt: ago(18 * MINUTE),
      pullUrl: PULL,
    });
    const older = run({ runId: "aaaa11112222", state: "cancelled", stoppedBy: "sample-approver", startedAt: ago(2 * 24 * 60 * MINUTE), endedAt: null });
    const end = step({ kind: "end", phase: 5, title: "Opened a pull request", status: "done", ts: ago(18 * MINUTE), doing: "" });
    view({ data: ticketRuns({ current: null, earlier: [last, older] }), events: { events: [...liveSteps(), end], done: true } });
    expect(region("No run under way").textContent).toContain("Its last run is below.");
    // A ticket that has had a run is not offered the Send sheet.
    expect(screen.queryByRole("button", { name: "Start run" })).toBeNull();
    expect(screen.getAllByRole("heading", { level: 1 }).map((heading) => heading.textContent)).toEqual([TITLE]);
    expect(screen.getByRole("heading", { name: "Last run" })).toBeTruthy();
    expect(screen.getAllByText("Done").length).toBeGreaterThan(0);
    expect(screen.getByRole("timer").textContent).toBe("12:00");
    expect(screen.queryByRole("button", { name: "Stop run" })).toBeNull();
    // Over: no now bar, no Live mark, and the regions say what the run did, not what it does.
    const activity = region("Activity");
    expect(within(activity).queryByRole("status")).toBeNull();
    expect(within(activity).queryByText("Live")).toBeNull();
    expect(region("Changes").textContent).toContain("public/manifest.json");
    expect(within(region("Working from")).getByRole("link", { name: /Open the pull request/ }).getAttribute("href")).toBe(PULL);
    // The run shown is not listed again among the earlier ones.
    const earlier = region("Earlier runs");
    expect(within(earlier).getAllByRole("listitem")).toHaveLength(1);
    expect(earlier.textContent).toContain("Cancelled");
    expect(earlier.textContent).toContain("Stopped by sample-approver");
  });
});

describe("what a ticket with no run under way waits for, on its run page", () => {
  const settle = async () => {
    for (let i = 0; i < 8; i++) await act(async () => {});
  };
  const last = () => run({ state: "done", startedAt: ago(30 * MINUTE), endedAt: ago(18 * MINUTE), pullUrl: PULL });

  /** The run page of a ticket whose last run is over, with the ticket as its own page reads it. */
  async function idle(feature: Partial<FeatureDetail> | null, viewer?: "reviewer") {
    vi.stubGlobal("scrollTo", vi.fn());
    signedIn();
    const calls = serve(
      feature === null
        ? {}
        : {
            [`GET /api/features/${KEY}`]: {
              status: 200,
              body: { ...stoppedFeature(), status: "needs_you", stopped: null, account: null, ...feature, can: { ...stoppedFeature(false).can, drop: false, ...feature.can } },
            },
          },
    );
    view({ data: ticketRuns({ current: null, earlier: [last()], ...(viewer ? { viewer } : {}) }), events: { events: liveSteps(), done: true } });
    await settle();
    return calls;
  }
  const ticketPage = `/features/${KEY}`;

  it("shows what a run asked on the ticket, and leads to the ticket's page to answer it", async () => {
    await idle({ questions: ["Which columns should the export have?", "Should it include archived projects?"], can: { answer: true } as FeatureDetail["can"] });
    const card = region("Claude needs you");
    // On the violet ground of what waits for a person, as Home's Needs you.
    expect(card.getAttribute("data-tone")).toBe("tint");
    expect(card.textContent).toContain("The last run stopped to ask. Autopilot starts again once it has the answer.");
    expect(items(card)).toEqual(["Which columns should the export have?", "Should it include archived projects?"]);
    expect(within(card).getByRole("link", { name: "Answer" }).getAttribute("href")).toBe(ticketPage);
    // The answer is taken on the ticket's page, not here: one place for it.
    expect(within(card).queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("region", { name: "No run under way" })).toBeNull();
    // The last run still shows below.
    expect(screen.getByRole("heading", { name: "Last run" })).toBeTruthy();
  });

  it("sends the answer to Linear when the ticket has more comments than Autopilot reads", async () => {
    await idle({ longThread: true, questions: ["Which columns should the export have?"] });
    const card = region("Claude needs you");
    expect(card.textContent).toContain("This ticket has more comments than Autopilot reads");
    expect(within(card).getByRole("link", { name: /^answer in Linear/ }).getAttribute("href")).toBe(`https://example.com/linear/${KEY}`);
    expect(within(card).queryByRole("link", { name: "Answer" })).toBeNull();
  });

  it("says that the pull requests can be merged, and leads to the ticket's page to review and merge", async () => {
    await idle({
      can: {
        merge: [
          { repo: "example-org/web", number: 15, sha: "a".repeat(40) },
          { repo: "example-org/api", number: 7, sha: "b".repeat(40) },
        ],
      } as FeatureDetail["can"],
    });
    const card = region("Ready to merge");
    expect(card.getAttribute("data-tone")).toBe("tint");
    expect(card.textContent).toContain("web #15 and api #7 can be merged now.");
    const review = within(card).getByRole("link", { name: "Review and merge" });
    expect(review.getAttribute("href")).toBe(ticketPage);
    expect(review.getAttribute("data-variant")).toBe("primary");
    // Nothing is merged from the live view.
    expect(screen.queryByRole("button", { name: /Merge/ })).toBeNull();
  });

  it("says why the merge waits, and leads to the ticket's page to review", async () => {
    await idle({ can: { mergeWait: "web #15: its checks are still running." } as FeatureDetail["can"] });
    const card = region("No run under way");
    expect(card.textContent).toContain(`Nothing is running on ${KEY} now. The merge waits. web #15: its checks are still running.`);
    expect(within(card).getByRole("link", { name: "Review" }).getAttribute("href")).toBe(ticketPage);
  });

  it("says why the ticket stopped, with Try again, and leads to the ticket's page for the rest", async () => {
    await idle({ status: "failed", stopped: "The run stopped at its time limit.", can: { retry: true } as FeatureDetail["can"] });
    const card = region("No run under way");
    expect(card.textContent).toContain("Stopped: The run stopped at its time limit.");
    expect(within(card).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(within(card).getByRole("link", { name: "See why it stopped" }).getAttribute("href")).toBe(ticketPage);
  });

  it("says a conflict fix goes without a run, and leads to the ticket's page for its steps", async () => {
    await idle({
      status: "agent_working",
      conflicts: { state: "fixing", repo: "example-org/web", number: 15, line: "Fixing merge conflicts in #15", at: ago(MINUTE) },
    });
    const card = region("No run under way");
    expect(card.textContent).toContain("Fixing merge conflicts in #15. Autopilot does this without a run");
    expect(within(card).getByRole("link", { name: "See the steps" }).getAttribute("href")).toBe(ticketPage);
    // The last run is below, as it ended: nothing says a run is going.
    expect(screen.queryByRole("button", { name: "Stop run" })).toBeNull();
    expect(screen.queryByText("Live")).toBeNull();
  });

  it("says only that nothing is running when the ticket waits for nothing, or cannot be read", async () => {
    await idle({ status: "merged" });
    expect(region("No run under way").textContent).toContain(`Nothing is running on ${KEY} now. Its last run is below.`);
    expect(within(region("No run under way")).queryByRole("link")).toBeNull();
    cleanup();
    const calls = await idle(null);
    expect(calls.map((call) => call.url)).toContain(`/api/features/${KEY}`);
    expect(region("No run under way").textContent).toContain("Its last run is below.");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says that a session's question, or its plan, waits, and leads to the ticket's page for it", async () => {
    const asked = {
      v: 1,
      runId: RUN,
      askId: "a00000000000a",
      kind: "questions",
      askedAt: ago(3 * 60 * MINUTE),
      waitUntil: ago(60 * MINUTE),
      parkedAt: ago(60 * MINUTE),
      ticket: KEY,
      questions: [{ header: "First view", question: "What should the user see first?", multiSelect: false, options: [{ label: "The contacts" }, { label: "The schedule" }] }],
    };
    const runs = [{ runId: RUN, kind: "code", repo: "web", startedAt: ago(4 * 60 * MINUTE), endedAt: ago(60 * MINUTE), outcome: "stopped" }];
    await idle({ pending: asked as never, runs: runs as never, questions: ["What should the user see first?"], can: { answer: true } as FeatureDetail["can"] });
    const card = region("Claude needs you");
    expect(card.textContent).toContain("Claude asked, and waits for your answer.");
    expect(card.textContent).toContain("It is taken on the ticket's page, and at the end of the last run's stream below.");
    // The questions are the session's to show, with their choices: not listed here a second time.
    expect(within(card).queryByRole("listitem")).toBeNull();
    expect(within(card).getByRole("link", { name: "Answer" }).getAttribute("href")).toBe(ticketPage);
    cleanup();
    // An ask of a run the ticket does not have is not the ticket's: what Linear has stands.
    await idle({ pending: asked as never, questions: ["What should the user see first?"], can: { answer: true } as FeatureDetail["can"] });
    expect(items(region("Claude needs you"))).toEqual(["What should the user see first?"]);
  });

  it("offers one of the ticket's reviewers no Try again and no Answer, and says who steers", async () => {
    await idle({ status: "failed", stopped: "The run stopped at its time limit.", can: { retry: true } as FeatureDetail["can"] }, "reviewer");
    const card = region("No run under way");
    expect(card.textContent).toContain("Stopped: The run stopped at its time limit.");
    expect(within(card).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(card).queryByRole("textbox")).toBeNull();
    expect(screen.getByText(REVIEWER_STEERS_NONE)).toBeTruthy();
    cleanup();
    await idle({ questions: ["Which columns should the export have?"], can: { answer: true } as FeatureDetail["can"] }, "reviewer");
    const asks = region("Claude needs the ticket's person");
    expect(asks.textContent).toContain("Autopilot starts again once the ticket's person answers.");
    expect(within(asks).queryByRole("link", { name: "Answer" })).toBeNull();
    cleanup();
    // The ticket's person's page is as it was: Try again, and no caption.
    await idle({ status: "failed", stopped: "The run stopped at its time limit.", can: { retry: true } as FeatureDetail["can"] });
    expect(within(region("No run under way")).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByText(REVIEWER_STEERS_NONE)).toBeNull();
  });

  it("goes to the ticket's page in place of this one, so that Back leaves the ticket", async () => {
    window.history.replaceState({ from: "/" }, "", `/run/${KEY}`);
    const entries = window.history.length;
    await idle({ questions: ["Which columns should the export have?"], can: { answer: true } as FeatureDetail["can"] });
    fireEvent.click(screen.getByRole("link", { name: "Answer" }));
    expect(window.location.pathname).toBe(ticketPage);
    expect(window.history.length).toBe(entries);
    expect(window.history.state).toEqual({ from: "/" });
  });
});

describe("the top of the run page", () => {
  const switchOf = () => within(screen.getByRole("navigation", { name: `Pages of ${KEY}` }));
  const sides = () =>
    switchOf()
      .getAllByRole("link")
      .map((link) => [link.textContent, link.getAttribute("href"), link.getAttribute("aria-current")]);
  const BOTH = [
    ["Ticket", `/features/${KEY}`, null],
    ["Run", `/run/${KEY}`, "page"],
  ];

  it("has the way back and the switch to the ticket's page in every state", () => {
    // A run under way.
    view();
    expect(sides()).toEqual(BOTH);
    expect(screen.getByRole("link", { name: "Back to Development" }).getAttribute("href")).toBe("/development");
    cleanup();
    // The ticket's runs are still being read, and then could not be read.
    view({ data: null, runs: { at: null, loading: true } });
    expect(sides()).toEqual(BOTH);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(KEY);
    cleanup();
    view({ data: null, runs: { at: null, error: "Linear could not be reached." } });
    expect(sides()).toEqual(BOTH);
    expect(screen.getByRole("link", { name: "Back to Development" })).toBeTruthy();
    cleanup();
    // No run under way.
    view({ data: ticketRuns({ current: null, earlier: [run({ state: "done", endedAt: ago(MINUTE) })] }), events: { done: true } });
    expect(sides()).toEqual(BOTH);
  });

  it("stands over the Send sheet, whose heading stays the page's only one", () => {
    signedIn();
    serve({
      "GET /api/shell": { status: 200, body: shellData() },
      [`GET /api/tickets/${KEY}`]: { status: 200, body: ticketView() },
    });
    const { container } = view({ data: neverRun() });
    expect(sides()).toEqual(BOTH);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(container.querySelector("header.ticket-top__header")).toBeNull();
    // Over the sheet, in this order: the way back, then the switch.
    const top = container.querySelector(".ticket-top") as HTMLElement;
    expect([...top.children].map((child) => child.className)).toEqual(["ticket-top__back", "tabs ticket-top__switch"]);
    expect(top.compareDocumentPosition(container.querySelector(".send-sheet")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("says where the page was opened from, and goes back there", async () => {
    vi.stubGlobal("scrollTo", vi.fn());
    window.history.replaceState(null, "", "/");
    navigate(`/run/${KEY}`);
    view();
    const back = screen.getByRole("link", { name: "Back to Home" });
    expect(back.getAttribute("href")).toBe("/");
    expect(screen.queryByRole("link", { name: "Back to Development" })).toBeNull();
    const moved = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
    fireEvent.click(back);
    await moved;
    expect(window.location.pathname).toBe("/");
  });
});

describe("a run that has ended", () => {
  // As step 2 of the first real run ended: Claude Code was refused a new file, and pushed nothing.
  function refused(): RunEvent[] {
    return [
      step({ phase: 0, title: "Cloned app", meta: "main at dac8655", doing: "Preparing the agent's copy" }),
      step({ kind: "plan", title: "Made a checklist of 2 steps", items: [
        { text: "Write test file", status: "active" },
        { text: "Run jest, tsc, eslint", status: "todo" },
      ] }),
      step({ kind: "edit", title: "Could not write __tests__/utils/lastMessagePreview.test.ts", meta: "not allowed", bad: true }),
      step({ title: "Ran CI=true npx jest", meta: "running", code: "$ CI=true npx jest __tests__/utils" }),
      step({ title: "Ran CI=true npx jest", meta: "finished in 20 s" }),
      step({ title: "Saved the transcript", meta: "70 KB", doing: "Reporting the result" }),
      step({ kind: "end", title: "Ended without pushing anything", status: "needs_input", doing: "" }),
    ];
  }

  it("leaves nothing in progress: a command that ended says how, the checklist's step is not finished, the phase ended there", () => {
    const last = run({ state: "needs_input", startedAt: ago(10 * MINUTE), endedAt: ago(8 * MINUTE) });
    view({ data: ticketRuns({ current: last }), events: { events: refused(), done: true } });
    const activity = region("Activity");
    // One row for the command, where it started, saying how it ended, with the command.
    const command = within(activity).getAllByText("Ran CI=true npx jest");
    expect(command).toHaveLength(1);
    const row = command[0]!.closest("li")!;
    expect(row.textContent).toContain("finished in 20 s");
    expect(row.textContent).toContain("$ CI=true npx jest __tests__/utils");
    expect(activity.textContent).not.toContain("running");
    expect(activity.textContent).toContain("not allowed");
    // The step that was under way did not finish, and nothing breathes.
    const plan = region("Plan");
    expect(plan.textContent).not.toContain("In progress");
    expect(plan.textContent).toContain("Not finished: Write test file");
    expect(plan.querySelector('[data-status="active"]')).toBeNull();
    // Implement is where it ended: neither done nor under way.
    const phases = screen.getByRole("list", { name: "Run phases: Implement, 4 of 7, ended there" });
    expect([...phases.querySelectorAll("li")].map((phase) => phase.dataset.state)).toEqual([
      "done", "done", "done", "stopped", "todo", "todo", "todo",
    ]);
  });

  it("does not count the checks as done when the run was stopped while it waited for them, and lists a file a command wrote", () => {
    // As step 3 ended: the agent appended its tests with a shell command, then Stop came during the CI wait.
    const events = [
      step({ phase: 0, title: "Cloned app", meta: "main at dac8655", doing: "Preparing the agent's copy" }),
      step({ title: "Ran npm ci; cat >> __tests__/utils/joinCode.test.ts", meta: "running", code: "$ npm ci" }),
      step({ title: "Ran npm ci; cat >> __tests__/utils/joinCode.test.ts", meta: "finished in 8 min 23 s" }),
      step({ title: "Collected the change: 1 file", files: [{ file: "__tests__/utils/joinCode.test.ts", add: 44, del: 0 }], doing: "Checking the change" }),
      step({ title: "Opened pull request #236", doing: "" }),
      step({ phase: 4, title: "Waiting for the checks on the pull request", meta: "test.yml", doing: "Waiting for CI" }),
      step({ phase: 4, kind: "end", title: "Opened a pull request, then was stopped", status: "done", pr: PULL, doing: "" }),
    ];
    const last = run({ state: "done", phase: 4, pullUrl: PULL, stoppedBy: "local-viewer", startedAt: ago(10 * MINUTE), endedAt: ago(MINUTE) });
    view({ data: ticketRuns({ current: last }), events: { events, done: true } });
    const phases = screen.getByRole("list", { name: "Run phases: CI checks, 5 of 7, ended there" });
    expect([...phases.querySelectorAll("li")].map((phase) => phase.dataset.state)).toEqual([
      "done", "done", "done", "done", "stopped", "todo", "todo",
    ]);
    const changes = region("Changes");
    expect(changes.textContent).toContain("__tests__/utils/joinCode.test.ts");
    expect(changes.textContent).not.toContain("changed no files");
    expect(within(changes).getAllByText("+44")).toHaveLength(2);
    cleanup();
    // The run's own end says the stop cut it short, though the stop's note never reached the ticket.
    const cut = events.map((event) => (event.kind === "end" ? { ...event, cutShort: true } : event));
    view({ data: ticketRuns({ current: { ...last, stoppedBy: null } }), events: { events: cut, done: true } });
    expect(screen.getByRole("list", { name: "Run phases: CI checks, 5 of 7, ended there" })).toBeTruthy();
    cleanup();
    // A run that ended in the same place on its own finished its last phase.
    const finished = events.map((event) => (event.kind === "end" ? { ...event, title: "Opened a pull request" } : event));
    view({ data: ticketRuns({ current: { ...last, stoppedBy: null } }), events: { events: finished, done: true } });
    expect(screen.getByRole("list", { name: "Run phases: CI checks, 5 of 7, done" })).toBeTruthy();
  });

  it("counts a phase the run finished as done when the stop came only after its last step", () => {
    // Codex reviewed the pull request, then Stop came while the transcript was being saved.
    const events = [
      step({ phase: 0, title: "Cloned web", meta: "main at 1a2b3c4", doing: "Preparing the agent's copy" }),
      step({ phase: 4, title: "CI checks passed", meta: "3 checks", doing: "" }),
      step({ phase: 5, kind: "review", title: "Codex approved the change", verdict: "approved", round: 1, doing: "" }),
      step({ phase: 5, kind: "end", title: "Opened a pull request, then was stopped", status: "done", pr: PULL, cutShort: false, doing: "" }),
    ];
    const last = run({ state: "done", phase: 5, pullUrl: PULL, stoppedBy: "sample-approver", startedAt: ago(10 * MINUTE), endedAt: ago(MINUTE) });
    view({ data: ticketRuns({ current: last }), events: { events, done: true } });
    expect(screen.getByRole("list", { name: "Run phases: Code review, 6 of 7, done" })).toBeTruthy();
  });

  // As the re-run of step 2 ended: Claude Code wrote its one-step checklist, did the work and
  // reported it done without ticking it off; then it left the checks that failed on main alone.
  function rerun(): RunEvent[] {
    return [
      step({ phase: 0, title: "Cloned app", meta: "main at dac8655", doing: "Preparing the agent's copy" }),
      step({ phase: 3, kind: "plan", title: "Made a checklist of 1 step", items: [{ text: "Install deps, write test, run checks", status: "active" }] }),
      step({ phase: 3, kind: "edit", title: "Created __tests__/utils/lastMessagePreview.test.ts", file: "__tests__/utils/lastMessagePreview.test.ts", add: 82, del: 0, meta: "+82" }),
      step({ phase: 3, title: "Opened pull request #237", doing: "" }),
      step({ phase: 4, title: "CI checks failed", meta: "test", note: "test: failed", bad: true, doing: "" }),
      step({ phase: 4, title: "Claude Code is fixing the failed checks", meta: "fix 1 of 2", doing: "Claude Code is fixing the failed checks" }),
      step({ phase: 4, title: "The failed checks were not fixed", meta: "fix 1 of 2", note: "Claude Code did not fix them: none of the four failing suites touches the change.", bad: true, doing: "" }),
      step({ phase: 5, kind: "review", title: "Codex approved the change", verdict: "approved", round: 1, doing: "" }),
      step({ phase: 5, kind: "end", title: "Opened a pull request", status: "done", pr: PULL, cutShort: false, doing: "" }),
    ];
  }

  it("counts what a finished checklist left open as done, and says the failed checks were left as they were", () => {
    const last = run({ state: "done", phase: 5, pullUrl: PULL, startedAt: ago(10 * MINUTE), endedAt: ago(MINUTE) });
    view({ data: ticketRuns({ current: last }), events: { events: rerun(), done: true } });
    const plan = region("Plan");
    expect(within(plan).getByText("1 of 1 done")).toBeTruthy();
    expect(plan.textContent).not.toContain("Not finished");
    expect(plan.querySelector('[data-status="done"]')).not.toBeNull();
    const activity = region("Activity");
    expect(activity.textContent).toContain("The failed checks were not fixed");
    expect(activity.textContent).toContain("none of the four failing suites touches the change");
    cleanup();
    // Stopped while it waited for the checks: the work the checklist was kept for was finished.
    const stopped = rerun()
      .filter((event) => event.phase < 4 || event.title === "CI checks failed")
      .concat(step({ phase: 4, kind: "end", title: "Opened a pull request, then was stopped", status: "done", pr: PULL, cutShort: true, doing: "" }));
    view({ data: ticketRuns({ current: { ...last, phase: 4 } }), events: { events: stopped, done: true } });
    expect(within(region("Plan")).getByText("1 of 1 done")).toBeTruthy();
    cleanup();
    // Ended in the phase the checklist was written in, without finishing it: not finished.
    const failed = rerun()
      .filter((event) => event.phase < 4 && !event.title.startsWith("Opened"))
      .concat(step({ phase: 3, kind: "end", title: "Could not finish this run", status: "failed", bad: true, doing: "" }));
    view({ data: ticketRuns({ current: { ...last, state: "failed", phase: 3, pullUrl: null } }), events: { events: failed, done: true } });
    expect(within(region("Plan")).getByText("0 of 1 done")).toBeTruthy();
    expect(region("Plan").textContent).toContain("Not finished: Install deps, write test, run checks");
  });

  it("does not count the plan as done when the run stopped in Implement before it wrote a checklist", () => {
    const plan = [
      { text: "Look at a neighbouring test", status: "todo" as const },
      { text: "Create the test file", status: "todo" as const },
      { text: "Run the checks", status: "todo" as const },
    ];
    const events = [
      step({ phase: 0, title: "Cloned app", meta: "main at dac8655", doing: "Preparing the agent's copy" }),
      step({ phase: 2, kind: "plan", title: "The plan", items: plan }),
      step({ phase: 2, kind: "review", title: "Codex approved the plan", verdict: "approved", round: 1, doing: "" }),
      step({ phase: 3, title: "Started Claude Code", doing: "Claude Code is working on the ticket" }),
      step({ phase: 3, kind: "end", title: "The run was stopped", status: "cancelled", doing: "" }),
    ];
    const last = run({ state: "cancelled", phase: 3, pullUrl: null, startedAt: ago(10 * MINUTE), endedAt: ago(MINUTE) });
    view({ data: ticketRuns({ current: last }), events: { events, done: true } });
    const panel = region("Plan");
    expect(within(panel).getByText("0 of 3 done")).toBeTruthy();
    expect(panel.querySelector('[data-status="done"]')).toBeNull();
  });

  it("does not count a checklist kept while fixing the checks as done when the fix was not made", () => {
    const events = rerun().flatMap((event) =>
      event.title === "Claude Code is fixing the failed checks"
        ? [event, step({ phase: 4, kind: "plan", title: "Made a checklist of 1 step", items: [{ text: "Fix the failing suites", status: "active" }] })]
        : [event],
    );
    const last = run({ state: "done", phase: 5, pullUrl: PULL, startedAt: ago(10 * MINUTE), endedAt: ago(MINUTE) });
    view({ data: ticketRuns({ current: last }), events: { events, done: true } });
    const panel = region("Plan");
    expect(within(panel).getByText("0 of 1 done")).toBeTruthy();
    expect(panel.textContent).toContain("Not finished: Fix the failing suites");
  });
});

describe("Stop run", () => {
  it("asks first, with Keep running beside it", () => {
    const confirm = vi.fn();
    const cancel = vi.fn();
    view({ stop: { now: { step: "confirm" }, confirm, cancel } });
    const ask = screen.getByRole("group", { name: "Stop this run?" });
    expect(document.activeElement).toBe(within(ask).getByRole("button", { name: "Stop run" }));
    fireEvent.click(within(ask).getByRole("button", { name: "Keep running" }));
    expect(cancel).toHaveBeenCalledTimes(1);
    fireEvent.click(within(ask).getByRole("button", { name: "Stop run" }));
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("says what came of it", () => {
    view({ stop: { now: { step: "stopped", ticketTold: true } } });
    expect(screen.getByText("Stopping")).toBeTruthy();
    expect(screen.getByText(/Stop sent\. The worker is ending the run/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop run" })).toBeNull();
    cleanup();
    // Once the run has ended, the line says what was done, not what is going on.
    const stopped = run({ state: "cancelled", endedAt: ago(MINUTE), stoppedBy: "sample-approver" });
    view({ data: ticketRuns({ current: null, earlier: [stopped] }), stop: { now: { step: "stopped", ticketTold: true } } });
    expect(screen.getByText("You stopped this run.").getAttribute("role")).toBe("status");
    expect(screen.getByRole("status", { name: "How the run stands" }).textContent).toBe("Cancelled");
    cleanup();
    view({ stop: { now: { step: "failed", message: "ECS refused to stop the run's task, so the run goes on." } } });
    expect(screen.getByRole("alert").textContent).toContain("The run was not stopped: ECS refused");
    expect(screen.getByRole("button", { name: "Stop run" })).toBeTruthy();
    cleanup();
    view({ data: ticketRuns({ current: run({ stoppedBy: "sample-approver" }) }) });
    expect(screen.getByText("sample-approver stopped this run. The worker is ending it, and reports on the ticket what it had done.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop run" })).toBeNull();
  });

  it("stops the run through the server, and reads the ticket's runs again", async () => {
    signedIn();
    const calls = serve({
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: ticketRuns() },
      [`GET /api/runs/${RUN}/events`]: { status: 200, body: { runId: RUN, events: liveSteps(), next: "c1", done: false } },
      [`POST /api/runs/${RUN}/stop`]: [
        { status: 502, body: { error: "ECS refused to stop the task" } },
        { status: 200, body: { ok: true, ticketTold: false } },
      ],
    });
    render(
      <ResourceProvider>
        <RunPage params={{ ticket: KEY.toLowerCase() }} />
      </ResourceProvider>,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Stop run" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Stop this run?" })).getByRole("button", { name: "Stop run" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "The run was not stopped: ECS refused to stop the run's task, so the run goes on.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Stop run" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Stop this run?" })).getByRole("button", { name: "Stop run" }));
    expect(await screen.findByText(/Stop sent\. The ticket could not be told/)).toBeTruthy();
    const stops = calls.filter((call) => call.method === "POST");
    expect(stops.map((call) => [call.url, call.body])).toEqual([
      [`/api/runs/${RUN}/stop`, "{}"],
      [`/api/runs/${RUN}/stop`, "{}"],
    ]);
    await vi.waitFor(() =>
      expect(calls.filter((call) => call.url === `/api/tickets/${KEY}/runs`).length).toBeGreaterThanOrEqual(2),
    );
  });
});

describe("after Stop run, until the run has ended", () => {
  async function settle() {
    for (let i = 0; i < 8; i++) await act(async () => {});
  }

  /** The wait every screen shows after a stop is taken: see runStops. */
  const STOPPING: Wait = {
    about: KEY,
    kind: "stop",
    label: "Stopping",
    tone: "neutral",
    note: null,
    since: NOW,
    late: false,
    lateWords: "The run is still going, 3 minutes after it was stopped.",
  };

  function viewWith(stopping: Wait, onStopLate = () => {}, stop: Partial<StopState> = {}) {
    return render(
      <RunView
        ticketKey={KEY}
        runs={resource(ticketRuns())}
        events={eventsState()}
        stop={stopState(stop)}
        transcript={transcriptState()}
        stopping={stopping}
        onStopLate={onStopLate}
        updating={!stopping.late}
        now={NOW}
      />,
    );
  }

  it("reads Stopping where the state stood, for a stop taken on another screen too", () => {
    viewWith(STOPPING);
    expect(screen.getByRole("status", { name: "How the run stands" }).textContent).toBe("Stopping");
    expect(headerMeta().textContent).toContain("Updating");
    expect(screen.queryByRole("button", { name: "Stop run" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says so when the run is still going three minutes later, and offers Stop run again", () => {
    const dismissed = vi.fn();
    const ask = vi.fn();
    viewWith({ ...STOPPING, late: true }, dismissed, { now: { step: "stopped", ticketTold: true }, ask });
    // The state is the run's own again, and the page is no longer updating.
    expect(screen.getByRole("status", { name: "How the run stands" }).textContent).toBe("Working · Implement");
    expect(headerMeta().textContent).not.toContain("Updating");
    const late = screen.getByRole("alert");
    expect(late.textContent).toBe("The run is still going, 3 minutes after it was stopped. It can be stopped again.Dismiss");
    expect(screen.queryByText(/Stop sent/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop run" }));
    expect(ask).toHaveBeenCalledTimes(1);
    fireEvent.click(within(late).getByRole("button", { name: "Dismiss" }));
    expect(dismissed).toHaveBeenCalledTimes(1);
  });

  it("reads the ticket's runs again and again once the stop is taken, and shows how the run ended", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    signedIn();
    const stopped = run({ state: "cancelled", endedAt: ago(0), stoppedBy: "sample-approver" });
    const calls = serve({
      [`GET /api/tickets/${KEY}/runs`]: [
        { status: 200, body: ticketRuns() },
        { status: 200, body: ticketRuns({ current: run({ stoppedBy: "sample-approver" }) }) },
        { status: 200, body: ticketRuns({ current: run({ stoppedBy: "sample-approver" }) }) },
        { status: 200, body: ticketRuns({ current: null, earlier: [stopped] }) },
      ],
      [`GET /api/runs/${RUN}/events`]: { status: 200, body: { runId: RUN, events: liveSteps(), next: "c1", done: false } },
      [`GET /api/runs/${RUN}/events?after=c1`]: { status: 200, body: { runId: RUN, events: [], next: "c1", done: false } },
      [`POST /api/runs/${RUN}/stop`]: { status: 200, body: { ok: true, ticketTold: true } },
    });
    const reads = () => calls.filter((call) => call.url === `/api/tickets/${KEY}/runs`).length;
    render(
      <ResourceProvider>
        <RunPage params={{ ticket: KEY }} />
      </ResourceProvider>,
    );
    await settle();
    expect(reads()).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Stop run" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Stop this run?" })).getByRole("button", { name: "Stop run" }));
    await settle();
    // Taken: the page reads again by itself, says Stopping where the state stood, and that it is updating.
    expect(reads()).toBe(2);
    expect(screen.getByRole("status", { name: "How the run stands" }).textContent).toBe("Stopping");
    expect(headerMeta().textContent).toContain("Updating");
    expect(screen.queryByRole("button", { name: "Stop run" })).toBeNull();
    await act(async () => vi.advanceTimersByTime(WAIT_FIRST_MS[0]));
    await settle();
    expect(reads()).toBe(3);
    expect(screen.getByRole("status", { name: "How the run stands" }).textContent).toBe("Stopping");
    // The worker has ended the run: the wait is over, and the page shows how it ended.
    await act(async () => vi.advanceTimersByTime(WAIT_FIRST_MS[1]));
    await settle();
    expect(reads()).toBe(4);
    expect(screen.getByRole("status", { name: "How the run stands" }).textContent).toBe("Cancelled");
    expect(headerMeta().textContent).not.toContain("Updating");
    expect(screen.getByText("You stopped this run.")).toBeTruthy();
  });
});

describe("following a run", () => {
  async function settle() {
    for (let i = 0; i < 6; i++) await act(async () => {});
  }

  it("asks for the next steps every two seconds from where it stopped, keeps them through a failure, and stops at the end", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    signedIn();
    const [first, second] = [step({ title: "Cloned web", phase: 0 }), step({ title: "Read public/manifest.json", kind: "read" })];
    const end = step({ kind: "end", title: "Opened a pull request", status: "done", doing: "" });
    const calls = serve({
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: ticketRuns() },
      [`GET /api/runs/${RUN}/events`]: { status: 200, body: { runId: RUN, events: [first], next: "c1", done: false } },
      [`GET /api/runs/${RUN}/events?after=c1`]: [
        { status: 500 },
        // The same step again is shown once.
        { status: 200, body: { runId: RUN, events: [first, second], next: "c2", done: false } },
      ],
      [`GET /api/runs/${RUN}/events?after=c2`]: { status: 200, body: { runId: RUN, events: [end], next: null, done: true } },
    });
    const asked = () => calls.filter((call) => call.url.startsWith(`/api/runs/${RUN}/events`)).map((call) => call.url);
    render(
      <ResourceProvider>
        <RunPage params={{ ticket: KEY }} />
      </ResourceProvider>,
    );
    await settle();
    expect(asked()).toEqual([`/api/runs/${RUN}/events`]);
    expect(screen.getByText("Cloned web")).toBeTruthy();

    await act(async () => vi.advanceTimersByTime(POLL_MS));
    await settle();
    expect(asked()).toHaveLength(2);
    expect(screen.getByText("Cloned web")).toBeTruthy();
    expect(screen.getAllByText(/could not refresh/).length).toBeGreaterThan(0);

    await act(async () => vi.advanceTimersByTime(RETRY_MS[0]));
    await settle();
    expect(screen.getAllByText("Cloned web")).toHaveLength(1);
    expect(screen.getByText("Read public/manifest.json")).toBeTruthy();

    await act(async () => vi.advanceTimersByTime(POLL_MS));
    await settle();
    expect(asked()).toEqual([
      `/api/runs/${RUN}/events`,
      `/api/runs/${RUN}/events?after=c1`,
      `/api/runs/${RUN}/events?after=c1`,
      `/api/runs/${RUN}/events?after=c2`,
    ]);
    expect(screen.getAllByText("Opened a pull request").length).toBeGreaterThan(0);

    // Over: nothing more is asked, and the ticket's runs are read again for how it ended.
    await act(async () => vi.advanceTimersByTime(10 * POLL_MS));
    await settle();
    expect(asked()).toHaveLength(4);
    expect(calls.filter((call) => call.url === `/api/tickets/${KEY}/runs`).length).toBeGreaterThanOrEqual(2);
  });

  it("shows the run as it stood after a reload mid-run: every step once, the same phase and plan, the clock running on", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.stubGlobal("scrollTo", vi.fn());
    signedIn();
    const all = liveSteps();
    const [early, later] = [all.slice(0, 4), all.slice(4)];
    const calls = serve({
      "GET /api/session": { status: 200, body: SESSION },
      "GET /api/shell": { status: 200, body: shellData() },
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: ticketRuns() },
      [`GET /api/runs/${RUN}/events`]: [
        { status: 200, body: { runId: RUN, events: early, next: "c1", done: false } },
        // After the reload the page starts again from the first step, and gets them all.
        { status: 200, body: { runId: RUN, events: all, next: "c2", done: false } },
      ],
      [`GET /api/runs/${RUN}/events?after=c1`]: { status: 200, body: { runId: RUN, events: later, next: "c2", done: false } },
      [`GET /api/runs/${RUN}/events?after=c2`]: { status: 200, body: { runId: RUN, events: [], next: "c2", done: false } },
    });
    const asked = () => calls.filter((call) => call.url.startsWith(`/api/runs/${RUN}/events`)).map((call) => call.url);
    // The whole app, loaded at the address, the way main.tsx loads it: the session is read
    // from the browser, the router picks the screen from the address.
    const load = () => render(<App arrival={arrive()} />);
    const seen = () => ({
      steps: items(region("Live activity").querySelector(".run-events") as HTMLElement),
      phase: document.querySelector('[aria-current="step"]')?.textContent,
      state: screen.getByRole("status", { name: "How the run stands" }).textContent,
      plan: items(region("Plan")),
      changes: region("Changes so far").querySelector(".run-changes__total")?.textContent,
      now: region("Live activity").querySelector(".run-now")?.textContent,
      stop: screen.queryByRole("button", { name: "Stop run" }) !== null,
    });

    window.history.replaceState(null, "", `/run/${KEY}`);
    load();
    await settle();
    await act(async () => vi.advanceTimersByTime(POLL_MS));
    await settle();
    const before = seen();
    expect(before.steps).toHaveLength(7);
    const clockBefore = screen.getByRole("timer").textContent;

    // The reload: the page and everything it held go. The browser keeps the address and the
    // session, and loads the app again.
    cleanup();
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(window.location.pathname).toBe(`/run/${KEY}`);
    load();
    await settle();
    expect(seen()).toEqual(before);
    expect(new Set(seen().steps).size).toBe(7);
    // The clock counts from when the run started, not from the reload.
    const toSeconds = (text: string | null | undefined) => {
      const [minutes, seconds] = (text ?? "").split(":").map(Number);
      return (minutes ?? 0) * 60 + (seconds ?? 0);
    };
    expect(toSeconds(screen.getByRole("timer").textContent) - toSeconds(clockBefore)).toBeGreaterThanOrEqual(10);
    // Then it follows on from where the new page's first read ended.
    await act(async () => vi.advanceTimersByTime(POLL_MS));
    await settle();
    expect(asked()).toEqual([
      `/api/runs/${RUN}/events`,
      `/api/runs/${RUN}/events?after=c1`,
      `/api/runs/${RUN}/events`,
      `/api/runs/${RUN}/events?after=c2`,
    ]);
    expect(seen().steps).toHaveLength(7);
    // Both loads asked who is signed in, as a fresh page does.
    expect(calls.filter((call) => call.url === "/api/session")).toHaveLength(2);
  });

  it("keeps asking for a run launched a moment ago that the server cannot find yet, but not for a past one", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    signedIn();
    const nothing = { runId: RUN, events: [], next: null, done: true, missing: "no_log" };
    const calls = serve({
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: ticketRuns({ current: run({ state: "starting" }) }) },
      [`GET /api/runs/${RUN}/events`]: [
        { status: 200, body: nothing },
        { status: 200, body: { runId: RUN, events: [step({ title: "Cloned web", phase: 0 })], next: "c1", done: false } },
      ],
      [`GET /api/runs/${RUN}/events?after=c1`]: { status: 200, body: { runId: RUN, events: [], next: "c1", done: false } },
    });
    const asked = () => calls.filter((call) => call.url.startsWith(`/api/runs/${RUN}/events`)).map((call) => call.url);
    const { unmount } = render(
      <ResourceProvider>
        <RunPage params={{ ticket: KEY }} />
      </ResourceProvider>,
    );
    await settle();
    expect(screen.getByText(/The worker is starting/)).toBeTruthy();
    expect(screen.queryByText(/no record of this run's steps/)).toBeNull();

    await act(async () => vi.advanceTimersByTime(NOT_FOUND_YET_MS));
    await settle();
    expect(asked()).toEqual([`/api/runs/${RUN}/events`, `/api/runs/${RUN}/events`]);
    expect(screen.getByText("Cloned web")).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(POLL_MS));
    await settle();
    expect(asked().at(-1)).toBe(`/api/runs/${RUN}/events?after=c1`);
    unmount();

    // A run that is over and left no record is asked for once.
    const past = run({ state: "failed", endedAt: ago(5 * MINUTE) });
    const again = serve({
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: ticketRuns({ current: null, earlier: [past] }) },
      [`GET /api/runs/${RUN}/events`]: { status: 200, body: nothing },
    });
    render(
      <ResourceProvider>
        <RunPage params={{ ticket: KEY }} />
      </ResourceProvider>,
    );
    await settle();
    expect(screen.getByText(/no record of this run's steps/)).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(4 * NOT_FOUND_YET_MS));
    await settle();
    expect(again.filter((call) => call.url.startsWith(`/api/runs/${RUN}/events`))).toHaveLength(1);
  });

  it("asks again for a run that had no record while its state was not known, once ECS has it under way", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    signedIn();
    const calls = serve({
      [`GET /api/tickets/${KEY}/runs`]: [
        { status: 200, body: ticketRuns({ current: run({ state: "unknown", phase: 0 }) }) },
        { status: 200, body: ticketRuns({ current: run({ state: "running", phase: 0 }) }) },
      ],
      [`GET /api/runs/${RUN}/events`]: [
        { status: 200, body: { runId: RUN, events: [], next: null, done: true, missing: "no_log" } },
        { status: 200, body: { runId: RUN, events: [step({ title: "Cloned web", phase: 0 })], next: "c1", done: false } },
      ],
      [`GET /api/runs/${RUN}/events?after=c1`]: { status: 200, body: { runId: RUN, events: [], next: "c1", done: false } },
    });
    const asked = () => calls.filter((call) => call.url.startsWith(`/api/runs/${RUN}/events`)).map((call) => call.url);
    render(
      <ResourceProvider>
        <RunPage params={{ ticket: KEY }} />
      </ResourceProvider>,
    );
    await settle();
    await act(async () => vi.advanceTimersByTime(POLL_MS));
    await settle();
    expect(asked().slice(0, 2)).toEqual([`/api/runs/${RUN}/events`, `/api/runs/${RUN}/events`]);
    expect(screen.getByText("Cloned web")).toBeTruthy();
    expect(screen.getByText("Working · Intake")).toBeTruthy();
  });

  it("says plainly when the ticket's runs cannot be had, and asks again on Try again", async () => {
    signedIn();
    const calls = serve({
      [`GET /api/tickets/${KEY}/runs`]: [
        { status: 404, body: { error: "no such ticket" } },
        { status: 502, body: { error: "upstream", connector: "Linear" } },
      ],
    });
    render(
      <ResourceProvider>
        <RunPage params={{ ticket: KEY }} />
      </ResourceProvider>,
    );
    expect((await screen.findByRole("alert")).textContent).toContain("Linear has no such ticket.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await vi.waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Linear could not be reached."));
    expect(calls).toHaveLength(2);
  });
});

describe("the transcript", () => {
  const saved = () => [...liveSteps(), step({ title: "Saved the transcript", meta: "184 KB", doing: "Reporting the result" })];

  it("is offered only once the run says it was saved, then as a link", () => {
    view();
    expect(screen.queryByRole("button", { name: "Get the transcript" })).toBeNull();
    cleanup();
    const get = vi.fn();
    view({ events: { events: saved() }, transcript: { get } });
    fireEvent.click(screen.getByRole("button", { name: "Get the transcript" }));
    expect(get).toHaveBeenCalledTimes(1);
    cleanup();
    view({
      events: { events: saved() },
      transcript: { now: { step: "ready", link: { url: "https://example.com/transcripts/run.jsonl", expiresAt: new Date(NOW + 60_000).toISOString() } } },
    });
    const link = screen.getByRole("link", { name: /Download the transcript/ });
    expect(link.getAttribute("href")).toBe("https://example.com/transcripts/run.jsonl");
    cleanup();
    view({
      events: { events: saved() },
      transcript: { now: { step: "ready", link: { url: "https://example.com/transcripts/run.jsonl", expiresAt: new Date(NOW - 1).toISOString() } } },
    });
    // A link that has run out is asked for again.
    expect(screen.getByRole("button", { name: "Get the transcript" })).toBeTruthy();
  });
});

describe("the screenshots", () => {
  const SHOTS: Screenshot[] = [
    { n: 1, page: "invite-landing", width: 375, imageWidth: 375, imageHeight: 1444, bytes: 20_663 },
    { n: 2, page: "invite-landing", width: 768, imageWidth: 768, imageHeight: 1024, bytes: 22_410 },
    { n: 3, page: "invite-landing", width: 1440, imageWidth: 1440, imageHeight: 900, bytes: 23_255 },
  ];
  const saved = (shots: Screenshot[] = SHOTS) => [
    ...liveSteps(),
    step({ title: `Saved ${shots.length} screenshots`, meta: "66 KB", shots, doing: "Checking the change" }),
  ];
  const BUCKET = "https://autopilot-bucket.s3.us-east-1.amazonaws.com";
  const url = (n: number, run = RUN) => `${BUCKET}/transcripts/screenshots/${run}/${n}.png?X-Amz-Signature=${n}`;
  const links = (over: Partial<Resource<ScreenshotLinks>> = {}, count = 3): Resource<ScreenshotLinks> => ({
    data: { urls: Array.from({ length: count }, (_, i) => url(i + 1)), expiresAt: new Date(NOW + 15 * MINUTE).toISOString() },
    at: NOW,
    loading: false,
    error: null,
    reload: vi.fn(),
    ...over,
  });

  it("shows a thumbnail of each, labelled with its page and width, that opens the whole picture in a new tab", () => {
    view({ events: { events: saved() }, screenshots: links() });
    const card = region("Screenshots");
    expect(within(card).getByText("3 pictures")).toBeTruthy();
    const opened = within(card).getAllByRole("link");
    expect(opened.map((link) => link.textContent)).toEqual([
      "invite-landing at 375 px (opens the whole picture in a new tab)",
      "invite-landing at 768 px (opens the whole picture in a new tab)",
      "invite-landing at 1440 px (opens the whole picture in a new tab)",
    ]);
    for (const [i, link] of opened.entries()) {
      expect(link.getAttribute("href")).toBe(url(i + 1));
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
      const picture = link.querySelector("img")!;
      expect(picture.getAttribute("src")).toBe(url(i + 1));
      // The label beside it names the picture: the picture itself says nothing more.
      expect(picture.getAttribute("alt")).toBe("");
    }
    // Under the stream, in the main column.
    expect(card.closest(".run-body__main")).not.toBeNull();
  });

  it("is not there before the run saved any, or for a page that cannot show them", () => {
    view({ screenshots: links() });
    expect(screen.queryByRole("region", { name: "Screenshots" })).toBeNull();
    cleanup();
    view({ events: { events: saved() } });
    expect(screen.queryByRole("region", { name: "Screenshots" })).toBeNull();
  });

  it("says when the pictures are on their way, did not load, or could not be had", () => {
    view({ events: { events: saved() }, screenshots: links({ data: null, at: null, loading: true }) });
    expect(within(region("Screenshots")).getAllByText("Getting the picture")).toHaveLength(3);
    expect(within(region("Screenshots")).queryAllByRole("link")).toEqual([]);
    cleanup();

    view({ events: { events: saved() }, screenshots: links() });
    const first = within(region("Screenshots")).getAllByRole("link")[0]!;
    fireEvent.error(first.querySelector("img")!);
    expect(within(first).getByText("The picture did not load")).toBeTruthy();
    expect(first.getAttribute("href")).toBe(url(1));
    cleanup();

    const reload = vi.fn();
    view({ events: { events: saved() }, screenshots: links({ data: null, at: null, error: "The request did not finish.", reload }) });
    expect(within(region("Screenshots")).getByText("The screenshots could not be loaded: The request did not finish.")).toBeTruthy();
    fireEvent.click(within(region("Screenshots")).getByRole("button", { name: "Try again" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("makes no link or picture of an address that is not https", () => {
    view({
      events: { events: saved(SHOTS.slice(0, 1)) },
      screenshots: links({ data: { urls: ["javascript:alert(1)"], expiresAt: new Date(NOW + MINUTE).toISOString() } }, 1),
    });
    const card = region("Screenshots");
    expect(within(card).queryAllByRole("link")).toEqual([]);
    expect(card.querySelector("img")).toBeNull();
    expect(within(card).getByText("No picture")).toBeTruthy();
  });

  it("asks for their addresses once the run says how many it saved, and again before they stop working", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    signedIn();
    const linksBody = (tag: string) => ({ urls: [1, 2, 3].map((n) => `${url(n)}&v=${tag}`), expiresAt: new Date(NOW + 15 * MINUTE).toISOString() });
    const calls = serve({
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: ticketRuns() },
      [`GET /api/runs/${RUN}/events`]: { status: 200, body: { runId: RUN, events: liveSteps(), next: "c1", done: false } },
      [`GET /api/runs/${RUN}/events?after=c1`]: { status: 200, body: { runId: RUN, events: saved().slice(-1), next: "c2", done: false } },
      [`GET /api/runs/${RUN}/events?after=c2`]: { status: 200, body: { runId: RUN, events: [], next: "c2", done: false } },
      [`GET /api/runs/${RUN}/screenshots?count=3`]: [
        { status: 200, body: linksBody("first") },
        { status: 200, body: linksBody("second") },
      ],
    });
    const asked = () => calls.filter((call) => call.url.includes("/screenshots")).map((call) => call.url);
    render(
      <ResourceProvider>
        <RunPage params={{ ticket: KEY }} />
      </ResourceProvider>,
    );
    for (let i = 0; i < 6; i++) await act(async () => {});
    expect(asked()).toEqual([]);
    expect(screen.queryByRole("region", { name: "Screenshots" })).toBeNull();

    await act(async () => vi.advanceTimersByTime(POLL_MS));
    for (let i = 0; i < 6; i++) await act(async () => {});
    expect(asked()).toEqual([`/api/runs/${RUN}/screenshots?count=3`]);
    expect(within(region("Screenshots")).getAllByRole("link")[0]!.getAttribute("href")).toContain("v=first");

    await act(async () => vi.advanceTimersByTime(SCREENSHOT_LINKS_REFRESH_MS + 10_000));
    for (let i = 0; i < 6; i++) await act(async () => {});
    expect(asked()).toHaveLength(2);
    expect(within(region("Screenshots")).getAllByRole("link")[0]!.getAttribute("href")).toContain("v=second");
    expect(SCREENSHOT_LINKS_REFRESH_MS).toBeLessThan(15 * MINUTE);
  });

  it("are read from the event that says they were saved", () => {
    expect(shotsOf(liveSteps())).toEqual([]);
    expect(shotsOf(saved())).toEqual(SHOTS);
  });

  it("ask for links up to the last picture's number: one whose upload failed leaves a gap", () => {
    expect(linksFor([])).toBe(0);
    expect(linksFor(SHOTS)).toBe(3);
    const gap = [SHOTS[1]!, SHOTS[2]!];
    expect(linksFor(gap)).toBe(3);
    view({ events: { events: saved(gap) }, screenshots: links({}, linksFor(gap)) });
    const opened = within(region("Screenshots")).getAllByRole("link");
    expect(opened.map((link) => link.getAttribute("href"))).toEqual([url(2), url(3)]);
  });
});

describe("what the screen reads from the steps", () => {
  it("sums each file's changes once, and says when a count is not known", () => {
    expect(changesOf(liveSteps())).toEqual({
      files: [
        { file: "public/manifest.json", add: 3, del: 2 },
        { file: "index.html", add: 1, del: 1 },
      ],
      add: 4,
      del: 3,
    });
    const unsure = changesOf([step({ kind: "edit", title: "Edited a.ts", file: "a.ts" }), step({ kind: "edit", title: "x", file: "b.ts", add: 1, del: 0 })]);
    expect(unsure.files[0]).toEqual({ file: "a.ts", add: null, del: null });
    expect([unsure.add, unsure.del]).toEqual([null, null]);
    // An edit that failed changed nothing.
    expect(changesOf([step({ kind: "edit", title: "Could not edit a.ts", file: "a.ts", bad: true })]).files).toEqual([]);
  });

  it("shows a slow command once: where it started, saying how it ended", () => {
    const started = step({ title: "Ran npx jest", meta: "running", code: "$ npx jest" });
    const between = step({ kind: "note", title: "Claude", note: "Waiting for the tests." });
    const ended = step({ title: "Ran npx jest", meta: "finished in 20 s", doing: "Write test file" });
    const shown = stepsShown([started, between, ended]);
    expect(shown.map((event) => [event.seq, event.title, event.meta, event.code, event.doing])).toEqual([
      [started.seq, "Ran npx jest", "finished in 20 s", "$ npx jest", "Write test file"],
      [between.seq, "Claude", undefined, undefined, "Running the tests"],
    ]);
    // A failure brings its output, one still going says so, and a quick one of the same name is a row of its own.
    const failing = step({ title: "Ran pnpm build", meta: "running", code: "$ pnpm build" });
    const quick = step({ title: "Ran pnpm build", meta: "1.2 s", code: "$ pnpm build" });
    const failed = step({ title: "Ran pnpm build", meta: "failed after 9 s", bad: true, code: "$ pnpm build\nerror" });
    const going = step({ title: "Ran pnpm dev", meta: "running", code: "$ pnpm dev" });
    expect(stepsShown([failing, quick, failed, going]).map((event) => [event.seq, event.meta, event.bad, event.code])).toEqual([
      [failing.seq, "failed after 9 s", true, "$ pnpm build\nerror"],
      [quick.seq, "1.2 s", undefined, "$ pnpm build"],
      [going.seq, "running", undefined, "$ pnpm dev"],
    ]);
    // A search that found nothing, a command cut off, and one refused: each ends its own row.
    const search = step({ kind: "search", title: "Searched with rg foo", meta: "running", code: "$ rg foo" });
    const none = step({ kind: "search", title: "Searched with rg foo", meta: "nothing found" });
    const cut = step({ title: "Ran npm ci", meta: "running", code: "$ npm ci" });
    const unfinished = step({ title: "Ran npm ci", meta: "did not finish" });
    const asked = step({ title: "Ran rm -rf build", meta: "running", code: "$ rm -rf build" });
    const refusal = step({ title: "Ran rm -rf build", meta: "not allowed", bad: true });
    expect(stepsShown([search, none, cut, unfinished, asked, refusal]).map((event) => [event.seq, event.meta])).toEqual([
      [search.seq, "nothing found"],
      [cut.seq, "did not finish"],
      [asked.seq, "not allowed"],
    ]);
    // A quick one that found nothing shows its command, so it ends no other row.
    const quickNone = step({ kind: "search", title: "Searched with rg foo", meta: "nothing found", code: "$ rg foo" });
    expect(stepsShown([search, quickNone])).toHaveLength(2);
  });

  it("joins a command's start and end by their id when two of the same name run at once and end out of order", () => {
    const a = step({ title: "Run the tests", meta: "running", code: "$ npm test -- a", call: "c1" });
    const b = step({ title: "Run the tests", meta: "running", code: "$ npm test -- b", call: "c2" });
    const bEnded = step({ title: "Run the tests", meta: "finished in 4.0 s", call: "c2" });
    const aFailed = step({ title: "Run the tests", meta: "failed after 9 s", bad: true, code: "$ npm test -- a\nFAIL a", call: "c1" });
    expect(stepsShown([a, b, bEnded, aFailed]).map((event) => [event.seq, event.meta, event.code])).toEqual([
      [a.seq, "failed after 9 s", "$ npm test -- a\nFAIL a"],
      [b.seq, "finished in 4.0 s", "$ npm test -- b"],
    ]);
    // An end whose id matches no start is a row of its own, and never ends another by its name.
    const stray = step({ title: "Run the tests", meta: "finished in 1.0 s", call: "c9" });
    expect(stepsShown([a, stray]).map((event) => event.meta)).toEqual(["running", "finished in 1.0 s"]);
  });

  it("shows a command Autopilot ran itself, such as the full test suite, as one row like Claude Code's", () => {
    const command = "$ npm test -- --ci --forceExit";
    const started = step({ title: "Ran the full test suite", meta: "running", code: command, call: "c900000001", worker: true });
    const claude = step({ title: "Ran npx jest", meta: "running", code: "$ npx jest", call: "c1" });
    const ended = step({
      title: "Ran the full test suite",
      meta: "failed after 2 min 41 s",
      bad: true,
      code: `${command}\nTests: 4 failed, 5249 passed, 5253 total`,
      call: "c900000001",
      worker: true,
    });
    expect(stepsShown([started, claude, ended]).map((event) => [event.seq, event.meta, event.bad, event.code])).toEqual([
      [started.seq, "failed after 2 min 41 s", true, `${command}\nTests: 4 failed, 5249 passed, 5253 total`],
      [claude.seq, "running", undefined, "$ npx jest"],
    ]);
  });

  it("takes the files from the collected change, a file a command wrote included, and adds what was edited since", () => {
    const edited = step({ kind: "edit", title: "Edited a.ts", file: "a.ts", add: 1, del: 0 });
    const collected = step({
      title: "Collected the change: 3 files",
      files: [{ file: "a.ts", add: 1, del: 0 }, { file: "written-by-a-command.ts", add: 40, del: 0 }, { file: "logo.png" }],
    });
    expect(changesOf([edited, collected])).toEqual({
      files: [
        { file: "a.ts", add: 1, del: 0 },
        { file: "written-by-a-command.ts", add: 40, del: 0 },
        { file: "logo.png", add: null, del: null },
      ],
      add: null,
      del: null,
    });
    // After it, a new file adds to the list; a file it counted has changed beyond its count.
    const fixed = step({ title: "Collected the change: 2 files", files: [{ file: "a.ts", add: 1, del: 0 }, { file: "written-by-a-command.ts", add: 40, del: 0 }] });
    const since = [
      step({ kind: "edit", title: "Edited b.ts", file: "b.ts", add: 2, del: 1 }),
      step({ kind: "edit", title: "Edited a.ts", file: "a.ts", add: 3, del: 0 }),
    ];
    expect(changesOf([edited, collected, fixed, ...since]).files).toEqual([
      { file: "a.ts", add: null, del: null },
      { file: "written-by-a-command.ts", add: 40, del: 0 },
      { file: "b.ts", add: 2, del: 1 },
    ]);
    // The last collection is the one that counts.
    expect(changesOf([edited, collected, fixed]).files.map((change) => change.file)).toEqual(["a.ts", "written-by-a-command.ts"]);
  });

  it("takes the checklist from the last plan, and tells the clock and the states in words", () => {
    const newer = [{ text: "One", status: "done" as const }];
    expect(planOf([step({ kind: "plan", title: "a", items: PLAN }), step({ kind: "plan", title: "b", items: newer })])).toEqual(newer);
    expect(planOf(liveSteps().filter((event) => event.kind !== "plan"))).toBeNull();
    expect([clockText(7_000), clockText(754_000), clockText(3_723_000)]).toEqual(["0:07", "12:34", "1:02:03"]);
    expect(stateWords("running", 4, false).label).toBe("Working · CI checks");
    expect(stateWords("running", 4, true).label).toBe("Stopping");
    // A session that waits on the person needs them, in the amber of needs input; once over, it does not.
    expect(stateWords("running", 2, false, true)).toEqual({ label: "Needs you", tone: "attention", pulse: false });
    expect(stateWords("starting", null, false, true).label).toBe("Needs you");
    expect(stateWords("running", 2, true, true).label).toBe("Stopping");
    expect(stateWords("done", 6, false, true).label).toBe(stateWords("done", 6, false).label);
    expect(stateWords("needs_input", 0, false)).toEqual({ label: "Needs input", tone: "attention", pulse: false });
    expect(stateWords("paused" as never, 0, false).label).toBe("paused");
  });

  it("leaves out a step that does not read, and another run's", async () => {
    signedIn();
    serve({
      [`GET /api/runs/${RUN}/events?after=c9`]: {
        status: 200,
        body: {
          runId: RUN,
          events: [step({ title: "Kept" }), { v: 1, seq: 0, title: "not a step" }, step({ runId: "bbbbbbbbbbbb", title: "Another run's" })],
          next: "c10",
          done: false,
          missing: "something new",
        },
      },
    });
    const page = await getRunEvents(RUN, "c9");
    expect(page.events.map((event) => event.title)).toEqual(["Kept"]);
    expect(page).toMatchObject({ next: "c10", done: false, missing: null });
  });
});

describe("the screen", () => {
  it("is built, and opens at /run/:ticket", () => {
    expect(runScreen.ready).toBe(true);
    expect(routeFor(`/run/${KEY}`)?.params).toEqual({ ticket: KEY });
  });
});
