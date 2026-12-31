// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "../src/api/client";
import { ResourceProvider } from "../src/api/resource";
import type {
  Ask,
  DiffFile,
  FeatureDetail,
  FeatureExplanations,
  FeatureFiles,
  FeatureRepoRow,
  FixExplanation,
  PendingAsk,
  PullExplanation,
} from "../src/api/types";
import { PATHS, isReady } from "../src/routes";
import { screen as featureScreen } from "../src/screens/feature";
import { FeaturePage, autoMergeWords } from "../src/screens/feature/FeaturePage";
import { failedWords } from "../src/screens/feature/FixExplained";
import { Runs } from "../src/screens/feature/parts";
import { PARKED_WORDS } from "../src/screens/run/Session";
import { AlertsContext, type AlertsHere } from "../src/shell/alerts";
import {
  WAIT_EVERY_MS,
  WAIT_FIRST_MS,
  WAIT_FOR_MS,
  WAIT_LATE_EVERY_MS,
  WAIT_SETTLE_MS,
} from "../src/api/actions";
import { usageTotal, type PullFindings, type SessionUsage, type ShownFinding, type UsageTotal } from "@autopilot/core/screens";
import { DAY, HOUR, MINUTE, NOW, ago, held, resetBrowser, serve, signedIn, type Reply } from "./support";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  resetBrowser();
  vi.unstubAllGlobals();
});

const BACKEND_SHA = "a".repeat(40);
const MOBILE_SHA = "b".repeat(40);

function repo(over: Partial<FeatureRepoRow> & Pick<FeatureRepoRow, "repo">): FeatureRepoRow {
  const name = over.repo === "backend" ? "example-org/backend" : "example-org/mobile";
  const number = over.repo === "backend" ? 12 : 40;
  return {
    prefix: over.repo === "backend" ? "[BE]" : "[FE-RN]",
    stage: "ready_to_merge",
    pull: {
      repo: name,
      number,
      url: `https://example.com/pull/${number}`,
      state: "open",
      title: "ENG-310 sections",
      draft: false,
      branch: "autopilot/eng-310-sections",
      headSha: over.repo === "backend" ? BACKEND_SHA : MOBILE_SHA,
      files: over.repo === "backend" ? 6 : 9,
      additions: 120,
      deletions: 14,
      mergeable: true,
    },
    checks: "passed",
    checksStale: false,
    checksNote: "2 of 2 passed",
    review: "approved",
    reviewBy: "codex",
    deploy: over.repo === "backend" ? "Deploys on merge" : null,
    evidence: {
      checksStale: false,
      summary: "A new endpoint returns the sections.",
      ran: "go test ./...: ok",
      checks: [{ name: "test", state: "passed", url: "https://example.com/runs/1" }],
      screens: over.repo === "backend" ? [] : [{ label: "After", url: "https://example.com/after.png" }],
      codex: { verdict: "approve", text: "Matches the plan.", at: ago(HOUR) },
      notDone: over.repo === "backend" ? ["Offline caching, as asked."] : [],
    },
    ...over,
  };
}

function detail(over: Partial<FeatureDetail> = {}): FeatureDetail {
  return {
    key: "ENG-310",
    title: "Dashboard: load Project Hub sections from API",
    url: "https://example.com/linear/ENG-310",
    status: "needs_you",
    state: "In Review",
    doneEarly: false,
    longThread: false,
    repos: [repo({ repo: "backend" }), repo({ repo: "mobile" })],
    thread: [
      {
        id: "c1",
        kind: "question",
        who: { kind: "agent", name: "Claude", avatarUrl: null },
        text: "Claude needs answers to go on.",
        items: ["Should sections be cached?", "Is the order fixed?"],
        at: ago(3 * HOUR),
      },
      {
        id: "c2",
        kind: "answer",
        who: { kind: "person", name: "sample-approver", avatarUrl: null },
        text: "No caching. The API sets the order.",
        items: [],
        at: ago(2 * HOUR),
      },
    ],
    runs: [
      { runId: "r2", kind: "code", repo: "mobile", startedAt: ago(HOUR), endedAt: ago(HOUR - 24 * MINUTE), outcome: "pull_request" },
      { runId: "r1", kind: "plan", repo: null, startedAt: ago(2 * HOUR), endedAt: ago(2 * HOUR - 5 * MINUTE), outcome: "planned" },
    ],
    questions: [],
    stopped: null,
    can: {
      merge: [
        { repo: "example-org/backend", number: 12, sha: BACKEND_SHA },
        { repo: "example-org/mobile", number: 40, sha: MOBILE_SHA },
      ],
      mergeWait: null,
      answer: false,
      requestChanges: true,
    },
    // Each region's data is as old as the oldest read behind it; the page, as the oldest of all.
    ages: { linear: ago(10_000), github: ago(40_000), readiness: ago(5 * MINUTE) },
    generatedAt: ago(5 * MINUTE),
    ...over,
  };
}

function diffFile(over: Partial<DiffFile> & Pick<DiffFile, "path">): DiffFile {
  return { from: null, status: "modified", additions: 0, deletions: 0, binary: false, hunks: [], ...over };
}

/** A long file: more lines than the card shows unfolded. */
const LONG = Array.from({ length: 450 }, (_, i) => `+  "section-${i}",`);

/** What ENG-310's two pull requests change, file by file. */
function files(over: Partial<FeatureFiles> = {}, heads: { backend?: string; mobile?: string } = {}): FeatureFiles {
  return {
    key: "ENG-310",
    title: "Dashboard: load Project Hub sections from API",
    pulls: [
      {
        repo: "backend",
        pull: { repo: "example-org/backend", number: 12, url: "https://example.com/pull/12", state: "open" },
        headSha: heads.backend ?? BACKEND_SHA,
        files: 5,
        additions: 4,
        deletions: 3,
        changed: [
          diffFile({
            path: "api/internal/handlers/sections.go",
            status: "added",
            additions: 3,
            hunks: [{ header: "@@ -0,0 +1,3 @@", oldStart: 0, newStart: 1, lines: ["+package handlers", "+", "+func Sections() {}"] }],
          }),
          diffFile({
            path: "api/internal/handlers/routes.go",
            additions: 1,
            deletions: 1,
            hunks: [
              {
                header: "@@ -4,3 +4,3 @@ func Routes()",
                oldStart: 4,
                newStart: 4,
                lines: [" r := chi.NewRouter()", '-r.Get("/old", Old)', '+r.Get("/sections", Sections)', " return r"],
              },
            ],
          }),
          diffFile({
            path: "api/old.go",
            status: "deleted",
            deletions: 2,
            hunks: [{ header: "@@ -1,2 +0,0 @@", oldStart: 1, newStart: 0, lines: ["-package api", "-// Old", "\\ No newline at end of file"] }],
          }),
          diffFile({ path: "api/big.sql", additions: 90_000, hunks: null }),
          diffFile({ path: "docs/sections.png", status: "added", binary: true }),
        ],
        tooLarge: true,
      },
      {
        repo: "mobile",
        pull: { repo: "example-org/mobile", number: 40, url: "https://example.com/pull/40", state: "open" },
        headSha: heads.mobile ?? MOBILE_SHA,
        files: 2,
        additions: 450,
        deletions: 0,
        changed: [
          diffFile({ path: "app/home/Sections.tsx", from: "app/home/Old.tsx", status: "renamed" }),
          diffFile({
            path: "app/home/fixtures.json",
            status: "added",
            additions: 450,
            hunks: [{ header: "@@ -0,0 +1,450 @@", oldStart: 0, newStart: 1, lines: LONG }],
          }),
        ],
        tooLarge: false,
      },
    ],
    generatedAt: ago(MINUTE),
    ...over,
  };
}

const BACKEND_PULL = { repo: "example-org/backend", number: 12, url: "https://example.com/pull/12", state: "open" } as const;
const MOBILE_PULL = { repo: "example-org/mobile", number: 40, url: "https://example.com/pull/40", state: "open" } as const;

/** Where the explanation of one of ENG-310's pull requests stands: none asked for, unless `over` says otherwise. */
function explained(repo: "backend" | "mobile", over: Partial<PullExplanation> = {}): PullExplanation {
  return {
    repo,
    pull: repo === "backend" ? BACKEND_PULL : MOBILE_PULL,
    headSha: repo === "backend" ? BACKEND_SHA : MOBILE_SHA,
    state: "none",
    explanation: null,
    error: null,
    startedAt: null,
    ...over,
  };
}

function explanations(
  pulls: PullExplanation[] = [explained("backend"), explained("mobile")],
  over: Partial<FeatureExplanations> = {},
): FeatureExplanations {
  return { key: "ENG-310", pulls, canExplain: true, generatedAt: ago(MINUTE), ...over };
}

/** What Claude wrote about ENG-310's backend pull request, at its head commit. */
const WRITTEN: FixExplanation = {
  headSha: BACKEND_SHA,
  at: ago(5 * MINUTE),
  summary: "The dashboard now shows the sections the admin sets, not a fixed list.",
  problem: "The dashboard showed the same sections to everyone. Nothing could change them.",
  now: ["The app asks for the sections when the dashboard opens.", "They come in the order the admin set."],
  flow: "open the dashboard → ask for the sections → show them in order",
  files: [
    { path: "api/internal/handlers/sections.go", note: "The handler that returns the sections." },
    { path: "api/internal/handlers/routes.go", note: "Routes /sections to it, in place of /old." },
    { path: "api/gone.go", note: "A file no longer in the diff." },
  ],
  check: ["The order comes from the API: check the app does not sort them again."],
};

/** The explanations' key in `open`'s routes: what the page's own read serves with it. */
const EXPLAINED = "GET /api/features/ENG-310/explanations";

function open(routes: Record<string, Reply | Reply[]> = {}, body: FeatureDetail = detail()) {
  signedIn();
  // The explanations come with the page's own read: a test names them as their own route, and
  // each of its answers is the page's, with them in it. One that fails is the page without them.
  const { [EXPLAINED]: told, ...rest } = routes;
  const withThem = (reply: Reply): Reply =>
    typeof reply !== "object" || !("status" in reply) ? reply : reply.status === 200 ? { status: 200, body: { ...body, explanations: reply.body as FeatureExplanations } } : { status: 200, body: { ...body, explanations: null } };
  const page = told === undefined ? { status: 200, body: { ...body, explanations: explanations([]) } } : Array.isArray(told) ? told.map(withThem) : withThem(told);
  const calls = serve({
    "GET /api/features/ENG-310": page,
    "GET /api/features/ENG-310/files": { status: 200, body: files() },
    ...rest,
  });
  render(
    <ResourceProvider>
      <FeaturePage params={{ key: "ENG-310" }} />
    </ResourceProvider>,
  );
  return calls;
}

const title = () => screen.findByRole("heading", { level: 1, name: "Dashboard: load Project Hub sections from API" });

/** Lets the page's reads and renders finish, for tests whose clock is all fake (findBy waits on it). */
async function settle() {
  for (let i = 0; i < 8; i++) await act(async () => {});
}

/** The id of ENG-310's last run when it is a session that asked: run ids are 12 hex digits. */
const ASKED_RUN = "6c4d2f1e0a93";

/** What ENG-310's last run asked, and left for later when nobody answered in time. */
const ASKED: Ask = {
  askId: "a3f9c2e1b7d40",
  kind: "questions",
  questions: [
    {
      header: "Sections",
      question: "Should sections be cached?",
      options: [
        { label: "No caching (Recommended)", description: "Read them on every visit." },
        { label: "Cache for a day", description: "Fewer reads, but changes show late." },
      ],
    },
  ],
};

function waitingOn(over: Partial<PendingAsk> = {}): PendingAsk {
  return {
    ...ASKED,
    v: 1,
    runId: ASKED_RUN,
    askedAt: ago(3 * HOUR),
    waitUntil: ago(HOUR),
    parkedAt: ago(HOUR),
    ticket: "ENG-310",
    ...over,
  } as PendingAsk;
}

/** ENG-310 stopped with its session's question left for later: Linear has the questions too. */
const ASKING = detail({
  status: "blocked",
  questions: ["Should sections be cached?"],
  stopped: null,
  runs: [
    { runId: ASKED_RUN, kind: "code", repo: "mobile", startedAt: ago(4 * HOUR), endedAt: ago(HOUR), outcome: "stopped" },
    { runId: "r1", kind: "plan", repo: null, startedAt: ago(5 * HOUR), endedAt: ago(5 * HOUR - 5 * MINUTE), outcome: "planned" },
  ],
  pending: waitingOn(),
  can: { merge: [], mergeWait: null, answer: true, requestChanges: false, retry: false, drop: true },
});

/** ENG-310 after a run that ended with nothing pushed: it says why, and may be tried again. */
const STOPPED = detail({
  status: "blocked",
  stopped: "The run ended without pushing anything. It needs your input.",
  account: "Claude Code could not do this ticket.\n\nIt is a test on a Mac, which a run cannot do.",
  can: { merge: [], mergeWait: null, answer: false, requestChanges: false, retry: true, drop: true },
});

describe("Feature detail", () => {
  it("is built, and its address opens it", () => {
    expect(featureScreen.ready).toBe(true);
    expect(isReady(PATHS.feature)).toBe(true);
  });

  it("names the ticket, where it stands, and what can be done", async () => {
    open();
    await title();
    expect(screen.getByRole("link", { name: /ENG-310 in Linear/ }).getAttribute("href")).toBe(
      "https://example.com/linear/ENG-310",
    );
    expect(screen.getByText("Needs you")).toBeTruthy();
    expect(screen.getByText("In Review")).toBeTruthy();
    expect(screen.queryByText(/Linear marks a ticket Done/)).toBeNull();
    expect(screen.getByRole("button", { name: "Merge feature · 2 PRs" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Request changes" })).toBeTruthy();
    expect(screen.getByRole("link", { name: /Development/ }).getAttribute("href")).toBe("/development");
  });

  it("has one row per repository: ticket, pull request, checks, Codex and production", async () => {
    open();
    await title();
    const rows = within(screen.getByRole("table", { name: "Repositories" })).getAllByRole("row").slice(1);
    expect(rows.map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent))).toEqual([
      [
        "backend",
        "ENG-310 [BE] (opens in a new tab)",
        "Open #12 · 6 filesautopilot/eng-310-sections",
        "Passed2 of 2 passed",
        "Approved",
        "Deploys on merge",
      ],
      [
        "mobile",
        "ENG-310 [FE-RN] (opens in a new tab)",
        "Open #40 · 9 filesautopilot/eng-310-sections",
        "Passed2 of 2 passed",
        "Approved",
        "Not known",
      ],
    ]);
  });

  it("names each row's repository by its own title prefix, and the ticket's key alone when it has none", async () => {
    // A team whose backend's prefix is [API], and whose mobile app has none.
    const bare = repo({ repo: "mobile" });
    delete bare.prefix;
    open({}, detail({ repos: [repo({ repo: "backend", prefix: "[API]" }), bare] }));
    await title();
    const rows = within(screen.getByRole("table", { name: "Repositories" })).getAllByRole("row").slice(1);
    expect(rows.map((row) => within(row).getAllByRole("cell")[1]?.textContent)).toEqual([
      "ENG-310 [API] (opens in a new tab)",
      "ENG-310 (opens in a new tab)",
    ]);
    // No prefix of the page's own: the backend is not [BE] here.
    expect(screen.getByRole("table", { name: "Repositories" }).textContent).not.toMatch(/\[BE\]|\[FE-RN\]|\[FE-web\]/);
  });

  it("shows the evidence: what changed, tests, screens only when there are some, Codex, not done", async () => {
    open();
    await title();
    const backend = screen.getByRole("region", { name: "Evidence for backend" });
    expect(backend.textContent).toContain("A new endpoint returns the sections.");
    expect(backend.textContent).toContain("go test ./...: ok");
    expect(backend.textContent).toContain("Matches the plan.");
    expect(backend.textContent).toContain("Offline caching, as asked.");
    expect(within(backend).queryByRole("heading", { name: "Screens" })).toBeNull();
    const mobile = screen.getByRole("region", { name: "Evidence for mobile" });
    // Pictures are links: the page shows pictures from nowhere else.
    expect(within(mobile).getByRole("link", { name: /After/ }).getAttribute("href")).toBe("https://example.com/after.png");
    expect(mobile.querySelector("img")).toBeNull();
    expect(mobile.textContent).toContain("Nothing is listed as not done.");
  });

  it("shows the thread oldest first, and the runs with how long they took", async () => {
    open();
    await title();
    const thread = screen.getByRole("region", { name: "Thread" });
    const entries = within(thread).getAllByRole("listitem").filter((item) => item.classList.contains("thread__entry"));
    expect(entries.map((entry) => entry.querySelector(".thread__head")?.firstChild?.textContent)).toEqual([
      "Claude asked",
      "sample-approver answered",
    ]);
    expect(within(entries[0]!).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Should sections be cached?",
      "Is the order fixed?",
    ]);
    // Nothing waits for an answer: there is no form.
    expect(within(thread).queryByRole("textbox")).toBeNull();
    const runs = within(screen.getByRole("region", { name: "Runs" })).getAllByRole("listitem");
    expect(runs.map((run) => run.textContent)).toEqual([
      "Mobile · implement24 min · opened a pull request",
      "Repository check5 min · planned",
    ]);
  });

  it("merges the feature after a second press, in the plan's order, and reads it again", async () => {
    const calls = open({
      "POST /api/features/ENG-310/merge": {
        status: 200,
        body: {
          merged: [
            { repo: "example-org/backend", number: 12 },
            { repo: "example-org/mobile", number: 40 },
          ],
          failed: null,
          untried: [],
          refused: null,
        },
      },
    });
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 2 PRs" }));
    expect(screen.getByText(/in this order: backend #12, then mobile #40/)).toBeTruthy();
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Merge now" }));
    expect(await screen.findByText("Merged backend #12 and mobile #40.")).toBeTruthy();
    expect(calls.find((call) => call.method === "POST")).toMatchObject({
      url: "/api/features/ENG-310/merge",
      body: JSON.stringify({
        pulls: [
          { repo: "example-org/backend", number: 12, sha: BACKEND_SHA },
          { repo: "example-org/mobile", number: 40, sha: MOBILE_SHA },
        ],
      }),
    });
    await waitFor(() => expect(calls.filter((call) => call.url === "/api/features/ENG-310")).toHaveLength(2));
  });

  it("draws the merge's confirm under the page's actions, above every card, and a second press on Merge closes it", async () => {
    open();
    await title();
    const merge = screen.getByRole("button", { name: "Merge feature · 2 PRs" }) as HTMLButtonElement;
    expect(merge.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(merge);
    const confirm = screen.getByRole("group", { name: "Merge feature" });
    expect(confirm.textContent).toContain(
      "Merge 2 pull requests in this order: backend #12, then mobile #40. Each is merged only if it is still the commit this page shows; a refusal stops the rest.",
    );
    // First in the page's body: before Repositories and every other card.
    const body = document.querySelector(".feature")!;
    expect(body.firstElementChild).toBe(confirm);
    expect(merge.disabled).toBe(false);
    expect(merge.getAttribute("aria-expanded")).toBe("true");
    // The other actions wait while it is open.
    expect((screen.getByRole("button", { name: "Request changes" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(merge);
    expect(screen.queryByRole("group", { name: "Merge feature" })).toBeNull();
    expect((screen.getByRole("button", { name: "Request changes" }) as HTMLButtonElement).disabled).toBe(false);

    // Request changes opens in the same place.
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    expect(body.firstElementChild?.textContent).toContain("Request changes");
    expect(merge.disabled).toBe(true);
  });

  it("reads Merged at once after a merge, and reads the ticket again until Linear has closed it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const none = { merge: [], mergeWait: null, answer: false, requestChanges: false };
    // GitHub has the pull requests as merged at once. Linear closes the ticket a few seconds later.
    const merged = detail({ status: "merged", state: "In Review", can: none });
    const closed = detail({ status: "merged", state: "Done", can: none });
    const calls = open({
      "GET /api/features/ENG-310": [
        { status: 200, body: detail() },
        { status: 200, body: merged },
        { status: 200, body: merged },
        { status: 200, body: closed },
      ],
      "POST /api/features/ENG-310/merge": {
        status: 200,
        body: { merged: [{ repo: "example-org/backend", number: 12 }, { repo: "example-org/mobile", number: 40 }], failed: null, untried: [], refused: null },
      },
    });
    const reads = () => calls.filter((call) => call.method === "GET" && call.url === "/api/features/ENG-310").length;
    const header = () => within(screen.getByRole("banner"));
    await settle();
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 2 PRs" }));
    fireEvent.click(screen.getByRole("button", { name: "Merge now" }));
    await settle();
    expect(screen.getByText("Merged backend #12 and mobile #40.")).toBeTruthy();
    // The page read again by itself. Linear still has the ticket as In Review: rather than a
    // merged pull request beside an open ticket, the header says what it waits for.
    expect(reads()).toBe(2);
    expect(header().getByRole("status").textContent).toBe("Merged");
    expect(header().getByText("Linear is closing the ticket")).toBeTruthy();
    expect(header().queryByText("In Review")).toBeNull();
    expect(header().getByText("Updating")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Merge feature/ })).toBeNull();
    await act(async () => vi.advanceTimersByTime(WAIT_FIRST_MS[0]));
    await settle();
    expect(reads()).toBe(3);
    expect(header().getByText("Linear is closing the ticket")).toBeTruthy();
    // Linear has closed it: the header is the ticket's own again.
    await act(async () => vi.advanceTimersByTime(WAIT_FIRST_MS[1]));
    await settle();
    expect(reads()).toBe(4);
    expect(header().queryByRole("status")).toBeNull();
    expect(header().getByText("Merged")).toBeTruthy();
    expect(header().getByText("Done")).toBeTruthy();
    expect(header().queryByText("Updating")).toBeNull();
  });

  it("waits for nothing after a merge that merged nothing, or when Linear has the ticket as Done already", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    for (const [body, was] of [
      [{ merged: [], failed: { repo: "example-org/backend", number: 12, reason: "Checks are still running." }, untried: [{ repo: "example-org/mobile", number: 40 }], refused: null }, detail()],
      [{ merged: [{ repo: "example-org/backend", number: 12 }], failed: null, untried: [], refused: null }, detail({ state: "Done", doneEarly: true })],
    ] as const) {
      const calls = open({ "POST /api/features/ENG-310/merge": { status: 200, body } }, was);
      const reads = () => calls.filter((call) => call.method === "GET" && call.url === "/api/features/ENG-310").length;
      await settle();
      fireEvent.click(screen.getByRole("button", { name: "Merge feature · 2 PRs" }));
      fireEvent.click(screen.getByRole("button", { name: "Merge now" }));
      await settle();
      // The action still has the page read again, once.
      expect(reads()).toBe(2);
      expect(within(screen.getByRole("banner")).queryByText("Updating")).toBeNull();
      await act(async () => vi.advanceTimersByTime(3 * WAIT_EVERY_MS));
      await settle();
      expect(reads()).toBe(2);
      cleanup();
    }
  });

  it("names the checks that failed before a merge goes past them, and sends them back", async () => {
    const failing = detail({
      can: {
        merge: [{ repo: "example-org/mobile", number: 40, sha: MOBILE_SHA, failedChecks: ["test"], failedCheckIds: ["run:7001"] }],
        mergeWait: null,
        answer: false,
        requestChanges: true,
      },
    });
    const calls = open(
      {
        "POST /api/features/ENG-310/merge": {
          status: 200,
          body: { merged: [{ repo: "example-org/mobile", number: 40 }], failed: null, untried: [], refused: null },
        },
      },
      failing,
    );
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 1 PR" }));
    expect(screen.getByText(/^1 check failed on mobile #40: test\. The merge goes past it\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Merge now" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Merge anyway" }));
    expect(await screen.findByText("Merged mobile #40.")).toBeTruthy();
    expect(calls.find((call) => call.method === "POST")?.body).toBe(
      JSON.stringify({ pulls: [{ repo: "example-org/mobile", number: 40, sha: MOBILE_SHA, failedChecks: ["test"], failedCheckIds: ["run:7001"] }] }),
    );
  });

  it("says which pull request was not merged, and why", async () => {
    open({
      "POST /api/features/ENG-310/merge": {
        status: 200,
        body: {
          merged: [{ repo: "example-org/backend", number: 12 }],
          failed: { repo: "example-org/mobile", number: 40, reason: "GitHub cannot merge it: conflicts." },
          untried: [],
          refused: null,
        },
      },
    });
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 2 PRs" }));
    fireEvent.click(screen.getByRole("button", { name: "Merge now" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Merged backend #12. mobile #40 was not merged. GitHub cannot merge it: conflicts.");
  });

  it("says what was not tried when the first part stopped the merge", async () => {
    open({
      "POST /api/features/ENG-310/merge": {
        status: 200,
        body: {
          merged: [],
          failed: { repo: "example-org/backend", number: 12, reason: "A check failed: test." },
          untried: [{ repo: "example-org/mobile", number: 40 }],
          refused: null,
        },
      },
    });
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 2 PRs" }));
    fireEvent.click(screen.getByRole("button", { name: "Merge now" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "Nothing was merged. backend #12 was not merged. A check failed: test. Not tried: mobile #40.",
    );
  });

  it("says why nothing was tried when the ticket does not allow a merge", async () => {
    open({
      "POST /api/features/ENG-310/merge": {
        status: 200,
        body: {
          merged: [],
          failed: null,
          untried: [
            { repo: "example-org/backend", number: 12 },
            { repo: "example-org/mobile", number: 40 },
          ],
          refused: "Autopilot is still working on this ticket.",
        },
      },
    });
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 2 PRs" }));
    fireEvent.click(screen.getByRole("button", { name: "Merge now" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Nothing was merged. Autopilot is still working on this ticket.");
  });

  it("says before the merge which part ran no checks, and sends that it was said", async () => {
    const unchecked = { repo: "example-org/backend", number: 12, sha: BACKEND_SHA, noChecks: true };
    const calls = open(
      {
        "POST /api/features/ENG-310/merge": {
          status: 200,
          body: { merged: [{ repo: "example-org/backend", number: 12 }], failed: null, untried: [], refused: null },
        },
      },
      detail({
        repos: [repo({ repo: "backend", checks: "none", checksNote: null })],
        can: { merge: [unchecked], mergeWait: null, answer: false, requestChanges: true },
      }),
    );
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 1 PR" }));
    expect(screen.getByText("No checks ran on backend #12.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Merge now" }));
    expect(await screen.findByText("Merged backend #12.")).toBeTruthy();
    expect(calls.find((call) => call.method === "POST")?.body).toBe(JSON.stringify({ pulls: [unchecked] }));
  });

  it("shows checks GitHub did not give just now as not known, not as passed", async () => {
    const stale = repo({ repo: "backend", stage: "open", checksStale: true });
    open(
      {},
      detail({
        repos: [{ ...stale, evidence: { ...stale.evidence!, checksStale: true } }],
        can: { merge: [], mergeWait: "backend #12: Its checks are not known just now: GitHub did not answer.", answer: false, requestChanges: true },
      }),
    );
    await title();
    const table = within(screen.getByRole("region", { name: "Repositories" }));
    expect(table.getByText("Not known just now")).toBeTruthy();
    expect(table.getByText("Before: 2 of 2 passed")).toBeTruthy();
    expect(table.queryByText("Passed")).toBeNull();
    // The evidence says the same of each check.
    const evidence = within(screen.getByRole("region", { name: "Evidence" }));
    expect(evidence.getByText("GitHub did not give the checks just now. What it gave before may have changed.")).toBeTruthy();
    expect(evidence.getByText("Not known just now")).toBeTruthy();
    expect(evidence.queryByText("Passed")).toBeNull();
    expect(screen.queryByRole("button", { name: /Merge feature/ })).toBeNull();
  });

  it("offers no merge while a part may not be merged, and says why", async () => {
    open(
      {},
      detail({
        can: { merge: [], mergeWait: "mobile #40: Checks are still running: build.", answer: false, requestChanges: true },
      }),
    );
    await title();
    expect(screen.queryByRole("button", { name: /Merge feature/ })).toBeNull();
    expect(screen.getByText("Merge waits. mobile #40: Checks are still running: build.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Request changes" })).toBeTruthy();
  });

  it("says Linear marks a ticket Done when its first pull request merges, and offers the rest", async () => {
    const backend = repo({ repo: "backend" });
    const calls = open(
      {
        "POST /api/features/ENG-310/merge": {
          status: 200,
          body: { merged: [{ repo: "example-org/mobile", number: 40 }], failed: null, untried: [], refused: null },
        },
      },
      detail({
        state: "Done",
        doneEarly: true,
        repos: [{ ...backend, stage: "merged", pull: { ...backend.pull!, state: "merged" } }, repo({ repo: "mobile" })],
        can: { merge: [{ repo: "example-org/mobile", number: 40, sha: MOBILE_SHA }], mergeWait: null, answer: false, requestChanges: true },
      }),
    );
    await title();
    expect(screen.getByText("Done")).toBeTruthy();
    expect(
      screen.getByText("Linear marks a ticket Done when its first pull request merges. Its open pull requests can still be merged here."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 1 PR" }));
    fireEvent.click(screen.getByRole("button", { name: "Merge now" }));
    expect(await screen.findByText("Merged mobile #40.")).toBeTruthy();
    expect(calls.find((call) => call.method === "POST")?.body).toBe(
      JSON.stringify({ pulls: [{ repo: "example-org/mobile", number: 40, sha: MOBILE_SHA }] }),
    );
  });

  it("says before changes are sent to a ticket Linear has as Done that it will be reopened", async () => {
    const calls = open(
      { "POST /api/features/ENG-310/request-changes": { status: 200, body: { ok: true, restarted: true } } },
      detail({ state: "Done", doneEarly: true }),
    );
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    expect(
      screen.getByText(
        "Linear has the ticket as Done. Sending reopens it, then puts the changes on it, and Autopilot carries on in the open pull request.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Send to Autopilot" })).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "What should change?" }), { target: { value: "Use the shared card." } });
    fireEvent.click(screen.getByRole("button", { name: "Reopen and send" }));
    expect(await screen.findByText(/^Sent\. The ticket is open again, the changes are on it/)).toBeTruthy();
    expect(calls.find((call) => call.method === "POST")?.url).toBe("/api/features/ENG-310/request-changes");
  });

  it("says how old each region's data is, from the times behind it", async () => {
    open();
    await title();
    expect(screen.getAllByText("Data 5 min old").length).toBeGreaterThan(0);
    const region = (name: string) => screen.getByRole("region", { name });
    // GitHub's pull requests, and Repo readiness for production: the older of the two.
    expect(within(region("Repositories")).getByText("Data 5 min old")).toBeTruthy();
    expect(within(region("Evidence")).getByText("Data 40 s old")).toBeTruthy();
    expect(within(region("Thread")).getByText("Data 10 s old")).toBeTruthy();
    expect(within(region("Runs")).getByText("Data 10 s old")).toBeTruthy();
  });

  it("sends the changes asked for, and puts nothing in Linear on Cancel", async () => {
    const calls = open({ "POST /api/features/ENG-310/request-changes": { status: 200, body: { ok: true, restarted: true } } });
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("textbox", { name: "What should change?" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    const send = screen.getByRole("button", { name: "Send to Autopilot" });
    expect(send.hasAttribute("disabled")).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: "What should change?" }), {
      target: { value: "  Use the shared card.  " },
    });
    fireEvent.click(send);
    expect(await screen.findByText(/^Sent\. The changes are on the ticket/)).toBeTruthy();
    const post = calls.find((call) => call.method === "POST");
    expect(post?.url).toBe("/api/features/ENG-310/request-changes");
    const sent = JSON.parse(String(post?.body)) as { text: string; key: string };
    expect(sent.text).toBe("Use the shared card.");
    expect(sent.key).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it("answers Claude's questions, and says why an answer was not sent", async () => {
    const asking = detail({
      status: "blocked",
      questions: ["Should sections be cached?"],
      stopped: null,
      can: { merge: [], mergeWait: null, answer: true, requestChanges: false },
    });
    const calls = open(
      {
        "POST /api/features/ENG-310/answer": [
          { status: 409, body: { error: "Autopilot is working on this ticket" } },
          { status: 200, body: { ok: true, restarted: true } },
          { status: 200, body: { ok: true, restarted: true } },
        ],
      },
      asking,
    );
    await title();
    expect(screen.queryByRole("button", { name: /Merge feature/ })).toBeNull();
    const field = screen.getByRole("textbox", { name: "Your answer" });
    fireEvent.change(field, { target: { value: "No caching." } });
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    expect((await screen.findByRole("alert")).textContent).toBe(
      "Not sent. Autopilot is working on this ticket now. Try again when it stops.",
    );
    expect((field as HTMLTextAreaElement).value).toBe("No caching.");
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    expect(await screen.findByText(/^Sent\. The answer is on the ticket/)).toBeTruthy();
    // Sent again after a failure, it is the same post: the server writes nothing twice.
    const [first, again] = calls.filter((call) => call.method === "POST").map((call) => JSON.parse(String(call.body)) as { text: string; key: string });
    expect(first).toEqual({ text: "No caching.", key: expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/) });
    expect(again).toEqual(first);
    // Once a post got there, the next is another post, even in the same words. The form is
    // free again a moment after the page says the answer was sent.
    fireEvent.change(screen.getByRole("textbox", { name: "Your answer" }), { target: { value: "No caching." } });
    fireEvent.click(await screen.findByRole("button", { name: "Send answer" }));
    await waitFor(() => expect(calls.filter((call) => call.method === "POST")).toHaveLength(3));
    const third = JSON.parse(String(calls.filter((call) => call.method === "POST")[2]?.body)) as { key: string };
    expect(third.key).not.toBe(first?.key);
  });

  it("takes the answer to the question the session waits on at the top of the page, as the run page does", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const calls = open({ [`POST /api/runs/${ASKED_RUN}/answer`]: { status: 200, body: { ok: true, resumes: true } } }, ASKING);
    await settle();
    const asks = screen.getByRole("region", { name: /^Claude needs you/ });
    expect(asks.textContent).toContain(PARKED_WORDS);
    // At the top: before the repositories, and the thread offers no box of its own.
    const repositories = screen.getByRole("region", { name: "Repositories" });
    expect(asks.compareDocumentPosition(repositories) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByRole("region", { name: /^Claude needs you/ })).toHaveLength(1);
    expect(within(screen.getByRole("region", { name: "Thread" })).queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Your answer" })).toBeNull();

    fireEvent.click(within(asks).getByRole("radio", { name: /No caching/ }));
    fireEvent.click(within(asks).getByRole("button", { name: "Send answer" }));
    await settle();
    const posts = calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => call.url)).toEqual([`/api/runs/${ASKED_RUN}/answer`]);
    expect(JSON.parse(String(posts[0]?.body))).toMatchObject({ askId: ASKED.askId });
    // Taken: the card gives way, and the next run, which picks the session back up, is waited for.
    expect(screen.queryByRole("region", { name: /^Claude needs you/ })).toBeNull();
    expect(screen.getByText(/^Sent\. Autopilot starts the run again, and Claude goes on/)).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Watch live" })[0]!.getAttribute("href")).toBe(`/run/ENG-310?sent=${NOW}`);
  });

  it("keeps the session's card, with the server's words, when the answer is not taken", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    open({ [`POST /api/runs/${ASKED_RUN}/answer`]: { status: 409, body: { error: "Autopilot is paused" } } }, ASKING);
    await settle();
    const asks = screen.getByRole("region", { name: /^Claude needs you/ });
    fireEvent.click(within(asks).getByRole("radio", { name: /No caching/ }));
    fireEvent.click(within(asks).getByRole("button", { name: "Send answer" }));
    await settle();
    expect(within(screen.getByRole("region", { name: /^Claude needs you/ })).getByRole("alert").textContent).toBe("Autopilot is paused.");
  });

  it("shows no session card for an ask of a run the ticket does not have, nor one the server leaves out", async () => {
    open({}, { ...ASKING, pending: waitingOn({ runId: "0123456789ab" }) });
    await title();
    // Linear's questions are answered at the top instead.
    const top = screen.getByRole("region", { name: "Claude needs you" });
    expect(top.textContent).toContain("Should sections be cached?");
    expect(within(top).getByRole("textbox", { name: "Your answer" })).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    cleanup();
    resetBrowser();
    const { pending: _left, ...older } = ASKING;
    open({}, older as FeatureDetail);
    await title();
    expect(within(screen.getByRole("region", { name: "Claude needs you" })).getByRole("textbox", { name: "Your answer" })).toBeTruthy();
  });

  it("says to answer in Linear whenever the ticket's comments were cut off, and offers no answer box", async () => {
    const LINE = "This ticket has more comments than Autopilot reads: answer in Linear.";
    // Even with no question seen: one may be past the comments Linear gave.
    open({}, detail({ longThread: true, questions: [], can: { merge: [], mergeWait: null, answer: false, requestChanges: false } }));
    await title();
    expect(screen.getByText(LINE)).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Your answer" })).toBeNull();
    cleanup();
    // Not said when Linear gave them all.
    open();
    await title();
    expect(screen.queryByText(LINE)).toBeNull();
  });

  it("leads to the run under way: Watch live, at the top and among the runs", async () => {
    open(
      {},
      detail({
        status: "agent_working",
        runs: [{ runId: "r3", kind: "code", repo: "mobile", startedAt: ago(10 * MINUTE), endedAt: null, outcome: "running" }],
        can: { merge: [], mergeWait: null, answer: false, requestChanges: false },
      }),
    );
    await title();
    const watch = screen.getAllByRole("link", { name: "Watch live" });
    expect(watch.map((link) => link.getAttribute("href"))).toEqual(["/run/ENG-310", "/run/ENG-310"]);
    // The one thing to do while it runs.
    expect(watch[0]!.getAttribute("data-variant")).toBe("primary");
    expect(within(screen.getByRole("region", { name: "Runs" })).getByRole("link", { name: "Watch live" })).toBe(watch[1]);
    expect(screen.queryByRole("link", { name: "See last run" })).toBeNull();
  });

  it("goes to the run in place of this page, so that Back leaves the ticket for where it was opened from", async () => {
    vi.stubGlobal("scrollTo", vi.fn());
    window.history.replaceState({ from: "/" }, "", "/features/ENG-310");
    const entries = window.history.length;
    open(
      {},
      detail({
        status: "agent_working",
        runs: [{ runId: "r3", kind: "code", repo: "mobile", startedAt: ago(10 * MINUTE), endedAt: null, outcome: "running" }],
        can: { merge: [], mergeWait: null, answer: false, requestChanges: false },
      }),
    );
    await title();
    expect(screen.getByRole("link", { name: "Back to Home" }).getAttribute("href")).toBe("/");
    fireEvent.click(screen.getAllByRole("link", { name: "Watch live" })[0]!);
    expect(window.location.pathname).toBe("/run/ENG-310");
    expect(window.history.length).toBe(entries);
    expect(window.history.state).toEqual({ from: "/" });
  });

  it("has the same top as the ticket's run page, with the switch to it, while it loads and once it has", async () => {
    const waiting = held();
    signedIn();
    serve({ "GET /api/features/ENG-310": waiting.reply });
    const { container } = render(
      <ResourceProvider>
        <FeaturePage params={{ key: "ENG-310" }} />
      </ResourceProvider>,
    );
    const sides = () =>
      within(screen.getByRole("navigation", { name: "Pages of ENG-310" }))
        .getAllByRole("link")
        .map((link) => [link.textContent, link.getAttribute("href"), link.getAttribute("aria-current")]);
    const BOTH = [
      ["Ticket", "/features/ENG-310", "page"],
      ["Run", "/run/ENG-310", null],
    ];
    // Still loading: the ticket's key stands for its title, and the switch is there already.
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("ENG-310");
    expect(sides()).toEqual(BOTH);
    await act(async () => waiting.give({ status: 200, body: detail() }));
    await title();
    expect(sides()).toEqual(BOTH);
    // As the design draws it, and as the run page has it: the ticket and how it stands over the title.
    const start = container.querySelector(".ticket-top__start") as HTMLElement;
    expect([...start.children].map((child) => child.className)).toEqual(["ticket-top__meta", "page-title"]);
    const meta = start.querySelector(".ticket-top__meta") as HTMLElement;
    expect(within(meta).getByRole("link", { name: /^ENG-310 in Linear/ })).toBeTruthy();
    expect(meta.querySelector('.status[data-variant="pill"]')?.textContent).toBe("Needs you");
    // The page's own actions on the right.
    const end = container.querySelector(".ticket-top__end") as HTMLElement;
    expect(within(end).getByRole("button", { name: "Merge feature · 2 PRs" })).toBeTruthy();
    expect(within(end).getByRole("button", { name: "Refresh" })).toBeTruthy();
  });

  it("says what is happening while Claude fixes a pull request's merge conflicts, and leads to no run", async () => {
    open(
      {},
      detail({
        status: "agent_working",
        conflicts: { state: "fixing", repo: "example-org/backend", number: 12, line: "Fixing merge conflicts in backend #12", at: ago(MINUTE) },
        can: { merge: [], mergeWait: null, answer: false, requestChanges: false },
      }),
    );
    await title();
    expect(screen.getByText("Fixing merge conflicts in backend #12")).toBeTruthy();
    expect(screen.queryAllByRole("link", { name: "Watch live" }).filter((link) => link.getAttribute("data-variant") !== null)).toEqual([]);
  });

  it("still waits for the run changes start while Claude fixes merge conflicts, which is no run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    open(
      { "POST /api/features/ENG-310/request-changes": { status: 200, body: { ok: true, restarted: true } } },
      detail({
        status: "agent_working",
        conflicts: { state: "fixing", repo: "example-org/backend", number: 12, line: "Fixing merge conflicts in backend #12", at: ago(MINUTE) },
      }),
    );
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.change(screen.getByRole("textbox", { name: "What should change?" }), { target: { value: "Use the shared card." } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Autopilot" }));
    expect(await screen.findByText(/^Sent\. The changes are on the ticket/)).toBeTruthy();
    // The page is read again at once and still has the fix as an agent working: the wait goes on.
    await waitFor(() => expect(screen.getAllByText("Starting").length).toBeGreaterThan(0));
    expect(screen.getAllByRole("link", { name: "Watch live" })[0]!.getAttribute("href")).toBe(`/run/ENG-310?sent=${NOW}`);
  });

  it("leads to the last run once none is under way, and to none before the first", async () => {
    open();
    await title();
    expect(screen.queryByRole("link", { name: "Watch live" })).toBeNull();
    const runs = screen.getByRole("region", { name: "Runs" });
    expect(within(runs).getByRole("link", { name: "See last run" }).getAttribute("href")).toBe("/run/ENG-310");
    cleanup();
    resetBrowser();
    open({}, detail({ runs: [] }));
    await title();
    const none = within(screen.getByRole("region", { name: "Runs" }));
    expect(none.queryByRole("link", { name: "See last run" })).toBeNull();
    expect(none.queryByRole("link", { name: "Watch live" })).toBeNull();
  });

  it("says why it stopped", async () => {
    open({}, detail({ status: "failed", stopped: "The run failed: tests did not pass", can: { merge: [], mergeWait: null, answer: false, requestChanges: false } }));
    await title();
    expect(screen.getByRole("alert").textContent).toContain("Stopped: The run failed: tests did not pass");
  });

  it("shows what the run said, and tries it again from the page, with words or none", async () => {
    const retried = { "POST /api/features/ENG-310/retry": { status: 200, body: { ok: true, restarted: true } } };
    const calls = open(retried, STOPPED);
    await title();
    expect(screen.getByRole("alert").textContent).toBe("Stopped: The run ended without pushing anything. It needs your input.");
    const why = screen.getByRole("region", { name: "Why it stopped" });
    expect(why.textContent).toContain("Claude Code could not do this ticket.");
    expect(why.textContent).toContain("It is a test on a Mac, which a run cannot do.");
    // Nothing written: it is tried again as it is.
    fireEvent.click(within(why).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Sent. Autopilot starts on the ticket again.")).toBeTruthy();
    const [bare] = calls.filter((call) => call.method === "POST").map((call) => JSON.parse(String(call.body)) as { text: string; key: string });
    expect(bare?.text).toBe("");
    cleanup();
    resetBrowser();

    // With words for Claude.
    const again = open(retried, STOPPED);
    await title();
    fireEvent.change(within(screen.getByRole("region", { name: "Why it stopped" })).getByRole("textbox"), {
      target: { value: "  Check the iPad build only.  " },
    });
    fireEvent.click(within(screen.getByRole("region", { name: "Why it stopped" })).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/^Sent\. What you wrote is on the ticket/)).toBeTruthy();
    const posts = again.filter((call) => call.method === "POST");
    expect(posts.map((call) => call.url)).toEqual(["/api/features/ENG-310/retry"]);
    const said = JSON.parse(String(posts[0]?.body)) as { text: string; key: string };
    expect(said.text).toBe("Check the iPad build only.");
    expect(said.key).not.toBe(bare?.key);
  });

  it("reads Starting at once after Try again, leads to the run, and reads the ticket again and again until the run shows", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const started = detail({
      status: "agent_working",
      stopped: null,
      account: null,
      runs: [{ runId: "r3", kind: "code", repo: "mobile", startedAt: ago(0), endedAt: null, outcome: "running" }, ...STOPPED.runs],
      can: { merge: [], mergeWait: null, answer: false, requestChanges: false, retry: false, drop: false },
    });
    const calls = open(
      {
        // Read at the start, again once sent, at 2 seconds, and at 4, when the run is there.
        "GET /api/features/ENG-310": [
          { status: 200, body: STOPPED },
          { status: 200, body: STOPPED },
          { status: 200, body: STOPPED },
          { status: 200, body: started },
        ],
        "POST /api/features/ENG-310/retry": { status: 200, body: { ok: true, restarted: true } },
      },
      STOPPED,
    );
    const reads = () => calls.filter((call) => call.method === "GET" && call.url === "/api/features/ENG-310").length;
    const header = () => within(screen.getByRole("banner"));
    await settle();
    expect(header().getByText("Blocked")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("region", { name: "Why it stopped" })).getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.getByText("Sent. Autopilot starts on the ticket again.")).toBeTruthy();
    // The action has the page read again by itself, and the wait's first look is that same read.
    expect(reads()).toBe(2);
    // Sent: where the state stood it reads Starting, and the page says it is updating.
    expect(header().getByRole("status").textContent).toBe("Starting");
    expect(header().queryByText("Blocked")).toBeNull();
    expect(header().getByText("Updating")).toBeTruthy();
    // It leads to the run page, which waits for the run too, and no longer reads as stopped.
    const watch = () => screen.getAllByRole("link", { name: "Watch live" }).map((link) => link.getAttribute("href"));
    expect(watch()).toEqual([`/run/ENG-310?sent=${NOW}`, `/run/ENG-310?sent=${NOW}`]);
    expect(screen.queryByText(/^Stopped:/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();

    await act(async () => vi.advanceTimersByTime(WAIT_FIRST_MS[0]));
    await settle();
    expect(reads()).toBe(3);
    expect(screen.getByRole("region", { name: "Why it stopped" })).toBeTruthy();
    expect(header().getByRole("status").textContent).toBe("Starting");
    await act(async () => vi.advanceTimersByTime(WAIT_FIRST_MS[1]));
    await settle();
    expect(reads()).toBe(4);
    // The run is there: the state is the ticket's own again, and Watch live leads to the run.
    expect(header().queryByRole("status")).toBeNull();
    expect(header().getByText("Agent working")).toBeTruthy();
    expect(watch()).toEqual(["/run/ENG-310", "/run/ENG-310"]);
    expect(screen.queryByRole("region", { name: "Why it stopped" })).toBeNull();
    expect(header().queryByText("Updating")).toBeNull();
    // Everything is read once more, a moment later.
    await act(async () => vi.advanceTimersByTime(WAIT_SETTLE_MS));
    await settle();
    expect(reads()).toBe(5);
    // Then the page goes back to its minute.
    await act(async () => vi.advanceTimersByTime(3 * WAIT_EVERY_MS));
    await settle();
    expect(reads()).toBe(5);
  });

  it("says so when no run shows within 3 minutes, and offers Try again again", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const calls = open({ "POST /api/features/ENG-310/retry": { status: 200, body: { ok: true, restarted: true } } }, STOPPED);
    const reads = () => calls.filter((call) => call.method === "GET" && call.url === "/api/features/ENG-310").length;
    const header = () => within(screen.getByRole("banner"));
    await settle();
    fireEvent.click(within(screen.getByRole("region", { name: "Why it stopped" })).getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    for (let at = 0; at < WAIT_FOR_MS; at += WAIT_EVERY_MS) {
      await act(async () => vi.advanceTimersByTime(WAIT_EVERY_MS));
      await settle();
    }
    // Read every 5 seconds for the 3 minutes.
    expect(reads()).toBeGreaterThanOrEqual(2 + WAIT_FOR_MS / WAIT_EVERY_MS - 1);
    // Late: the page says so plainly, the state is the ticket's own again, and the action is back.
    expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual([
      "Autopilot has not started the run after 3 minutes. See Runners for what the agents are doing.Dismiss",
      "Stopped: The run ended without pushing anything. It needs your input.",
    ]);
    expect(header().queryByRole("status")).toBeNull();
    expect(header().getByText("Blocked")).toBeTruthy();
    expect(header().queryByText("Updating")).toBeNull();
    expect(within(screen.getByRole("region", { name: "Why it stopped" })).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Watch live" })).toBeNull();
    // It still looks, twice a minute, in case the run starts after all.
    const late = reads();
    await act(async () => vi.advanceTimersByTime(WAIT_LATE_EVERY_MS));
    await settle();
    expect(reads()).toBe(late + 1);
    // Dismissed, the wait is over.
    fireEvent.click(within(screen.getAllByRole("alert")[0]!).getByRole("button", { name: "Dismiss" }));
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    await act(async () => vi.advanceTimersByTime(WAIT_LATE_EVERY_MS - 1_000));
    await settle();
    expect(reads()).toBe(late + 1);
  });

  it("leads to the run at once after an answer or a request for changes too", async () => {
    const asking = detail({
      status: "blocked",
      questions: ["Should sections be cached?"],
      stopped: null,
      can: { merge: [], mergeWait: null, answer: true, requestChanges: false },
    });
    open({ "POST /api/features/ENG-310/answer": { status: 200, body: { ok: true, restarted: true } } }, asking);
    await title();
    expect(screen.queryByRole("link", { name: "Watch live" })).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "Your answer" }), { target: { value: "No caching." } });
    fireEvent.click(screen.getByRole("button", { name: "Send answer" }));
    expect(await screen.findByText(/^Sent\. The answer is on the ticket/)).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Watch live" })[0]!.getAttribute("href")).toBe(`/run/ENG-310?sent=${NOW}`);
    cleanup();
    resetBrowser();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    open({ "POST /api/features/ENG-310/request-changes": { status: 200, body: { ok: true, restarted: true } } });
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.change(screen.getByRole("textbox", { name: "What should change?" }), { target: { value: "Use the shared card." } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Autopilot" }));
    expect(await screen.findByText(/^Sent\. The changes are on the ticket/)).toBeTruthy();
    expect(screen.getAllByRole("link", { name: "Watch live" })[0]!.getAttribute("href")).toBe(`/run/ENG-310?sent=${NOW}`);
  });

  it("takes a ticket that stopped off Autopilot after a second press, and nothing on Cancel", async () => {
    const stopped = detail({
      status: "blocked",
      stopped: "The run ended without pushing anything. It needs your input.",
      account: null,
      can: { merge: [], mergeWait: null, answer: false, requestChanges: false, retry: false, drop: true },
    });
    const calls = open({ "POST /api/features/ENG-310/drop": { status: 200, body: { ok: true } } }, stopped);
    await title();
    // Neither words nor a way to try again: no card for it.
    expect(screen.queryByRole("region", { name: "Why it stopped" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Take off Autopilot" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(calls.filter((call) => call.method === "POST")).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Take off Autopilot" }));
    expect(screen.getByText(/^Take ENG-310 off Autopilot\? Its label comes off in Linear/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Take it off" }));
    expect(await screen.findByText(/^ENG-310 is off Autopilot\./)).toBeTruthy();
    expect(calls.filter((call) => call.method === "POST").map((call) => call.url)).toEqual(["/api/features/ENG-310/drop"]);
  });

  describe("Start over", () => {
    const OVER = detail({ ...STOPPED, can: { ...STOPPED.can, startOver: true, startOverWait: null } });
    const started = { "POST /api/features/ENG-310/start-over": { status: 200, body: { ok: true, restarted: true } } };
    const why = () => within(screen.getByRole("region", { name: "Why it stopped" }));

    it("sits beside Try again, after it, and starts the ticket over only after its confirm", async () => {
      const calls = open(started, OVER);
      await title();
      const buttons = why()
        .getAllByRole("button")
        .map((button) => button.textContent);
      expect(buttons.indexOf("Try again")).toBeLessThan(buttons.indexOf("Start over"));
      // Cancel: nothing is sent.
      fireEvent.click(why().getByRole("button", { name: "Start over" }));
      expect(why().getByText(/^Start this ticket over\? The next run begins from the ticket as it is now, on a new branch\./)).toBeTruthy();
      expect(why().getByText(/Earlier runs stay listed; their work is not carried over\.$/)).toBeTruthy();
      // While its confirm is open, Try again waits and Start over stays as it is: a second press closes it.
      expect((why().getByRole("button", { name: "Try again" }) as HTMLButtonElement).disabled).toBe(true);
      const toggle = why().getAllByRole("button", { name: "Start over" })[0]!;
      expect(toggle.getAttribute("aria-expanded")).toBe("true");
      expect((toggle as HTMLButtonElement).disabled).toBe(false);
      fireEvent.click(why().getByRole("button", { name: "Cancel" }));
      expect(why().queryByText(/^Start this ticket over\?/)).toBeNull();
      expect(calls.filter((call) => call.method === "POST")).toEqual([]);

      // Confirmed: one post, with its key and no words.
      fireEvent.click(why().getByRole("button", { name: "Start over" }));
      const confirm = why().getByText(/^Start this ticket over\?/).parentElement!;
      fireEvent.click(within(confirm).getByRole("button", { name: "Start over" }));
      expect(await screen.findByText("Sent. Autopilot starts the ticket over, on a new branch.")).toBeTruthy();
      const posts = calls.filter((call) => call.method === "POST");
      expect(posts.map((call) => call.url)).toEqual(["/api/features/ENG-310/start-over"]);
      expect(Object.keys(JSON.parse(String(posts[0]!.body)) as object)).toEqual(["key"]);
      // The page reads again at once, and waits for the run as after a Try again.
      expect(screen.getAllByRole("link", { name: "Watch live" })[0]!.getAttribute("href")).toBe(`/run/ENG-310?sent=${NOW}`);
      expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
      await waitFor(() => expect(calls.filter((call) => call.method === "GET" && call.url === "/api/features/ENG-310").length).toBe(2));
    });

    it("says that words in Try again's box are not sent, and leaves them there on Cancel", async () => {
      open(started, OVER);
      await title();
      const box = why().getByRole("textbox", { name: "Anything Claude should know? (optional)" }) as HTMLTextAreaElement;
      const body = () => why().getByText(/^Start this ticket over\?/).textContent;
      // An empty box: the confirm says nothing more.
      fireEvent.click(why().getByRole("button", { name: "Start over" }));
      expect(body()).toMatch(/their work is not carried over\.$/);
      expect(why().queryByText(/What you wrote above is not sent\./)).toBeNull();
      fireEvent.click(why().getByRole("button", { name: "Cancel" }));
      // Words in it, spaces alone are none: the confirm says they are not sent.
      fireEvent.change(box, { target: { value: "   " } });
      fireEvent.click(why().getByRole("button", { name: "Start over" }));
      expect(body()).toMatch(/their work is not carried over\.$/);
      fireEvent.click(why().getByRole("button", { name: "Cancel" }));
      fireEvent.change(box, { target: { value: "The flaky test is in the settings suite." } });
      fireEvent.click(why().getByRole("button", { name: "Start over" }));
      expect(body()).toMatch(/their work is not carried over\. What you wrote above is not sent\.$/);
      fireEvent.click(why().getByRole("button", { name: "Cancel" }));
      expect(box.value).toBe("The flaky test is in the settings suite.");
    });

    it("says why it was not done, in Try again's words, and sends the same key when pressed again", async () => {
      const calls = open(
        {
          "POST /api/features/ENG-310/start-over": [
            { status: 409, body: { error: "the team has no autopilot label" } },
            { status: 200, body: { ok: true, restarted: true } },
          ],
        },
        OVER,
      );
      await title();
      fireEvent.click(why().getByRole("button", { name: "Start over" }));
      const confirm = () => why().getByText(/^Start this ticket over\?/).parentElement!;
      fireEvent.click(within(confirm()).getByRole("button", { name: "Start over" }));
      expect(await within(confirm()).findByText("Not sent. The team has no autopilot label in Linear.")).toBeTruthy();
      fireEvent.click(within(confirm()).getByRole("button", { name: "Start over" }));
      expect(await screen.findByText("Sent. Autopilot starts the ticket over, on a new branch.")).toBeTruthy();
      const keys = calls.filter((call) => call.method === "POST").map((call) => (JSON.parse(String(call.body)) as { key: string }).key);
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);
    });

    it("says why it is not offered while a pull request is open, where the button would be", async () => {
      open({}, detail({ ...STOPPED, can: { ...STOPPED.can, startOver: false, startOverWait: "web #12 is open: merge or close it first." } }));
      await title();
      expect(why().queryByRole("button", { name: "Start over" })).toBeNull();
      expect(why().getByText("Start over waits. web #12 is open: merge or close it first.")).toBeTruthy();
    });

    it("stands on its own under Claude's questions, where Try again is not offered", async () => {
      open(
        started,
        detail({
          status: "blocked",
          questions: ["Should sections be cached?"],
          stopped: null,
          can: { merge: [], mergeWait: null, answer: true, requestChanges: false, retry: false, drop: true, startOver: true },
        }),
      );
      await title();
      expect(screen.queryByRole("region", { name: "Why it stopped" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Start over" }));
      expect(screen.getByText(/^Start this ticket over\?/)).toBeTruthy();
    });

    it("is not offered by an older server, nor to a ticket that has not stopped", async () => {
      open({}, STOPPED);
      await title();
      expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
      expect(screen.queryByText(/^Start over waits/)).toBeNull();
      cleanup();
      resetBrowser();
      open();
      await title();
      expect(screen.queryByRole("button", { name: "Start over" })).toBeNull();
    });

    it("shows the start over in the thread, under the name of whoever pressed it", async () => {
      open(
        {},
        detail({
          thread: [{ id: "c9", kind: "start_over", who: { kind: "person", name: "sample-dev", avatarUrl: null }, text: "", items: [], at: ago(60_000) }],
        }),
      );
      await title();
      expect(screen.getByRole("region", { name: "Thread" }).querySelector(".thread__head")?.textContent).toMatch(/^sample-dev started the ticket over · /);
    });
  });

  it("offers neither to a ticket that has not stopped, nor when an older server leaves them out", async () => {
    open();
    await title();
    expect(screen.queryByRole("button", { name: "Take off Autopilot" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Why it stopped" })).toBeNull();
  });

  it("says that Autopilot has not worked on the ticket when it has no such ticket, and leads to where one starts", async () => {
    signedIn();
    serve({ "GET /api/features/ENG-310": { status: 404, body: { error: "no such ticket" } } });
    render(
      <ResourceProvider>
        <FeaturePage params={{ key: "ENG-310" }} />
      </ResourceProvider>,
    );
    // Not a failure: a ticket still in the backlog has no page of its own yet.
    const word = await screen.findByText("Autopilot has not worked on this ticket");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(word.closest(".empty-state")?.textContent).toContain("ENG-310 has no runs, pull requests or questions to show yet");
    expect(screen.getByRole("link", { name: "Send to Autopilot" }).getAttribute("href")).toBe("/run/ENG-310?send=1");
    // The top is there as on every state of the page: the way back, and the switch to the run page.
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("ENG-310");
    expect(screen.getByRole("link", { name: "Run" }).getAttribute("href")).toBe("/run/ENG-310");
  });

  it("says so when the ticket could not be read, with Retry", async () => {
    signedIn();
    serve({ "GET /api/features/ENG-310": { status: 500, body: { error: "internal error" } } });
    render(
      <ResourceProvider>
        <FeaturePage params={{ key: "ENG-310" }} />
      </ResourceProvider>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("ENG-310 could not be loaded. The server answered with an error (500).");
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Send to Autopilot" })).toBeNull();
    expect(screen.getByRole("link", { name: "Run" }).getAttribute("href")).toBe("/run/ENG-310");
  });

  it("shows what people wrote as text, never as markup", async () => {
    const markup = '<img src="x" onerror="alert(1)">';
    const body = detail({
      thread: [
        {
          id: "c9",
          kind: "comment",
          who: { kind: "person", name: markup, avatarUrl: null },
          text: markup,
          items: [markup],
          at: ago(MINUTE),
        },
      ],
    });
    open({}, body);
    await title();
    expect(document.querySelector("img")).toBeNull();
    expect(screen.getAllByText(markup, { exact: false }).length).toBeGreaterThan(0);
  });
});

describe("Feature detail's Files changed", () => {
  const card = () => screen.findByRole("region", { name: "Files changed" });
  const treeRows = () => within(screen.getByRole("navigation", { name: "Changed files" })).getAllByRole("button").map((row) => row.textContent);
  const diffs = () =>
    within(screen.getByRole("region", { name: "Diffs" }))
      .queryAllByRole("group")
      .filter((group) => group.classList.contains("diff-file"))
      .map((group) => group.getAttribute("aria-label"));
  const lines = (path: string) =>
    within(within(screen.getByRole("region", { name: "Diffs" })).getByRole("group", { name: path }))
      .getAllByRole("row")
      .map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent));
  const loaded = () => screen.findByRole("checkbox", { name: "Viewed api/old.go" });
  const NEW_SHA = "c".repeat(40);
  /** A part whose run has not opened a pull request yet. */
  const UNOPENED: Partial<FeatureRepoRow> = { stage: "implementing", pull: null, checks: null, checksNote: null, review: null, reviewBy: null, evidence: null };
  /** ENG-310 once a commit is pushed to its backend pull request. */
  const pushed = () => {
    const backend = repo({ repo: "backend" });
    return detail({ repos: [{ ...backend, pull: { ...backend.pull!, headSha: NEW_SHA } }, repo({ repo: "mobile" })] });
  };

  it("sits under Repositories: a node for each pull request, folders that hold one folder in one row", async () => {
    open();
    await loaded();
    const box = await card();
    const repositories = screen.getByRole("table", { name: "Repositories" });
    expect(repositories.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(treeRows()).toEqual([
      "backend #12",
      "api",
      "internal/handlers",
      "routes.go±, modified",
      "sections.go+, added",
      "big.sql±, modified",
      "old.go−, deleted",
      "docs",
      "sections.png+, added",
      "mobile #40",
      "app/home",
      "fixtures.json+, added",
      "Sections.tsx→, renamed",
    ]);
    expect(screen.getByRole("button", { name: "routes.go, modified" })).toBeTruthy();
    // The diffs, in the tree's order.
    expect(diffs()).toEqual([
      "api/internal/handlers/routes.go",
      "api/internal/handlers/sections.go",
      "api/big.sql",
      "api/old.go",
      "docs/sections.png",
      "app/home/fixtures.json",
      "app/home/Sections.tsx",
    ]);
    // The header: files viewed, and the lines the pull requests add and take out in all.
    const totals = box.querySelector(".files__totals")?.textContent;
    expect(totals).toContain("0 / 7 viewed+454−3");
    expect(totals).toContain("454 lines added, 3 lines removed");
    const backend = screen.getByRole("group", { name: "backend #12" });
    expect(backend.textContent).toContain("5 files");
    expect(within(backend).getByRole("link", { name: /Open on GitHub/ }).getAttribute("href")).toBe("https://example.com/pull/12/files");
  });

  it("numbers each line before and after, and says what it does not show", async () => {
    open();
    await loaded();
    expect(lines("api/internal/handlers/routes.go")).toEqual([
      ["", "", "@@ -4,3 +4,3 @@ func Routes()"],
      ["4", "4", " r := chi.NewRouter()"],
      ["5", "", '-r.Get("/old", Old)'],
      ["", "5", '+r.Get("/sections", Sections)'],
      ["6", "6", " return r"],
    ]);
    expect(lines("api/old.go")).toEqual([
      ["", "", "@@ -1,2 +0,0 @@"],
      ["1", "", "-package api"],
      ["2", "", "-// Old"],
      ["", "", "No newline at end of file"],
    ]);
    const group = (path: string) => screen.getByRole("group", { name: path });
    const big = group("api/big.sql");
    expect(big.textContent).toContain("Too large to show here.");
    expect(within(big).getByRole("link", { name: /See it on GitHub/ }).getAttribute("href")).toBe("https://example.com/pull/12/files");
    expect(screen.getByRole("group", { name: "backend #12" }).textContent).toContain("Some files are too large to show here");
    expect(group("docs/sections.png").textContent).toContain("Binary file not shown.");
    expect(group("app/home/Sections.tsx").textContent).toContain("app/home/Old.tsx → app/home/Sections.tsx");
    expect(group("app/home/Sections.tsx").textContent).toContain("File renamed without changes.");
    // A long file starts folded.
    const long = group("app/home/fixtures.json");
    expect(within(long).queryByRole("table")).toBeNull();
    fireEvent.click(within(long).getByRole("button", { name: "Expand app/home/fixtures.json" }));
    expect(within(long).getAllByRole("row")).toHaveLength(451);
  });

  it("brings a file picked in the tree into view, and marks it there", async () => {
    open();
    await loaded();
    const pane = screen.getByRole("region", { name: "Diffs" });
    const scrollTo = vi.fn();
    pane.scrollTo = scrollTo;
    const row = screen.getByRole("button", { name: "old.go, deleted" });
    fireEvent.click(row);
    expect(row.getAttribute("aria-current")).toBe("true");
    expect(screen.getByRole("group", { name: "api/old.go" }).hasAttribute("data-selected")).toBe(true);
    expect(scrollTo).toHaveBeenCalledWith({ top: 0 });
    fireEvent.click(screen.getByRole("button", { name: "routes.go, modified" }));
    expect(row.getAttribute("aria-current")).toBeNull();
    expect(scrollTo).toHaveBeenCalledTimes(2);
    // Picked again after scrolling away, it is brought back.
    fireEvent.click(screen.getByRole("button", { name: "routes.go, modified" }));
    expect(scrollTo).toHaveBeenCalledTimes(3);
  });

  it("folds a folder of the tree, and a file's lines from its header", async () => {
    open();
    await loaded();
    const folder = screen.getByRole("button", { name: "internal/handlers" });
    fireEvent.click(folder);
    expect(folder.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "routes.go, modified" })).toBeNull();
    fireEvent.click(folder);
    expect(screen.getByRole("button", { name: "routes.go, modified" })).toBeTruthy();
    const routes = screen.getByRole("group", { name: "api/internal/handlers/routes.go" });
    fireEvent.click(within(routes).getByRole("button", { name: "Collapse api/internal/handlers/routes.go" }));
    expect(within(routes).queryByRole("table")).toBeNull();
    fireEvent.click(within(routes).getByRole("button", { name: "Expand api/internal/handlers/routes.go" }));
    expect(within(routes).getByRole("table")).toBeTruthy();
  });

  it("keeps the tree and the diffs to the files whose path has what is typed", async () => {
    open();
    await loaded();
    const filter = screen.getByRole("searchbox", { name: "Filter files" });
    fireEvent.change(filter, { target: { value: "HANDLERS" } });
    // A folder left holding one folder is one row with it.
    expect(treeRows()).toEqual(["backend #12", "api/internal/handlers", "routes.go±, modified", "sections.go+, added"]);
    expect(diffs()).toEqual(["api/internal/handlers/routes.go", "api/internal/handlers/sections.go"]);
    expect(screen.queryByRole("group", { name: "mobile #40" })).toBeNull();
    fireEvent.change(filter, { target: { value: "nothing like it" } });
    expect(screen.getByText("No file matches.")).toBeTruthy();
    fireEvent.change(filter, { target: { value: "" } });
    expect(diffs()).toHaveLength(7);
  });

  it("marks a file Viewed: it folds, the header counts it, and this browser keeps it for that commit only", async () => {
    open();
    await loaded();
    const box = await card();
    const viewed = () => screen.getByRole<HTMLInputElement>("checkbox", { name: "Viewed api/internal/handlers/routes.go" });
    const routes = () => screen.getByRole("group", { name: "api/internal/handlers/routes.go" });
    fireEvent.click(viewed());
    expect(viewed().checked).toBe(true);
    expect(within(routes()).queryByRole("table")).toBeNull();
    expect(box.querySelector(".files__totals")?.textContent).toContain("1 / 7 viewed");
    expect(JSON.parse(window.localStorage.getItem("autopilot.files-viewed") ?? "null")).toEqual({
      [`example-org/backend#12@${BACKEND_SHA}`]: ["api/internal/handlers/routes.go"],
    });
    // Taken back, it opens again.
    fireEvent.click(viewed());
    expect(within(routes()).getByRole("table")).toBeTruthy();
    expect(box.querySelector(".files__totals")?.textContent).toContain("0 / 7 viewed");
    fireEvent.click(viewed());
    cleanup();

    // The page opened again at the same commit: still viewed, and folded.
    open();
    await loaded();
    expect(viewed().checked).toBe(true);
    expect(within(routes()).queryByRole("table")).toBeNull();
    expect((await card()).querySelector(".files__totals")?.textContent).toContain("1 / 7 viewed");
    cleanup();

    // A new commit on the pull request: nothing in it is viewed yet.
    open({ "GET /api/features/ENG-310/files": { status: 200, body: files({}, { backend: NEW_SHA }) } }, pushed());
    await loaded();
    expect(viewed().checked).toBe(false);
    expect(within(routes()).getByRole("table")).toBeTruthy();
    expect((await card()).querySelector(".files__totals")?.textContent).toContain("0 / 7 viewed");
  });

  it("reads a commit's changes once: the page's minute refresh leaves them, a new commit reads them", async () => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const calls = open({
      "GET /api/features/ENG-310": [
        { status: 200, body: detail() },
        { status: 200, body: detail() },
        { status: 200, body: pushed() },
      ],
      "GET /api/features/ENG-310/files": [
        { status: 200, body: files() },
        { status: 200, body: files({}, { backend: NEW_SHA }) },
      ],
    });
    const asked = (url: string) => calls.filter((call) => call.method === "GET" && call.url === url).length;
    await loaded();
    expect(asked("/api/features/ENG-310/files")).toBe(1);
    const tick = async (to: number) => {
      vi.setSystemTime(to);
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };
    await tick(NOW + 61_000);
    await waitFor(() => expect(asked("/api/features/ENG-310")).toBe(2));
    expect(asked("/api/features/ENG-310/files")).toBe(1);
    await tick(NOW + 122_000);
    await waitFor(() => expect(asked("/api/features/ENG-310")).toBe(3));
    await waitFor(() => expect(asked("/api/features/ENG-310/files")).toBe(2));
  });

  it("is where the Repositories card's link to a pull request leads", async () => {
    open();
    await loaded();
    const anchor = document.getElementById("files-changed");
    expect(anchor).not.toBeNull();
    const into = vi.fn();
    anchor!.scrollIntoView = into;
    const link = screen.getByRole("link", { name: "Open #12 · 6 files" });
    expect(link.getAttribute("href")).toBe("#files-changed");
    expect(link.getAttribute("target")).toBeNull();
    fireEvent.click(link);
    expect(into).toHaveBeenCalledWith({ block: "start" });
    expect(document.activeElement).toBe(anchor);
  });

  it("says so when GitHub gives none of a pull request's changes, with its counts and a link", async () => {
    const body = files();
    body.pulls[1] = { ...body.pulls[1]!, changed: null, tooLarge: true };
    open({ "GET /api/features/ENG-310/files": { status: 200, body } });
    await loaded();
    const mobile = screen.getByRole("group", { name: "mobile #40" });
    expect(mobile.textContent).toContain("GitHub does not give this pull request's changes: they are too large for it. They are on GitHub.");
    expect(mobile.textContent).toContain("2 files");
    expect(within(mobile).getByRole("link", { name: /Open on GitHub/ }).getAttribute("href")).toBe("https://example.com/pull/40/files");
    expect((await card()).querySelector(".files__totals")?.textContent).toContain("0 / 5 viewed+454−3");
  });

  it("says when the changes could not be loaded, and loads them on Retry", async () => {
    open({
      "GET /api/features/ENG-310/files": [
        { status: 502, body: { error: "upstream", connector: "GitHub" } },
        { status: 200, body: files() },
      ],
    });
    const box = await card();
    const alert = await within(box).findByRole("alert");
    expect(alert.textContent).toContain("The changes could not be loaded.");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await loaded()).toBeTruthy();
  });

  it("says what GitHub did when it was reached and gave no changes: it refused, or took too long", async () => {
    open({
      "GET /api/features/ENG-310/files": [
        { status: 502, body: { error: "upstream", connector: "GitHub", answered: 403 } },
        { status: 502, body: { error: "upstream", connector: "GitHub", timedOut: true } },
      ],
    });
    const box = await card();
    const alert = await within(box).findByRole("alert");
    expect(alert.textContent).toContain("The changes could not be loaded. GitHub refused the request (403).");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(within(box).getByRole("alert").textContent).toContain("The changes could not be loaded. GitHub did not answer in time."),
    );
  });

  it("is not there before the ticket has a pull request, and nothing is read for it", async () => {
    const calls = open({}, detail({ repos: [repo({ repo: "backend", ...UNOPENED }), repo({ repo: "mobile", ...UNOPENED })] }));
    await title();
    expect(screen.queryByRole("region", { name: "Files changed" })).toBeNull();
    expect(calls.some((call) => call.url.endsWith("/files"))).toBe(false);
  });
});

describe("Feature detail's The fix, explained", () => {
  const card = () => screen.findByRole("region", { name: "The fix, explained" });
  const part = (name: string) => screen.findByRole("region", { name });
  const filesLoaded = () => screen.findByRole("checkbox", { name: "Viewed api/old.go" });
  const posts = <C extends { method: string }>(calls: C[]) => calls.filter((call) => call.method === "POST");
  /** A part whose run has not opened a pull request yet. */
  const UNOPENED: Partial<FeatureRepoRow> = { stage: "implementing", pull: null, checks: null, checksNote: null, review: null, reviewBy: null, evidence: null };
  const ready = (over: Partial<PullExplanation> = {}) =>
    explained("backend", { state: "ready", explanation: WRITTEN, startedAt: ago(9 * MINUTE), ...over });
  /** A pull request that is merged: one never explained is left to a person, and keeps its button. */
  const merged = (repo: "backend" | "mobile", over: Partial<PullExplanation> = {}) =>
    explained(repo, { pull: { ...(repo === "backend" ? BACKEND_PULL : MOBILE_PULL), state: "merged" }, ...over });
  /** ENG-310's two pull requests merged, and neither ever explained. */
  const bothMerged = () => ({
    "GET /api/features/ENG-310/explanations": { status: 200, body: explanations([merged("backend"), merged("mobile")]) },
  });
  const asks = <C extends { method: string; body: string | null }>(calls: C[]) =>
    posts(calls).map((call) => JSON.parse(call.body ?? "null") as unknown);
  const tick = async (to: number) => {
    vi.setSystemTime(to);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  };

  it("sits between Repositories and Files changed, a part for each pull request, and asks about no merged one by itself", async () => {
    const calls = open(bothMerged());
    const box = await card();
    await within(box).findByRole("button", { name: "Explain the fix: backend #12" });
    const repositories = screen.getByRole("table", { name: "Repositories" });
    const files = await screen.findByRole("region", { name: "Files changed" });
    expect(repositories.compareDocumentPosition(box) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(box.compareDocumentPosition(files) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // Two pull requests: a part for each, headed by its repository.
    expect(within(box).getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual([
      "backend #12",
      "mobile #40",
    ]);
    const backend = await part("backend #12");
    expect(backend.textContent).toContain(
      "Not written yet. Claude writes it once the page has been read again.",
    );
    expect(within(await part("mobile #40")).getByRole("button", { name: "Explain the fix: mobile #40" })).toBeTruthy();
    expect(posts(calls)).toEqual([]);
  });

  it("names no repository when the ticket has one pull request", async () => {
    open(
      { "GET /api/features/ENG-310/explanations": { status: 200, body: explanations([merged("backend")]) } },
      detail({ repos: [repo({ repo: "backend" }), repo({ repo: "mobile", ...UNOPENED })] }),
    );
    const box = await card();
    expect(await within(box).findByRole("button", { name: "Explain the fix" })).toBeTruthy();
    expect(within(box).queryByRole("heading", { level: 3 })).toBeNull();
  });

  it("shows what Claude wrote: one line, before, what it does now, how it flows, what to check, each file folded, and from which commit", async () => {
    open({ "GET /api/features/ENG-310/explanations": { status: 200, body: explanations([ready(), merged("mobile")]) } });
    await filesLoaded();
    const backend = await part("backend #12");
    expect(within(backend).getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent)).toEqual([
      "In one line",
      "Before",
      "What it does now",
      "How it flows",
      "Check before merging",
      "By file",
    ]);
    expect(within(backend).getByText(WRITTEN.summary!)).toBeTruthy();
    expect(within(backend).getByText(WRITTEN.problem)).toBeTruthy();
    expect(within(backend).getByText(WRITTEN.now![1]!)).toBeTruthy();
    expect(within(backend).getByText(WRITTEN.flow!).tagName).toBe("PRE");
    expect(within(backend).getByText(WRITTEN.check[0]!)).toBeTruthy();
    expect(backend.textContent).toContain("Written by Claude from commit aaaaaaa, 5 min ago. Check it against the diff below.");
    // The files are folded away under their count, and open on a click.
    const folded = within(backend).getByText("3 files").closest("details")!;
    expect(folded.open).toBe(false);
    fireEvent.click(within(backend).getByText("3 files"));
    expect(folded.open).toBe(true);
    // Each file leads to its diff in Files changed; one the diff no longer has is only named.
    expect(within(backend).getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
      ["api/internal/handlers/sections.go", "#changed-file-0-0"],
      ["api/internal/handlers/routes.go", "#changed-file-0-1"],
    ]);
    expect(backend.textContent).toContain("api/gone.goA file no longer in the diff.");
    // Written of the head commit, on an open pull request: it may still be asked for afresh.
    expect(within(backend).getAllByRole("button").map((button) => button.textContent)).toEqual(["Explain again"]);
    // Merged: nothing to ask for again.
    expect(within(await part("mobile #40")).queryByText("Explain again")).toBeNull();
  });

  it("still shows an explanation kept in the older shape, without its backticks", async () => {
    const older: FixExplanation = {
      headSha: BACKEND_SHA,
      at: ago(5 * MINUTE),
      problem: "`pkg/orders` had no import. New orders never reached the list.",
      fix: "A new route, `POST /imports`, reads the file with `parseImport`.",
      files: [{ path: "api/internal/handlers/sections.go", note: "The `Import` handler." }],
      check: ["`SaveMany` runs in batches.", "One.", "Two.", "Three."],
    };
    open({ "GET /api/features/ENG-310/explanations": { status: 200, body: explanations([ready({ explanation: older }), merged("mobile")]) } });
    const backend = await part("backend #12");
    expect(within(backend).getAllByRole("heading", { level: 4 }).map((heading) => heading.textContent)).toEqual([
      "Before",
      "How it works",
      "Check before merging",
      "By file",
    ]);
    expect(within(backend).getByText("A new route, POST /imports, reads the file with parseImport.")).toBeTruthy();
    expect(within(backend).getByText("pkg/orders had no import. New orders never reached the list.")).toBeTruthy();
    expect(within(backend).getAllByRole("listitem").length).toBeGreaterThanOrEqual(5);
    expect(backend.textContent).not.toContain("`");
  });

  it("asks afresh for one already written when Explain again is pressed", async () => {
    const explaining = ready({ state: "explaining", startedAt: ago(0) });
    const calls = open({
      "GET /api/features/ENG-310/explanations": { status: 200, body: explanations([ready(), merged("mobile")]) },
      "POST /api/features/ENG-310/explanations": { status: 200, body: explaining },
    });
    const backend = await part("backend #12");
    fireEvent.click(await within(backend).findByRole("button", { name: "Explain again: backend #12" }));
    await waitFor(() => expect(asks(calls)).toEqual([{ repo: "example-org/backend", number: 12, again: true }]));
    expect(await within(backend).findByText("Being written")).toBeTruthy();
    // The one written stays in view meanwhile.
    expect(within(backend).getByText(WRITTEN.problem)).toBeTruthy();
  });

  it("shows a file's diff from its line: in Files changed, open, picked, whatever the filter, with the focus on it", async () => {
    const mobile: FixExplanation = {
      ...WRITTEN,
      headSha: MOBILE_SHA,
      files: [{ path: "app/home/fixtures.json", note: "The sections the screen shows until the API answers." }],
    };
    open({
      "GET /api/features/ENG-310/explanations": {
        status: 200,
        body: explanations([merged("backend"), explained("mobile", { state: "ready", explanation: mobile })]),
      },
    });
    await filesLoaded();
    const anchor = document.getElementById("files-changed")!;
    const into = vi.fn();
    anchor.scrollIntoView = into;
    const pane = screen.getByRole("region", { name: "Diffs" });
    const scrollTo = vi.fn();
    pane.scrollTo = scrollTo;
    // The filter hides the file, and the file starts folded: it is long.
    const filter = screen.getByRole<HTMLInputElement>("searchbox", { name: "Filter files" });
    fireEvent.change(filter, { target: { value: "handlers" } });
    expect(screen.queryByRole("group", { name: "app/home/fixtures.json" })).toBeNull();

    const link = within(await part("mobile #40")).getByRole("link", { name: "app/home/fixtures.json" });
    expect(link.getAttribute("href")).toBe("#changed-file-1-1");
    fireEvent.click(link);
    expect(filter.value).toBe("");
    const file = screen.getByRole("group", { name: "app/home/fixtures.json" });
    expect(file.hasAttribute("data-selected")).toBe(true);
    expect(within(file).getByRole("table")).toBeTruthy();
    expect(screen.getByRole("button", { name: "fixtures.json, added" }).getAttribute("aria-current")).toBe("true");
    expect(scrollTo).toHaveBeenCalledTimes(1);
    expect(into).toHaveBeenCalledWith({ block: "start" });
    expect(document.activeElement).toBe(within(file).getByRole("button", { name: "Collapse app/home/fixtures.json" }));
  });

  it("leaves to a person what only a person starts: a pull request that is closed, and one whose last ask failed", async () => {
    const calls = open({
      "GET /api/features/ENG-310/explanations": {
        status: 200,
        body: explanations([
          explained("backend", { state: "failed", error: "Claude Code ran out of time before it finished.", startedAt: ago(20 * MINUTE) }),
          explained("mobile", { pull: { ...MOBILE_PULL, state: "closed" } }),
        ]),
      },
    });
    expect(await within(await part("backend #12")).findByRole("button", { name: "Try again: backend #12" })).toBeTruthy();
    expect(within(await part("mobile #40")).getByRole("button", { name: "Explain the fix: mobile #40" })).toBeTruthy();
    await settle();
    expect(posts(calls)).toEqual([]);
  });

  it("sends nothing more while a click is on its way, and says why Claude was not asked", async () => {
    const answer = held();
    const calls = open({ ...bothMerged(), "POST /api/features/ENG-310/explanations": answer.reply });
    fireEvent.click(await screen.findByRole("button", { name: "Explain the fix: backend #12" }));
    const backend = await part("backend #12");
    const starting = within(backend).getByRole<HTMLButtonElement>("button", { name: "Starting" });
    expect(starting.disabled).toBe(true);
    fireEvent.click(starting);
    expect(posts(calls)).toHaveLength(1);
    await act(async () => answer.give({ status: 409, body: { error: "busy", running: 3, limit: 3 } }));
    const alert = await within(backend).findByRole("alert");
    expect(alert.textContent).toBe("Claude was not asked. Every agent slot is busy. Ask again when a run ends.");
    expect(within(backend).getByRole("button", { name: "Explain the fix: backend #12" })).toBeTruthy();
    expect(within(await part("mobile #40")).queryByRole("alert")).toBeNull();
  });

  it("offers nothing to click when the server has nowhere to keep explanations", async () => {
    const calls = open({ "GET /api/features/ENG-310/explanations": { status: 200, body: explanations(undefined, { canExplain: false }) } });
    const box = await card();
    expect(await within(box).findAllByText("Autopilot has nowhere to keep explanations yet.")).toHaveLength(2);
    expect(within(box).queryByRole("button")).toBeNull();
    // Both are open and were never explained, but there is nowhere to keep one: nothing is asked.
    await settle();
    expect(posts(calls)).toEqual([]);
  });

  it("is not there before the ticket has a pull request, and nothing is read for it", async () => {
    const calls = open({}, detail({ repos: [repo({ repo: "backend", ...UNOPENED }), repo({ repo: "mobile", ...UNOPENED })] }));
    await title();
    expect(screen.queryByRole("region", { name: "The fix, explained" })).toBeNull();
    expect(calls.some((call) => call.url.endsWith("/explanations"))).toBe(false);
  });

  /** ENG-310 with a coding run at work in the backend, which will explain its own pull request. */
  const atWork = () =>
    detail({
      status: "agent_working",
      runs: [{ runId: "r3", kind: "code", repo: "backend", startedAt: ago(12 * MINUTE), endedAt: null, outcome: "running" }, ...detail().runs],
    });
  const pageReads = <C extends { method: string; url: string }>(calls: C[]) =>
    calls.filter((call) => call.method === "GET" && call.url === "/api/features/ENG-310").length;

  it("comes with the page's read, which starts the missing ones: the card asks nothing by itself", async () => {
    const calls = open({
      [EXPLAINED]: { status: 200, body: explanations([explained("backend", { state: "explaining", startedAt: ago(0) }), merged("mobile", { state: "explaining", startedAt: ago(0) })]) },
    });
    const backend = await part("backend #12");
    expect(await within(backend).findByText("Being written")).toBeTruthy();
    expect(backend.textContent).toContain("Claude is reading the pull request and the code around it. It takes a few minutes, and shows here when it is written.");
    // A merged one too, and nothing to press while it is written.
    expect(within(await part("mobile #40")).getByText("Being written")).toBeTruthy();
    expect(within(await card()).queryAllByRole("button")).toEqual([]);
    await settle();
    expect(posts(calls)).toEqual([]);
    expect(calls.some((call) => call.url.endsWith("/explanations"))).toBe(false);
  });

  it("explains a pull request on a press, shows the answer, and the page's read again brings the rest", async () => {
    const explaining = merged("backend", { state: "explaining", startedAt: ago(0) });
    const calls = open({
      [EXPLAINED]: [
        { status: 200, body: explanations([merged("backend", { state: "failed", error: "Claude Code ran out of time before it finished.", startedAt: ago(30 * MINUTE) }), ready({ repo: "mobile", pull: { ...MOBILE_PULL, state: "merged" }, headSha: MOBILE_SHA, explanation: { ...WRITTEN, headSha: MOBILE_SHA } })]) },
        { status: 200, body: explanations([explaining, ready({ repo: "mobile", pull: { ...MOBILE_PULL, state: "merged" }, headSha: MOBILE_SHA, explanation: { ...WRITTEN, headSha: MOBILE_SHA } })]) },
      ],
      "POST /api/features/ENG-310/explanations": { status: 200, body: explaining },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Try again: backend #12" }));
    const backend = await part("backend #12");
    expect(await within(backend).findByText("Being written")).toBeTruthy();
    expect(asks(calls)).toEqual([{ repo: "example-org/backend", number: 12 }]);
    // The answered press reads the page again, once; the card itself reads nothing.
    await waitFor(() => expect(pageReads(calls)).toBe(2));
    await settle();
    expect(pageReads(calls)).toBe(2);
    expect(calls.some((call) => call.url.endsWith("/explanations") && call.method === "GET")).toBe(false);
  });

  it("says why one waits, and a person may still press", async () => {
    const waits = "Every agent slot is in use. Claude writes it when one is free.";
    const calls = open({
      [EXPLAINED]: { status: 200, body: explanations([explained("backend", { waits }), merged("mobile", { waits: "Claude writes it after the ticket's other pull requests." })]) },
      "POST /api/features/ENG-310/explanations": { status: 200, body: explained("backend", { state: "explaining", startedAt: ago(0) }) },
    });
    const backend = await part("backend #12");
    expect(await within(backend).findByText("Waiting")).toBeTruthy();
    expect(backend.textContent).toContain(waits);
    expect((await part("mobile #40")).textContent).toContain("Claude writes it after the ticket's other pull requests.");
    fireEvent.click(within(backend).getByRole("button", { name: "Explain the fix: backend #12" }));
    expect(await within(backend).findByText("Being written")).toBeTruthy();
    expect(asks(calls)).toEqual([{ repo: "example-org/backend", number: 12 }]);
  });

  it("says one could not be written, why in plain words, whether Autopilot tries once more, and offers Try again", async () => {
    open({
      [EXPLAINED]: {
        status: 200,
        body: explanations([
          explained("backend", { state: "failed", error: "The task stopped without an explanation.", startedAt: ago(16 * MINUTE), retryAt: new Date(NOW + 11 * MINUTE).toISOString() }),
          explained("mobile", { state: "failed", error: 'The control function answered 502: {"error":"upstream","connector":"GitHub"}', startedAt: ago(20 * MINUTE) }),
        ]),
      },
    });
    const backend = await part("backend #12");
    expect(await within(backend).findByText("Not written")).toBeTruthy();
    expect(backend.textContent).toContain(
      "The explanation could not be written. The task stopped without an explanation. Autopilot tries once more by itself in about 11 min.",
    );
    expect(within(backend).getByRole("button", { name: "Try again: backend #12" })).toBeTruthy();
    const mobile = await part("mobile #40");
    expect(mobile.textContent).toContain("The explanation could not be written. Claude could not get the pull request from GitHub.");
    expect(mobile.textContent).not.toContain("502");
    expect(mobile.textContent).not.toContain("tries once more");
  });

  it("marks one written before the latest commit, with its commit and age, and Explain again replaces it", async () => {
    const older: FixExplanation = { ...WRITTEN, headSha: "d".repeat(40), at: ago(DAY) };
    const calls = open({
      [EXPLAINED]: { status: 200, body: explanations([ready({ explanation: older }), merged("mobile")]) },
      "POST /api/features/ENG-310/explanations": { status: 200, body: ready({ state: "explaining", explanation: older, startedAt: ago(0) }) },
    });
    const backend = await part("backend #12");
    expect(await within(backend).findByText("Before the latest commit")).toBeTruthy();
    expect(backend.textContent).toContain("Written from commit ddddddd, 1 d ago. The pull request has a newer commit since, which this may not describe.");
    expect(backend.textContent).toContain("Written by Claude from commit ddddddd, 1 d ago. That was before the pull request's latest commit.");
    // Not hidden: the text stays.
    expect(within(backend).getByText(WRITTEN.problem)).toBeTruthy();
    fireEvent.click(within(backend).getByRole("button", { name: "Explain again: backend #12" }));
    expect(await within(backend).findByText("Being written")).toBeTruthy();
    expect(asks(calls)).toEqual([{ repo: "example-org/backend", number: 12 }]);
  });

  it("says when the explanations could not be read with the page", async () => {
    open({ [EXPLAINED]: { status: 502, body: { error: "upstream", connector: "AWS" } } });
    const box = await card();
    expect(box.textContent).toContain("The explanations could not be read just now. They show again when the page is next read.");
  });

  it("says so while a run at work has yet to hand in its own, and offers nothing to click", async () => {
    open({ [EXPLAINED]: { status: 200, body: explanations([explained("backend"), merged("mobile", { waits: "Every agent slot is in use. Claude writes it when one is free." })]) } }, atWork());
    const backend = await part("backend #12");
    expect(await within(backend).findByText("Run at work")).toBeTruthy();
    expect(backend.textContent).toContain(
      "A run is at work on this pull request. It explains the fix itself, and that shows here as soon as the run hands it in.",
    );
    expect(within(backend).queryAllByRole("button")).toEqual([]);
    // Behind, with a run at work: marked, and the run writes it again.
    cleanup();
    open({ [EXPLAINED]: { status: 200, body: explanations([ready({ explanation: { ...WRITTEN, headSha: "d".repeat(40) } }), merged("mobile")]) } }, atWork());
    const moved = await part("backend #12");
    expect(await within(moved).findByText("Before the latest commit")).toBeTruthy();
    expect(moved.textContent).toContain("The run at work on it explains the fix again, and that shows here as soon as the run hands it in.");
    expect(within(moved).queryByRole("button", { name: "Explain again: backend #12" })).toBeNull();
  });

  it("marks Codex's verdict of an older commit, in the table and the evidence, and the Merge confirm names the pull request", async () => {
    const old = "e".repeat(40);
    const backend = repo({ repo: "backend" });
    const body = detail({
      repos: [
        { ...backend, evidence: { ...backend.evidence!, codex: { verdict: "approve", text: "Matches the plan.", at: ago(2 * HOUR), sha: old } } },
        repo({ repo: "mobile" }),
      ],
    });
    open({ [EXPLAINED]: { status: 200, body: explanations([ready(), ready({ repo: "mobile", pull: MOBILE_PULL, headSha: MOBILE_SHA, explanation: { ...WRITTEN, headSha: "f".repeat(40) } })]) } }, body);
    await title();
    const evidence = await screen.findByRole("region", { name: "Evidence for backend" });
    expect(evidence.textContent).toContain("Codex reviewed commit eeeeeee, 2 h ago. The pull request has a newer commit since, which it did not read.");
    expect((await screen.findByRole("region", { name: "Evidence for mobile" })).textContent).not.toContain("Before the latest commit");
    expect(within(screen.getByRole("table", { name: "Repositories" })).getAllByText("Before the latest commit")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 2 PRs" }));
    const confirm = screen.getByRole("group", { name: "Merge feature" });
    expect(confirm.textContent).toContain("backend #12: Codex's verdict was written before its latest commit.");
    expect(confirm.textContent).toContain("mobile #40: Claude's explanation was written before its latest commit.");
  });

  it("after a stopped run that pushed, the Merge confirm says once that the verdict and explanation are from before it", async () => {
    const old = "e".repeat(40);
    const backend = repo({ repo: "backend" });
    const body = detail({
      repos: [{ ...backend, evidence: { ...backend.evidence!, codex: { verdict: "approve", text: "Matches the plan.", at: ago(2 * HOUR), sha: old } } }],
      afterStop: { repo: backend.pull!.repo, number: backend.pull!.number, asked: "add to the pull request", pushed: true },
    });
    open({ [EXPLAINED]: { status: 200, body: explanations([ready({ explanation: { ...WRITTEN, headSha: old } })]) } }, body);
    await title();
    fireEvent.click(screen.getByRole("button", { name: /^Merge feature/ }));
    const lines = [...screen.getByRole("group", { name: "Merge feature" }).querySelectorAll("p")].map((line) => line.textContent ?? "");
    const stopped = lines.findIndex((line) => line.startsWith("The last run on backend #12 stopped"));
    expect(stopped).toBe(1);
    expect(lines[stopped]).toContain("what it pushed is merged too. Look at the checks of that commit first.");
    expect(lines[stopped]).not.toContain("Codex");
    expect(lines[stopped + 1]).toBe("backend #12: Codex's verdict and Claude's explanation are from before what that run pushed.");
    expect(lines.join(" ")).not.toContain("written before its latest commit");
  });

  it("marks nothing when the verdict names no commit, or the pull request's own", async () => {
    open({ [EXPLAINED]: { status: 200, body: explanations([ready(), merged("mobile")]) } });
    await title();
    expect((await screen.findByRole("region", { name: "Evidence for backend" })).textContent).not.toContain("Before the latest commit");
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 2 PRs" }));
    expect(screen.getByRole("group", { name: "Merge feature" }).textContent).not.toContain("latest commit");
  });

});

describe("the ticket page when alerts are off", () => {
  const going = () =>
    detail({
      status: "agent_working",
      runs: [{ runId: "r3", kind: "code", repo: "mobile", startedAt: ago(10 * MINUTE), endedAt: null, outcome: "running" }],
      can: { merge: [], mergeWait: null, answer: false, requestChanges: false },
    });
  /** The page inside a frame whose alerts stand as `alerts` says. */
  function openWith(alerts: AlertsHere, body: FeatureDetail) {
    signedIn();
    serve({
      "GET /api/features/ENG-310": { status: 200, body },
      "GET /api/features/ENG-310/files": { status: 200, body: files() },
      "GET /api/features/ENG-310/explanations": { status: 200, body: explanations([]) },
    });
    render(
      <AlertsContext.Provider value={alerts}>
        <ResourceProvider>
          <FeaturePage params={{ key: "ENG-310" }} />
        </ResourceProvider>
      </AlertsContext.Provider>,
    );
  }
  const line = () => screen.queryByRole("region", { name: "Alerts are off" });

  it("says so while a run goes, with a way to turn them on", async () => {
    const turnOn = vi.fn();
    openWith({ state: "off", offered: false, turnOn }, going());
    await title();
    expect(line()!.textContent).toContain(
      "Alerts are off in this browser, so nothing tells you when Claude asks or the run stops. Keep this page open, or turn them on.",
    );
    fireEvent.click(within(line()!).getByRole("button", { name: "Turn on alerts" }));
    expect(turnOn).toHaveBeenCalledTimes(1);
  });

  it("says nothing when they are on, blocked, offered under the top bar already, or when no run goes", async () => {
    for (const alerts of [
      { state: "on", offered: false },
      { state: "blocked", offered: false },
      { state: "off", offered: true },
    ] as const) {
      openWith({ ...alerts, turnOn: () => {} }, going());
      await title();
      expect(line()).toBeNull();
      cleanup();
    }
    openWith({ state: "off", offered: false, turnOn: () => {} }, detail());
    await title();
    expect(line()).toBeNull();
  });
});

describe("what the ticket's runs used", () => {
  const used = (costUsd: number | null, output: number, minutes: number, codex: SessionUsage[] = []) =>
    usageTotal([
      {
        company: "anthropic",
        step: "work",
        model: "claude-opus-5-5",
        effort: "max",
        costUsd,
        tokens: { input: 1_000, output, cacheRead: 900_000, cacheWrite: 40_000 },
        turns: null,
        ms: minutes * MINUTE,
      },
      ...codex,
    ]);
  const review = (model: string | null, costUsd: number | null): SessionUsage => ({
    company: "openai",
    step: "code_review",
    model,
    effort: "high",
    costUsd,
    tokens: { input: 16_000, output: 5_000, cacheRead: 30_000, cacheWrite: 0 },
    turns: 1,
    ms: 50_000,
  });
  const run = (runId: string, usage: UsageTotal | null) => ({
    runId,
    kind: "code" as const,
    repo: "web" as const,
    startedAt: ago(3 * HOUR),
    endedAt: ago(2 * HOUR),
    outcome: "pull_request" as const,
    usage,
  });

  it("says it in one line across the runs, with each run's share beside it", () => {
    render(<Runs runs={[run("bbbbbbbbbbb2", used(2.5, 20_000, 14)), run("bbbbbbbbbbb1", used(0.75, 60_000, 6))]} at={ago(0)} now={NOW} />);
    const card = screen.getByRole("region", { name: "Runs" });
    expect(card.querySelector(".side-runs__used")?.textContent).toBe(
      "Across 2 runs: $3.25 at API prices · 2M tokens · Claude worked 20 min",
    );
    expect(within(card.querySelector(".side-runs") as HTMLElement).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Web · implement1 h · opened a pull request · $2.50 · 961K tokens",
      "Web · implement1 h · opened a pull request · $0.75 · 1M tokens",
    ]);
    // One model, one row, on a subscription.
    const rows = within(screen.getByRole("list", { name: "By company and model" })).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual(["Anthropic · Opus 5.5 · Max effort2M tokens · $3.25 at API prices · On a subscription"]);
  });

  it("shows Codex beside Claude by company and model, and never adds their costs", () => {
    render(
      <Runs
        runs={[run("bbbbbbbbbbb2", used(2.5, 20_000, 14, [review("gpt-5.6-sol", 0.2)])), run("bbbbbbbbbbb1", used(0.75, 60_000, 6, [review(null, null)]))]}
        at={ago(0)}
        now={NOW}
      />,
    );
    const card = screen.getByRole("region", { name: "Runs" });
    expect(card.querySelector(".side-runs__used")?.textContent).toBe(
      "Across 2 runs: Anthropic $3.25 at API prices · OpenAI at least $0.20 at list prices · 2.1M tokens · Claude worked 20 min",
    );
    expect(within(card.querySelector(".side-runs") as HTMLElement).getAllByRole("listitem")[0]?.textContent).toBe(
      "Web · implement1 h · opened a pull request · Anthropic $2.50 · OpenAI $0.20 · 1M tokens",
    );
    const rows = within(screen.getByRole("list", { name: "By company and model" })).getAllByRole("listitem");
    expect(rows.map((row) => row.textContent)).toEqual([
      "Anthropic · Opus 5.5 · Max effort2M tokens · $3.25 at API prices · On a subscription",
      "OpenAI · gpt-5.6-sol · High effort51K tokens · $0.20 at list prices · Paid by the token",
      "OpenAI · Codex's default model · High effort51K tokens · price not known for this model · Paid by the token",
    ]);
    expect(card.textContent).not.toMatch(/\$3\.45/);
  });

  it("counts only the runs that recorded it, says so, and says nothing when none did", () => {
    render(<Runs runs={[run("bbbbbbbbbbb2", used(null, 20_000, 14)), run("bbbbbbbbbbb1", null)]} at={ago(0)} now={NOW} />);
    const line = screen.getByRole("region", { name: "Runs" }).querySelector(".side-runs__used");
    // No session said its cost: no cost, never $0.00.
    expect(line?.textContent).toBe("Across 1 of 2 runs: 961K tokens · Claude worked 14 min");
    cleanup();
    render(<Runs runs={[run("bbbbbbbbbbb1", null)]} at={ago(0)} now={NOW} />);
    expect(screen.getByRole("region", { name: "Runs" }).querySelector(".side-runs__used")).toBeNull();
  });
});

describe("Request changes with the code review's findings", () => {
  const shown = (id: string, severity: ShownFinding["severity"], title: string, outcome: ShownFinding["outcome"] = "left"): ShownFinding => ({
    id,
    severity,
    dimension: "bugs",
    title,
    place: `src/${id.toLowerCase()}.ts:1`,
    outcome,
  });
  const review = (findings: ShownFinding[], sha: string, sizes?: Record<string, number>, run = "0123456789ab"): PullFindings => ({
    by: "Codex · High effort",
    rubric: "ap-feature",
    rounds: 2,
    didNotRun: null,
    findings,
    open: findings.filter((each) => each.outcome === "left" && (each.severity === "critical" || each.severity === "high")).length,
    at: ago(HOUR),
    sha,
    review: run,
    sizes: sizes ?? Object.fromEntries(findings.map((each) => [each.id, 120])),
  });
  const withReview = (row: FeatureRepoRow, findings: PullFindings): FeatureRepoRow => ({ ...row, evidence: { ...row.evidence!, findings } });
  const BACKEND_REVIEW = review(
    [
      shown("F1", "low", "A log line is misspelt"),
      shown("F2", "high", "The cache never expires"),
      shown("F3", "critical", "The token is logged", "fixed"),
      shown("F4", "medium", "Two copies of the limit"),
      shown("F5", "critical", "Anyone can read the sections"),
    ],
    BACKEND_SHA,
  );
  const onePull = () => detail({ repos: [withReview(repo({ repo: "backend" }), BACKEND_REVIEW), repo({ repo: "mobile" })] });
  const boxes = () => within(screen.getByRole("region", { name: "From the code review" })).getAllByRole("checkbox") as HTMLInputElement[];
  const rowsOf = () => boxes().map((box) => `${box.checked ? "x" : " "} ${box.closest("label")?.textContent}`);
  const sentOf = (calls: ReturnType<typeof open>) => JSON.parse(String(calls.find((call) => call.method === "POST")?.body)) as Record<string, unknown>;
  const POSTED = { "POST /api/features/ENG-310/request-changes": { status: 200, body: { ok: true, restarted: true } } };

  it("lists the open findings the worst first, critical and high ticked, and sends them by id with an empty box", async () => {
    const calls = open(POSTED, onePull());
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    expect(screen.getByText("From the code review")).toBeTruthy();
    // The fixed one is not listed.
    expect(rowsOf()).toEqual([
      "x CriticalAnyone can read the sectionssrc/f5.ts:1",
      "x HighThe cache never expiressrc/f2.ts:1",
      "  MediumTwo copies of the limitsrc/f4.ts:1",
      "  LowA log line is misspeltsrc/f1.ts:1",
    ]);
    expect(screen.getByRole("textbox", { name: "Anything else? (optional)" })).toBeTruthy();
    expect(screen.getByText("2 findings go to the ticket, and Autopilot carries on in the open pull request.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send to Autopilot" }));
    expect(await screen.findByText(/^Sent\. The changes are on the ticket/)).toBeTruthy();
    const sent = sentOf(calls);
    expect(sent.text).toBe("");
    // Named with the review they were read from: the next run numbers its own from F1 again.
    expect(sent.findings).toEqual([{ repo: "example-org/backend", pull: 12, review: "0123456789ab", ids: ["F5", "F2"] }]);
  });

  it("sends the ids alone to an older API, whose page does not name the review", async () => {
    const { review: _named, ...older } = BACKEND_REVIEW;
    const calls = open(POSTED, detail({ repos: [withReview(repo({ repo: "backend" }), older)] }));
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Send to Autopilot" }));
    await screen.findByText(/^Sent\./);
    expect(sentOf(calls).findings).toEqual([{ repo: "example-org/backend", pull: 12, ids: ["F5", "F2"] }]);
  });

  it("takes a tick and a note, and wants words again once nothing is ticked", async () => {
    const calls = open(POSTED, onePull());
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.click(boxes()[2]!);
    fireEvent.change(screen.getByRole("textbox", { name: "Anything else? (optional)" }), { target: { value: "Keep the old route." } });
    expect(screen.getByText("3 findings and your note go to the ticket, and Autopilot carries on in the open pull request.")).toBeTruthy();
    // Nothing ticked: the card is as it always was.
    for (const box of boxes().filter((each) => each.checked)) fireEvent.click(box);
    fireEvent.change(screen.getByRole("textbox", { name: "What should change?" }), { target: { value: "" } });
    expect(screen.getByText("It goes to the ticket in Linear, and Autopilot carries on in the open pull request.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Send to Autopilot" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(boxes()[2]!);
    fireEvent.change(screen.getByRole("textbox", { name: "Anything else? (optional)" }), { target: { value: "Keep the old route." } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Autopilot" }));
    expect(await screen.findByText(/^Sent\./)).toBeTruthy();
    expect(sentOf(calls)).toMatchObject({ text: "Keep the old route.", findings: [{ repo: "example-org/backend", pull: 12, ids: ["F4"] }] });
  });

  it("groups two pull requests under their names, and says when a review is before the latest commit", async () => {
    const mobileReview = review([shown("F1", "high", "The list scrolls under the tab bar")], "c".repeat(40), undefined, "abcdef012345");
    const calls = open(POSTED, detail({ repos: [withReview(repo({ repo: "backend" }), BACKEND_REVIEW), withReview(repo({ repo: "mobile" }), mobileReview)] }));
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    const list = screen.getByRole("region", { name: "From the code review" });
    expect(within(list).getByText("backend #12")).toBeTruthy();
    expect(within(list).getByText("mobile #40")).toBeTruthy();
    // Only mobile's review read an older commit.
    expect(within(list).getAllByText("Reviewed before the latest commit: some may be fixed already.")).toHaveLength(1);
    expect(screen.getByText("3 findings go to the ticket, and Autopilot carries on in the open pull request.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send to Autopilot" }));
    await screen.findByText(/^Sent\./);
    expect(sentOf(calls).findings).toEqual([
      { repo: "example-org/backend", pull: 12, review: "0123456789ab", ids: ["F5", "F2"] },
      { repo: "example-org/mobile", pull: 40, review: "abcdef012345", ids: ["F1"] },
    ]);
  });

  it("sends every ticked finding in one press when they take several comments, and says so simply", async () => {
    const big = review([shown("F1", "critical", "One"), shown("F2", "high", "Two"), shown("F3", "high", "Three")], BACKEND_SHA, { F1: 1_800, F2: 1_800, F3: 1_800 });
    open(POSTED, detail({ repos: [withReview(repo({ repo: "backend" }), big)] }));
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    expect(screen.getByText("3 findings go to the ticket, and Autopilot carries on in the open pull request.")).toBeTruthy();
  });

  it("says before the press how many ticked findings do not fit, past what a run reads, and after it how many were not sent", async () => {
    const many = Array.from({ length: 23 }, (_, i) => shown(`F${i + 1}`, "high", `Finding ${i + 1}`));
    const big = review(many, BACKEND_SHA, Object.fromEntries(many.map((each) => [each.id, 1_800])));
    open({ "POST /api/features/ENG-310/request-changes": { status: 200, body: { ok: true, restarted: true, left: 3 } } }, detail({ repos: [withReview(repo({ repo: "backend" }), big)] }));
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    expect(screen.getByText("20 findings go to the ticket, and Autopilot carries on in the open pull request. 3 more do not fit in one request: send them after this.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send to Autopilot" }));
    expect(await screen.findByText(/3 ticked findings did not fit and were not sent: send them after this run\.$/)).toBeTruthy();
  });

  it("says how many stayed behind when the press was sent before and Autopilot is starting", async () => {
    open({ "POST /api/features/ENG-310/request-changes": { status: 200, body: { ok: true, restarted: false, starting: true, left: 1 } } }, onePull());
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Send to Autopilot" }));
    expect(await screen.findByText("Sent already. Autopilot is starting on it. 1 ticked finding did not fit and was not sent: send it after this run.")).toBeTruthy();
  });

  it("says so plainly when the review changed since the page was read, and keeps the card", async () => {
    open({ "POST /api/features/ENG-310/request-changes": { status: 409, body: { error: "the code review has changed" } } }, onePull());
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    fireEvent.click(screen.getByRole("button", { name: "Send to Autopilot" }));
    expect(await screen.findByText("Not sent. The code review has changed since this page was read. Look at the findings again, then send.")).toBeTruthy();
    expect(screen.getByText("From the code review")).toBeTruthy();
  });

  it("lists nothing for a review that did not run, or one with nothing open, and sends words only", async () => {
    const quiet = review([shown("F1", "high", "The cache never expires", "fixed")], BACKEND_SHA);
    const none = { ...review([], MOBILE_SHA), rounds: 0, didNotRun: "No Codex API key is set." };
    const calls = open(POSTED, detail({ repos: [withReview(repo({ repo: "backend" }), quiet), withReview(repo({ repo: "mobile" }), none)] }));
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Request changes" }));
    expect(screen.queryByText("From the code review")).toBeNull();
    expect(screen.queryByRole("region", { name: "From the code review" })).toBeNull();
    fireEvent.change(screen.getByRole("textbox", { name: "What should change?" }), { target: { value: "Use the shared card." } });
    fireEvent.click(screen.getByRole("button", { name: "Send to Autopilot" }));
    await screen.findByText(/^Sent\./);
    expect(Object.keys(sentOf(calls)).sort()).toEqual(["key", "text"]);
  });
});

describe("What GitHub needs", () => {
  const evidence = () => within(screen.getByRole("region", { name: "Evidence" }));

  it("lists each of GitHub's rules on an open pull request as met or missing, and says why Merge waits", async () => {
    open(
      {},
      detail({
        repos: [
          repo({
            repo: "backend",
            github: {
              rules: "some",
              needs: [
                { kind: "approvals", state: "missing", text: "Waiting on a review from sample-teammate" },
                { kind: "checks", state: "met", text: "Required check passed: test" },
                { kind: "behind", state: "unknown", text: "Up to date with main: not known just now" },
              ],
              blocks: "Waiting on a review from sample-teammate.",
              method: "merge",
            },
          }),
        ],
        can: { merge: [], mergeWait: "backend #12: Waiting on a review from sample-teammate.", answer: false, requestChanges: true },
      }),
    );
    await title();
    expect(evidence().getByRole("heading", { name: "What GitHub needs" })).toBeTruthy();
    const marks = evidence()
      .getAllByText(/Waiting on a review|Required check passed|Up to date with main/)
      .map((label) => [label.textContent, label.closest(".status")?.getAttribute("data-tone")]);
    expect(marks).toEqual([
      ["Waiting on a review from sample-teammate", "attention"],
      ["Required check passed: test", "success"],
      ["Up to date with main: not known just now", "neutral"],
    ]);
    expect(screen.queryByRole("button", { name: /Merge feature/ })).toBeNull();
    expect(screen.getByText("Merge waits. backend #12: Waiting on a review from sample-teammate.")).toBeTruthy();
  });

  it("is one quiet line on a branch without rules, and the merge is as it was", async () => {
    open({}, detail({ repos: [repo({ repo: "backend", github: { rules: "none", needs: [], blocks: null, method: "merge" } })] }));
    await title();
    expect(evidence().getByText("No merge rules on GitHub")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Merge feature · 2 PRs" })).toBeTruthy();
  });

  it("says when GitHub's rules could not be read, and shows nothing for a server that does not send them", async () => {
    open({}, detail({ repos: [repo({ repo: "backend", github: { rules: "unknown", needs: [], blocks: null, method: "merge" } }), repo({ repo: "mobile" })] }));
    await title();
    expect(evidence().getAllByRole("heading", { name: "What GitHub needs" })).toHaveLength(1);
    expect(evidence().getByText("GitHub's merge rules could not be read just now.")).toBeTruthy();
  });

  it("says before the merge how a pull request is merged where its repository allows no merge commits", async () => {
    const squashed = { repo: "example-org/mobile", number: 40, sha: MOBILE_SHA, method: "squash" as const };
    const calls = open(
      {
        "POST /api/features/ENG-310/merge": {
          status: 200,
          body: { merged: [{ repo: "example-org/mobile", number: 40 }], failed: null, untried: [], refused: null },
        },
      },
      detail({ repos: [repo({ repo: "mobile" })], can: { merge: [squashed], mergeWait: null, answer: false, requestChanges: true } }),
    );
    await title();
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 1 PR" }));
    expect(screen.getByText("GitHub allows no merge commits in mobile: mobile #40 is squashed into one commit.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Merge now" }));
    expect(await screen.findByText("Merged mobile #40.")).toBeTruthy();
    expect(calls.find((call) => call.method === "POST")?.body).toBe(JSON.stringify({ pulls: [squashed] }));
  });
});

describe("Merges and pull requests in your name", () => {
  const evidence = () => within(screen.getByRole("region", { name: "Evidence" }));
  const BEHIND = {
    rules: "some" as const,
    needs: [
      { kind: "checks" as const, state: "met" as const, text: "Required check passed: test" },
      { kind: "behind" as const, state: "missing" as const, text: "Behind main" },
    ],
    blocks: "Behind main.",
    method: "merge" as const,
  };

  it("says whose name each pull request carries on GitHub, and that GitHub lets the sender of one in Autopilot's name approve it", async () => {
    open(
      {},
      detail({
        repos: [repo({ repo: "backend", openedAs: { as: "person", login: "sample-dev" } }), repo({ repo: "mobile", openedAs: { as: "app" } })],
      }),
    );
    await title();
    expect(evidence().getByText("Opened on GitHub as sample-dev.")).toBeTruthy();
    expect(
      evidence().getByText(
        "Opened on GitHub in Autopilot's name, as nobody's GitHub permission was on hand. GitHub does not stop the person who sent it from approving it.",
      ),
    ).toBeTruthy();
    // No Approve here: that is not this page's to offer.
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });

  it("says nothing of it for a server that does not send it", async () => {
    open({}, detail({ repos: [repo({ repo: "backend" })] }));
    await title();
    expect(evidence().queryByText(/Opened on GitHub/)).toBeNull();
  });

  it("offers Update branch where GitHub needs the branch up to date, and says the checks run again", async () => {
    const calls = open(
      {
        "POST /api/features/ENG-310/update-branch": {
          status: 200,
          body: { updated: true, said: "backend #12 is being brought up to date with main. Its checks run again." },
        },
      },
      detail({
        repos: [repo({ repo: "backend", github: BEHIND, update: true })],
        can: { merge: [], mergeWait: "backend #12: Behind main.", answer: false, requestChanges: true },
      }),
    );
    await title();
    expect(screen.getByText("Merge waits. backend #12: Behind main.")).toBeTruthy();
    expect(evidence().getByText("Brings the base branch into it, in your name. Its checks run again after.")).toBeTruthy();
    fireEvent.click(evidence().getByRole("button", { name: "Update branch" }));
    expect(await evidence().findByText("backend #12 is being brought up to date with main. Its checks run again.")).toBeTruthy();
    const posted = calls.filter((call) => call.method === "POST" && call.url === "/api/features/ENG-310/update-branch");
    expect(posted.map((call) => JSON.parse(call.body ?? "null"))).toEqual([{ repo: "example-org/backend", number: 12, sha: BACKEND_SHA }]);
    // The page is read again, not reloaded.
    await waitFor(() => expect(calls.filter((call) => call.method === "GET" && call.url === "/api/features/ENG-310").length).toBeGreaterThan(1));
  });

  it("says why when the branch could not be updated", async () => {
    open(
      {
        "POST /api/features/ENG-310/update-branch": {
          status: 200,
          body: { updated: false, said: "It changed since this page read it. Look again before updating it." },
        },
      },
      detail({ repos: [repo({ repo: "backend", github: BEHIND, update: true })], can: { merge: [], mergeWait: "backend #12: Behind main.", answer: false, requestChanges: true } }),
    );
    await title();
    fireEvent.click(evidence().getByRole("button", { name: "Update branch" }));
    expect(await evidence().findByText("It changed since this page read it. Look again before updating it.")).toBeTruthy();
  });

  it("offers no Update branch where the server does not", async () => {
    open({}, detail({ repos: [repo({ repo: "backend", github: BEHIND })], can: { merge: [], mergeWait: "backend #12: Behind main.", answer: false, requestChanges: true } }));
    await title();
    expect(screen.queryByRole("button", { name: "Update branch" })).toBeNull();
  });

  it("offers no Merge but Sign in again, where Autopilot no longer holds the reader's GitHub permission", async () => {
    const posted = vi.spyOn(browser, "post").mockImplementation(() => {});
    open({}, detail({ can: { merge: [], mergeWait: "Sign in again to merge.", answer: false, requestChanges: true, asYou: "sign_in_again" } }));
    await title();
    expect(screen.queryByRole("button", { name: /Merge feature/ })).toBeNull();
    expect(screen.getByText("Sign in again to merge. A merge from here goes out in your name on GitHub.")).toBeTruthy();
    // Said one way: not as a wait as well.
    expect(screen.queryByText(/^Merge waits\./)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Sign in again" }));
    await waitFor(() => expect(posted).toHaveBeenCalledTimes(1));
    expect(posted.mock.calls[0]![0]).toBe("/auth/start");
  });
});

describe("the sample tickets in your name", () => {
  async function sampled(scenario: string | null, method: "GET" | "POST" = "GET", path = "/api/features/:key", body?: unknown) {
    const { DEVELOPMENT_SAMPLES } = await import("../src/sample/development");
    const route = DEVELOPMENT_SAMPLES.find((each) => each.method === method && each.path === path)!;
    return (await route.answer({ params: { key: "ENG-911" }, query: new URLSearchParams(), body, scenario })).body;
  }

  it("shows each state: in a person's name, in Autopilot's, behind with Update branch, and Sign in again to merge", async () => {
    const plain = (await sampled(null)) as FeatureDetail;
    const web = () => plain.repos.find((row) => row.repo === "web")!;
    expect(web().openedAs).toEqual({ as: "person", login: "sample-dev" });
    expect(((await sampled("opened-as-app")) as FeatureDetail).repos.find((row) => row.repo === "web")!.openedAs).toEqual({ as: "app" });

    const behind = (await sampled("github-behind")) as FeatureDetail;
    const row = behind.repos.find((each) => each.repo === "web")!;
    expect(row.update).toBe(true);
    expect(row.github!.needs).toContainEqual({ kind: "behind", state: "missing", text: "Behind main" });
    expect(behind.can.mergeWait).toBe(`web #${row.pull!.number}: Behind main.`);
    const ask = { repo: row.pull!.repo, number: row.pull!.number, sha: row.pull!.headSha };
    expect(await sampled("github-behind", "POST", "/api/features/:key/update-branch", ask)).toEqual({
      updated: true,
      said: `web #${row.pull!.number} is being brought up to date with main. Its checks run again.`,
    });
    const after = ((await sampled("github-behind")) as FeatureDetail).repos.find((each) => each.repo === "web")!;
    expect([after.update, after.checks, after.github!.blocks]).toEqual([undefined, "running", "Required checks still running: test and typecheck."]);

    const signIn = (await sampled("sign-in-to-merge")) as FeatureDetail;
    expect(signIn.can).toMatchObject({ merge: [], mergeWait: "Sign in again to merge.", asYou: "sign_in_again" });
  });
});

describe("Merge automatically on the ticket's page", () => {
  it("says by Merge that Autopilot merges it within a minute, in whose name, and Merge stays on offer", async () => {
    open({}, detail({ autoMerge: { waits: null, on: null, as: "sample-approver" } }));
    await title();
    expect(screen.getByText("Merge automatically is on: Autopilot merges it within a minute, in sample-approver's name, unless you merge it first.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Merge feature · 2 PRs" })).toBeTruthy();
  });

  it("says the one thing that holds it back, on which pull request", async () => {
    open({}, detail({ autoMerge: { waits: "Codex asked for changes.", on: "mobile #40", as: null } }));
    await title();
    expect(screen.getByText("Merge automatically waits: mobile #40: Codex asked for changes.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Merge feature · 2 PRs" })).toBeTruthy();
  });

  it("says nothing of it while the switch is off", async () => {
    open();
    await title();
    expect(screen.queryByText(/^Merge automatically/)).toBeNull();
  });

  it("says a part was merged by Autopilot, in whose name, and the thread tells it", async () => {
    const merged = repo({ repo: "backend", stage: "merged", autoMerged: { as: "sample-approver", at: new Date(Date.now() - 3_600_000).toISOString() } });
    open(
      {},
      detail({
        status: "merged",
        repos: [{ ...merged, pull: { ...merged.pull!, state: "merged" } }],
        thread: [
          {
            id: "auto-merge:example-org/backend#12",
            kind: "merged",
            who: { kind: "agent", name: "Autopilot", avatarUrl: null },
            text: "Autopilot merged it in sample-approver's name, once Codex had approved the code and its checks had passed. Nobody pressed Merge.",
            items: [],
            at: new Date(Date.now() - 3_600_000).toISOString(),
            merged: { repo: "example-org/backend", number: 12, as: "sample-approver" },
          },
        ],
        can: { ...detail().can, merge: [], requestChanges: false },
      }),
    );
    await title();
    expect(screen.getByText("Merged by Autopilot, in sample-approver's name")).toBeTruthy();
    expect(screen.getByText(/^Autopilot merged backend #12/)).toBeTruthy();
    expect(screen.getByText(/Nobody pressed Merge\.$/)).toBeTruthy();
  });

  it("puts the words together as the page says them", () => {
    expect(autoMergeWords({ waits: null, on: null, as: null })).toBe("Merge automatically is on: Autopilot merges it within a minute, as its GitHub App, unless you merge it first.");
    expect(autoMergeWords({ waits: "A check failed: test.", on: null, as: "sample-approver" })).toBe("Merge automatically waits: A check failed: test.");
  });
});
