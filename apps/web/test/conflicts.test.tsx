// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceProvider } from "../src/api/resource";
import type {
  ConflictFix,
  ConflictResult,
  FeatureConflicts,
  FeatureDetail,
  FeatureMergeResult,
  FeatureRepoRow,
  PullConflict,
} from "../src/api/types";
import { stoppedWords } from "../src/screens/feature/ConflictCard";
import { CONFLICTS_POLL_MS, fixingWords, viewOf } from "../src/screens/feature/conflicts";
import { FeaturePage } from "../src/screens/feature/FeaturePage";
import { MERGE_BUTTON, mergeFormOf } from "../src/screens/feature/MergeConfirm";
import { HOUR, MINUTE, NOW, ago, held, resetBrowser, serve, signedIn, type Reply } from "./support";

/**
 * Feature detail's Merge conflicts: what the page shows of a pull request that conflicts with
 * its base branch, the fix asked for alone, and the steps of a Merge that fixes first.
 */

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  resetBrowser();
  vi.unstubAllGlobals();
});

/** The backend pull request's head when it conflicts, and after the fix's merge commit. */
const BEFORE = "a".repeat(40);
const FIXED = "c".repeat(40);
const MOBILE_SHA = "b".repeat(40);

const BACKEND = { repo: "example-org/backend", number: 12, url: "https://example.com/pull/12", state: "open" } as const;
const MOBILE = { repo: "example-org/mobile", number: 40, url: "https://example.com/pull/40", state: "open" } as const;

function row(repo: "backend" | "mobile", headSha: string = repo === "backend" ? BEFORE : MOBILE_SHA): FeatureRepoRow {
  const pull = repo === "backend" ? BACKEND : MOBILE;
  return {
    repo,
    stage: "ready_to_merge",
    pull: {
      ...pull,
      title: "ENG-310 sections",
      draft: false,
      branch: "autopilot/eng-310-sections",
      headSha,
      files: 6,
      additions: 120,
      deletions: 14,
      mergeable: true,
    },
    checks: "passed",
    checksStale: false,
    checksNote: "2 of 2 passed",
    review: "approved",
    reviewBy: "codex",
    deploy: null,
    evidence: null,
  };
}

const MERGE_BACKEND = { repo: BACKEND.repo, number: 12, sha: BEFORE };

/** ENG-310 with its backend pull request ready to merge, as far as its checks go. */
function detail(over: Partial<FeatureDetail> = {}): FeatureDetail {
  return {
    key: "ENG-310",
    title: "Dashboard: load Project Hub sections from API",
    url: "https://example.com/linear/ENG-310",
    status: "needs_you",
    state: "In Review",
    doneEarly: false,
    longThread: false,
    repos: [row("backend")],
    thread: [],
    runs: [{ runId: "r1", kind: "code", repo: "backend", startedAt: ago(2 * HOUR), endedAt: ago(HOUR), outcome: "pull_request" }],
    questions: [],
    stopped: null,
    can: { merge: [MERGE_BACKEND], mergeWait: null, answer: false, requestChanges: true },
    ages: { linear: ago(10_000), github: ago(40_000), readiness: ago(5 * MINUTE) },
    generatedAt: ago(MINUTE),
    ...over,
  };
}

/** The backend pull request, conflicting with main and untouched, unless `over` says otherwise. */
function conflict(over: Partial<PullConflict> = {}): PullConflict {
  return { repo: "backend", pull: BACKEND, headSha: BEFORE, base: "main", conflicting: true, blocked: null, fix: null, ...over };
}

function conflicts(pulls: PullConflict[] = [conflict()], over: Partial<FeatureConflicts> = {}): FeatureConflicts {
  return { key: "ENG-310", pulls, canFix: true, generatedAt: ago(0), ...over };
}

/** A fix of the backend pull request's conflicts: at work, asked for alone, unless `over` says otherwise. */
function fix(over: Partial<ConflictFix> = {}): ConflictFix {
  return {
    state: "fixing",
    by: "sample-approver",
    model: "claude-sonnet-5-6",
    effort: "high",
    startedAt: ago(0),
    endedAt: null,
    log: "agent-0123abcd",
    fromSha: BEFORE,
    result: null,
    error: null,
    merge: null,
    ...over,
  };
}

/** What the fix did, once its merge commit is on the branch. */
const RESULT: ConflictResult = {
  headSha: FIXED,
  base: "main",
  baseSha: "d".repeat(40),
  summary: "main renamed the handler, and the pull request routed to it. The route now uses the new name.",
  files: [
    { path: "api/routes.go", conflicted: true, note: "Routes /sections to the renamed handler." },
    { path: "api/old.go", conflicted: true, note: "", took: "base" },
    { path: "api/sections_test.go", conflicted: false, note: "Calls the handler by its new name." },
  ],
  checks: [
    { command: "go build ./...", outcome: "passed", note: "" },
    { command: "make e2e", outcome: "not_run", note: "It needs a device." },
  ],
  at: ago(-4 * MINUTE),
};

const done = (over: Partial<ConflictFix> = {}) => fix({ state: "fixed", endedAt: RESULT.at, result: RESULT, ...over });
/** The pull request once GitHub shows the fix's commit. */
const after = (over: Partial<PullConflict> = {}) => conflict({ headSha: FIXED, conflicting: false, ...over });

const FEATURE = "/api/features/ENG-310";
const CONFLICTS = `${FEATURE}/conflicts`;

function open(routes: Record<string, Reply | Reply[]> = {}, body: FeatureDetail | Reply[] = detail()) {
  signedIn();
  const calls = serve({
    [`GET ${FEATURE}`]: Array.isArray(body) ? body : { status: 200, body },
    [`GET ${FEATURE}/files`]: { status: 200, body: { key: "ENG-310", title: "", pulls: [], generatedAt: ago(0) } },
    [`GET ${FEATURE}/explanations`]: { status: 200, body: { key: "ENG-310", pulls: [], canExplain: true, generatedAt: ago(0) } },
    ...routes,
  });
  render(
    <ResourceProvider>
      <FeaturePage params={{ key: "ENG-310" }} />
    </ResourceProvider>,
  );
  const reads = (url: string) => calls.filter((call) => call.method === "GET" && call.url === url).length;
  const posts = () => calls.filter((call) => call.method === "POST").map((call) => [call.url, JSON.parse(call.body ?? "null")] as const);
  return { calls, reads, posts };
}

const title = () => screen.findByRole("heading", { level: 1, name: "Dashboard: load Project Hub sections from API" });
const card = () => screen.findByRole("region", { name: "Merge conflicts" });
const noCard = () => screen.queryByRole("region", { name: "Merge conflicts" });

/** Moves the clock on, and has the tab looked at again: what refreshes by itself is read again. */
async function tick(to: number) {
  vi.setSystemTime(to);
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

/** Moves the clock on with the page in view all along: each region asks again only when its own time has come. */
async function later(to: number) {
  vi.setSystemTime(to);
  // The reader looks at the clock once a second.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1_200));
  });
}

/** The step with that label, and whether it is the one under way. */
const step = (box: HTMLElement, label: string) => within(box).getByText(label).closest("li")!;
const stepNow = (box: HTMLElement) => box.querySelector('li[aria-current="step"]')?.textContent ?? null;
/** What stands in the Merge button's place in the page's header. */
const inPlace = () => document.querySelector(".conflicts-now")?.textContent ?? null;

const answered = (over: Partial<FeatureMergeResult> = {}): FeatureMergeResult => ({ merged: [], failed: null, untried: [], refused: null, ...over });

describe("Feature detail's Merge conflicts", () => {
  it("shows no card while nothing conflicts, nor when the server has none to give", async () => {
    const quiet = open({ [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([conflict({ conflicting: false })]) } });
    await title();
    await waitFor(() => expect(quiet.reads(CONFLICTS)).toBe(1));
    expect(noCard()).toBeNull();
    // GitHub has not worked it out yet: nothing is said of a conflict nobody knows of.
    cleanup();
    resetBrowser();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const unknown = open({ [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([conflict({ conflicting: null })]) } });
    await title();
    await waitFor(() => expect(unknown.reads(CONFLICTS)).toBe(1));
    expect(noCard()).toBeNull();

    // A server from before this answers 404: no card, no failure, and Merge is sent as it always was.
    cleanup();
    resetBrowser();
    const older = open({ [`POST ${FEATURE}/merge`]: { status: 200, body: answered({ merged: [{ repo: BACKEND.repo, number: 12 }] }) } });
    await title();
    await waitFor(() => expect(older.reads(CONFLICTS)).toBe(1));
    expect(noCard()).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 1 PR" }));
    fireEvent.click(screen.getByRole("button", { name: "Merge now" }));
    expect(await screen.findByText("Merged backend #12.")).toBeTruthy();
    expect(older.posts()).toEqual([[`${FEATURE}/merge`, { pulls: [MERGE_BACKEND] }]]);
  });

  it("has Merge feature as the one control while the page offers a merge: no button on the card, the model picked in the confirm", async () => {
    const answer = held();
    const { posts } = open({
      [`GET ${CONFLICTS}`]: { status: 200, body: conflicts() },
      [`POST ${FEATURE}/merge`]: answer.reply,
    });
    const box = await card();
    expect(box.textContent).toContain("backend #12 has merge conflicts with main, so GitHub cannot merge it.");
    expect(box.textContent).toContain("Merge feature fixes them first, then merges by itself.");
    expect(box.textContent).toContain("Nothing is rebased or pushed over.");
    expect(within(box).queryByRole("button")).toBeNull();
    expect(within(box).queryByRole("combobox")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 1 PR" }));
    const confirm = screen.getByRole("group", { name: "Merge feature" });
    expect(confirm.textContent).toContain("Merge 1 pull request: backend #12. Nothing is merged until the conflicts are fixed.");
    expect(confirm.textContent).toContain(
      "backend #12 has merge conflicts with main. Claude fixes them first, then Autopilot merges it by itself once the checks on the fix's commit have passed. The fix's commit goes on top, and that is what gets merged.",
    );
    expect(confirm.textContent).not.toContain("the commit this page shows");
    // Sonnet 5.6 at high effort unless the person picks.
    const model = within(confirm).getByRole("combobox", { name: "Model for the fix" }) as HTMLSelectElement;
    const effort = within(confirm).getByRole("combobox", { name: "Effort for the fix" }) as HTMLSelectElement;
    expect([model.value, effort.value]).toEqual(["claude-sonnet-5-6", "high"]);
    fireEvent.change(model, { target: { value: "claude-opus-5-6" } });
    fireEvent.change(effort, { target: { value: "max" } });
    expect(posts()).toEqual([]);
    fireEvent.click(within(confirm).getByRole("button", { name: "Fix conflicts and merge" }));
    await waitFor(() => expect(posts()).toEqual([[`${FEATURE}/merge`, { pulls: [MERGE_BACKEND], model: "claude-opus-5-6", effort: "max" }]]));
  });

  it("fixes a conflict alone where the page offers no merge, with the model and effort picked", async () => {
    const fixing = conflict({ fix: fix({ model: "claude-opus-5-6", effort: "max" }) });
    const { reads, posts } = open(
      {
        [`GET ${CONFLICTS}`]: [
          { status: 200, body: conflicts() },
          { status: 200, body: conflicts([fixing]) },
          { status: 200, body: conflicts([after({ fix: done({ model: "claude-opus-5-6", effort: "max" }) })]) },
        ],
        [`POST ${CONFLICTS}`]: { status: 200, body: { ...fixing, refused: null } },
      },
      detail({ can: { merge: [], mergeWait: "backend #12: Checks are still running: build.", answer: false, requestChanges: true } }),
    );
    const box = await card();
    expect(box.textContent).toContain("Claude can merge main into the branch, resolve what conflicts, and build and test the result.");
    const model = within(box).getByRole("combobox", { name: "Model for the fix" }) as HTMLSelectElement;
    const effort = within(box).getByRole("combobox", { name: "Effort for the fix" }) as HTMLSelectElement;
    expect([model.value, effort.value]).toEqual(["claude-sonnet-5-6", "high"]);
    expect(within(box).getAllByRole("button").map((button) => button.textContent)).toEqual(["Fix conflicts"]);

    fireEvent.change(model, { target: { value: "claude-opus-5-6" } });
    fireEvent.change(effort, { target: { value: "max" } });
    fireEvent.click(within(box).getByRole("button", { name: "Fix conflicts" }));
    expect(await within(box).findByText("Fixing conflicts")).toBeTruthy();
    expect(posts()).toEqual([[CONFLICTS, { repo: BACKEND.repo, number: 12, sha: BEFORE, model: "claude-opus-5-6", effort: "max" }]]);
    expect(box.textContent).toContain("Claude (Opus 5.6 · Max effort) is merging main into the branch and resolving what conflicts. It takes a few minutes.");
    expect(within(box).getByRole("link", { name: "Open the log" }).getAttribute("href")).toBe("/runners/agent-0123abcd");
    // No merge on offer: nothing is said of pressing one.
    expect(box.textContent).not.toContain("press Merge feature now");
    expect(inPlace()).toBeNull();

    // The click's answer has the page read again, as every action does: the ticket, and these
    // conflicts once. Then they are read every few seconds until the fix is over.
    await waitFor(() => expect(reads(CONFLICTS)).toBe(2));
    await waitFor(() => expect(reads(FEATURE)).toBe(2));
    const clock = NOW + CONFLICTS_POLL_MS + 1_000;
    await later(clock);
    await waitFor(() => expect(reads(CONFLICTS)).toBe(3));
    expect(await within(box).findByText("Conflicts fixed")).toBeTruthy();
    expect(box.textContent).toContain("backend #12 no longer conflicts with main. Look at the fix, then merge.");
    expect(within(box).getByText(RESULT.summary)).toBeTruthy();
    const files = within(box).getAllByRole("listitem").map((item) => item.textContent);
    expect(files).toEqual([
      "api/routes.goRoutes /sections to the renamed handler.",
      "api/old.go Took main's side as it was.",
      "api/sections_test.goCalls the handler by its new name. No conflict: changed with the fix.",
      "Passedgo build ./...",
      "Not runmake e2eIt needs a device.",
    ]);
    expect(box.textContent).toContain("Fixed by Claude (Opus 5.6 · Max effort) in commit ccccccc");
    expect(box.textContent).toContain("main merged into the branch. Nothing was rebased or pushed over.");
    // The fix changed the pull request, with the page in view and nobody pressing anything: the
    // ticket is read again, a minute before its own time. What the card just read stands.
    await waitFor(() => expect(reads(FEATURE)).toBe(3));
    expect(reads(CONFLICTS)).toBe(3);
    // Fixed: it is asked no more often than the page.
    const asked = reads(CONFLICTS);
    await later(clock + CONFLICTS_POLL_MS + 1_000);
    expect(reads(CONFLICTS)).toBe(asked);
  });

  it("fixes the conflicts first when Merge is pressed, then merges by itself, showing each step in the button's place", async () => {
    const answer = held();
    const merging = (note: string | null) => ({ state: "waiting" as const, note, at: null });
    const waiting = "backend #12, on the fix's commit: Checks are still running: build.";
    const { reads, posts } = open({
      [`GET ${CONFLICTS}`]: [
        { status: 200, body: conflicts() },
        { status: 200, body: conflicts([conflict({ fix: fix({ merge: merging("Autopilot merges once the conflicts are fixed.") }) })]) },
        { status: 200, body: conflicts([after({ fix: done({ merge: merging(waiting) }) })]) },
        {
          status: 200,
          body: conflicts([
            after({ pull: { ...BACKEND, state: "merged" }, conflicting: null, fix: done({ merge: { state: "merged", note: null, at: ago(-6 * MINUTE) } }) }),
          ]),
        },
      ],
      [`POST ${FEATURE}/merge`]: answer.reply,
    });
    const box = await card();
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 1 PR" }));
    // The confirm says what Merge does about the conflict.
    expect(screen.getByText(/^backend #12 has merge conflicts with main\. Claude fixes them first/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Fix conflicts and merge" }));

    // On its way: working on the merge, where the button was.
    await waitFor(() => expect(inPlace()).toBe("Working on the merge"));
    expect(screen.queryByRole("button", { name: "Merge feature · 1 PR" })).toBeNull();
    expect(stepNow(box)).toBe("Now: Working on the merge");
    expect(within(box).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Now: Working on the merge",
      "To come: Merge conflict detected",
      "To come: Fixing the conflicts",
      "To come: Merging",
      "To come: Merged",
    ]);

    // The server met the conflict and started the fix: nothing is merged yet.
    await act(async () => answer.give({ status: 200, body: answered({ fixing: [{ repo: BACKEND.repo, number: 12 }] }) }));
    expect(posts()).toEqual([[`${FEATURE}/merge`, { pulls: [MERGE_BACKEND], model: "claude-sonnet-5-6", effort: "high" }]]);
    expect(
      await screen.findByText("Merge conflict detected in backend #12. Autopilot fixes it first, then merges once the fix's checks have passed."),
    ).toBeTruthy();
    await waitFor(() => expect(inPlace()).toBe("Fixing conflicts"));
    expect(screen.queryByRole("button", { name: "Merge feature · 1 PR" })).toBeNull();
    expect(step(box, "Working on the merge").textContent).toBe("Done: Working on the merge");
    expect(step(box, "Merge conflict detected").textContent).toBe("Done: Merge conflict detectedbackend #12 conflicts with main.");
    expect(stepNow(box)).toContain("Now: Fixing the conflicts");
    // The way to the fix's log, once its task is known.
    await waitFor(() => expect(reads(CONFLICTS)).toBe(2));
    expect((await within(box).findByRole("link", { name: "Open the log" })).getAttribute("href")).toBe("/runners/agent-0123abcd");
    expect(stepNow(box)).toContain("Claude (Sonnet 5.6 · High effort) is merging main into the branch and resolving what conflicts.");

    // Fixed: it merges once the checks on the fix's commit have passed, and says what it waits on.
    let clock = NOW;
    await waitFor(async () => {
      clock += CONFLICTS_POLL_MS + 1_000;
      await tick(clock);
      expect(reads(CONFLICTS)).toBe(3);
    });
    await waitFor(() => expect(inPlace()).toBe("Merging"));
    expect(step(box, "Fixed the conflicts").textContent).toBe("Done: Fixed the conflictsCommit ccccccc is on the branch. Open the log");
    expect(stepNow(box)).toBe(`Now: Merging${waiting}`);
    expect(within(box).getByText(RESULT.summary)).toBeTruthy();

    // Merged, with nobody pressing anything more.
    const pageReads = reads(FEATURE);
    await waitFor(async () => {
      clock += CONFLICTS_POLL_MS + 1_000;
      await tick(clock);
      expect(reads(CONFLICTS)).toBe(4);
    });
    await waitFor(() => expect(inPlace()).toBeNull());
    expect(stepNow(box)).toBeNull();
    expect(step(box, "Merged").textContent).toMatch(/^Done: Merged/);
    expect(within(box).getAllByRole("listitem").slice(0, 5).map((item) => item.textContent?.split(":")[0])).toEqual(["Done", "Done", "Done", "Done", "Done"]);
    await waitFor(() => expect(reads(FEATURE)).toBeGreaterThan(pageReads));
    // The page says that it happened, where the press's words stood, as a press that merges does.
    expect(await screen.findByText("Merged backend #12.")).toBeTruthy();
    expect(screen.queryByText(/Autopilot fixes it first/)).toBeNull();
  });

  it("shows the steps when GitHub finds the conflict only at the press", async () => {
    const { posts } = open({
      [`GET ${CONFLICTS}`]: [
        { status: 200, body: conflicts([conflict({ conflicting: null })]) },
        { status: 200, body: conflicts([conflict({ fix: fix({ merge: { state: "waiting", note: null, at: null } }) })]) },
      ],
      [`POST ${FEATURE}/merge`]: { status: 200, body: answered({ fixing: [{ repo: BACKEND.repo, number: 12 }] }) },
    });
    await title();
    expect(noCard()).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 1 PR" }));
    expect(screen.queryByText(/has merge conflicts/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Merge now" }));
    const box = await card();
    // No conflict was on the page to pick for: the server's own default runs the fix.
    expect(posts()).toEqual([[`${FEATURE}/merge`, { pulls: [MERGE_BACKEND] }]]);
    expect(stepNow(box)).toContain("Now: Fixing the conflicts");
    await waitFor(() => expect(inPlace()).toBe("Fixing conflicts"));
  });

  it("says why the fix failed after a Merge press, merges nothing, and tries again through Merge", async () => {
    const why = "Conflict markers are still in 1 file: api/routes.go. Nothing was pushed.";
    const failed = fix({
      state: "failed",
      endedAt: ago(0),
      error: why,
      merge: { state: "stopped", note: "The conflicts were not fixed, so nothing was merged.", at: ago(0) },
    });
    const { posts } = open({
      [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([conflict({ fix: failed })]) },
      [`POST ${FEATURE}/merge`]: { status: 200, body: answered({ fixing: [{ repo: BACKEND.repo, number: 12 }] }) },
    });
    const box = await card();
    expect(step(box, "Could not fix the conflicts").textContent).toBe(`Stopped: Could not fix the conflicts${why} Open the log`);
    expect(step(box, "Merging").textContent).toBe("To come: Merging");
    expect(stepNow(box)).toBeNull();
    // Nothing is in the button's place: Merge is there to press again.
    expect(inPlace()).toBeNull();
    expect(screen.getByRole("button", { name: "Merge feature · 1 PR" })).toBeTruthy();

    // Try again is Merge again, the one button on the card: the fix first, on the model and effort picked in the confirm.
    expect(within(box).getAllByRole("button").map((button) => button.textContent)).toEqual(["Try again"]);
    expect(within(box).queryByRole("combobox")).toBeNull();
    fireEvent.click(within(box).getByRole("button", { name: "Try again" }));
    const confirm = await screen.findByRole("group", { name: "Merge feature" });
    fireEvent.change(within(confirm).getByRole("combobox", { name: "Model for the fix" }), { target: { value: "claude-opus-5-6" } });
    fireEvent.click(within(confirm).getByRole("button", { name: "Fix conflicts and merge" }));
    await waitFor(() => expect(posts()).toEqual([[`${FEATURE}/merge`, { pulls: [MERGE_BACKEND], model: "claude-opus-5-6", effort: "high" }]]));
    await waitFor(() => expect(stepNow(box)).toContain("Now: Fixing the conflicts"));
  });

  it("says why the merge stopped after a fix, and leaves the fix to read", async () => {
    const why = "A check the fix ran did not pass (go test ./...). Look at the fix, then press Merge.";
    const stopped = done({ merge: { state: "stopped", note: why, at: ago(0) } });
    open(
      { [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([after({ fix: stopped })]) } },
      detail({ repos: [row("backend", FIXED)], can: { merge: [{ ...MERGE_BACKEND, sha: FIXED }], mergeWait: null, answer: false, requestChanges: true } }),
    );
    const box = await card();
    expect(step(box, "Fixed the conflicts").textContent).toContain("Done: Fixed the conflicts");
    expect(step(box, "Not merged").textContent).toBe(`Stopped: Not merged${why}`);
    expect(step(box, "Merged").textContent).toBe("To come: Merged");
    expect(inPlace()).toBeNull();
    expect(within(box).getByText(RESULT.summary)).toBeTruthy();
    // Try again opens the page's merge, which no longer has a conflict to speak of.
    fireEvent.click(within(box).getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: "Merge now" })).toBeTruthy();
    expect(screen.queryByText(/Claude fixes them first/)).toBeNull();
  });

  it("says why a fix asked for alone failed, and tries again through Merge where the page offers one", async () => {
    const failed = conflict({ fix: fix({ state: "failed", endedAt: ago(0), error: "Nothing was pushed." }) });
    open({ [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([failed]) } });
    const box = await card();
    expect(within(box).getByText("Could not fix")).toBeTruthy();
    expect(within(box).getAllByRole("button").map((button) => button.textContent)).toEqual(["Try again"]);
    fireEvent.click(within(box).getByRole("button", { name: "Try again" }));
    const confirm = await screen.findByRole("group", { name: "Merge feature" });
    expect(within(confirm).getByRole("button", { name: "Fix conflicts and merge" })).toBeTruthy();
  });

  it("says why a fix asked for alone failed, asks again on Try again, and says why Claude was not asked", async () => {
    const failed = conflict({ fix: fix({ state: "failed", endedAt: ago(0), error: "Claude could not put the two sides together, so nothing was pushed. Both sides rewrite the greeting." }) });
    const busy = "Every agent slot is in use: 2 of 2. Try again when a run ends.";
    const { posts } = open(
      {
        [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([failed]) },
        [`POST ${CONFLICTS}`]: { status: 200, body: { ...failed, refused: busy } },
      },
      detail({ can: { merge: [], mergeWait: "backend #12: Checks are still running: build.", answer: false, requestChanges: true } }),
    );
    const box = await card();
    expect(within(box).getByText("Could not fix")).toBeTruthy();
    expect(box.textContent).toContain("Claude could not put the two sides together, so nothing was pushed. Both sides rewrite the greeting.");
    expect(within(box).getByRole("link", { name: "Open the log" })).toBeTruthy();
    fireEvent.click(within(box).getByRole("button", { name: "Try again" }));
    expect((await within(box).findByRole("alert")).textContent).toContain(`Claude was not asked. ${busy}`);
    expect(posts()).toEqual([[CONFLICTS, { repo: BACKEND.repo, number: 12, sha: BEFORE, model: "claude-sonnet-5-6", effort: "high" }]]);
  });

  it("names a fix by the model it ran on, one no longer offered too, and asks again on a model offered now", async () => {
    // Fixed on Sonnet 5.5, before the upgrade; a later failure on it, asked for again.
    const earlier = { model: "claude-sonnet-5-5", effort: "xhigh" } as const;
    open({ [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([after({ fix: done(earlier) })]) } }, detail({ can: { merge: [], mergeWait: "backend #12: Checks are still running: build.", answer: false, requestChanges: true } }));
    expect((await card()).textContent).toContain("Fixed by Claude (Sonnet 5.5 · Extra high effort) in commit ccccccc");
    cleanup();

    const failed = conflict({ fix: fix({ ...earlier, state: "failed", endedAt: ago(0), error: "Nothing was pushed." }) });
    const { posts } = open(
      {
        [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([failed]) },
        [`POST ${CONFLICTS}`]: { status: 200, body: { ...failed, refused: "Every agent slot is in use: 2 of 2. Try again when a run ends." } },
      },
      detail({ can: { merge: [], mergeWait: "backend #12: Checks are still running: build.", answer: false, requestChanges: true } }),
    );
    const box = await card();
    const model = within(box).getByRole("combobox", { name: "Model for the fix" }) as HTMLSelectElement;
    expect([...model.options].map((option) => option.textContent)).toEqual(["Opus 5.6", "Sonnet 5.6", "Haiku 5.5"]);
    fireEvent.click(within(box).getByRole("button", { name: "Try again" }));
    await within(box).findByRole("alert");
    expect(posts()).toEqual([[CONFLICTS, { repo: BACKEND.repo, number: 12, sha: BEFORE, model: "claude-sonnet-5-6", effort: "high" }]]);
  });

  it("says why Autopilot does not fix one, and offers the fix alone where the page has no merge to offer", async () => {
    const blocked = "Autopilot did not open it: fix its conflicts on GitHub.";
    open({ [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([conflict({ blocked })]) } });
    const theirs = await card();
    expect(theirs.textContent).toContain("backend #12 has merge conflicts with main, so GitHub cannot merge it.");
    expect(theirs.textContent).toContain(blocked);
    expect(within(theirs).queryByRole("button")).toBeNull();
    expect(within(theirs).queryByRole("combobox")).toBeNull();
    // The merge's confirm promises no fix for it.
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 1 PR" }));
    expect(screen.queryByText(/Claude fixes them first/)).toBeNull();
    expect(screen.getByRole("button", { name: "Merge now" })).toBeTruthy();

    cleanup();
    resetBrowser();
    open({ [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([conflict()], { canFix: false }) } });
    const nowhere = await card();
    expect(nowhere.textContent).toContain("Autopilot has nowhere to keep a fix yet, so it cannot fix them.");
    expect(within(nowhere).queryByRole("button")).toBeNull();

    // Checks still run, so the page offers no merge: the conflicts can be fixed meanwhile.
    cleanup();
    resetBrowser();
    open(
      { [`GET ${CONFLICTS}`]: { status: 200, body: conflicts() } },
      detail({ can: { merge: [], mergeWait: "backend #12: Checks are still running: build.", answer: false, requestChanges: true } }),
    );
    const alone = await card();
    expect(alone.textContent).toContain("Claude can merge main into the branch, resolve what conflicts, and build and test the result.");
    expect(within(alone).getByRole("button", { name: "Fix conflicts" })).toBeTruthy();
    expect(within(alone).queryByRole("button", { name: "Fix conflicts only" })).toBeNull();
  });

  it("says so when a second pull request's fix could not be started with the first's", async () => {
    const mobile: PullConflict = { repo: "mobile", pull: MOBILE, headSha: MOBILE_SHA, base: "main", conflicting: true, blocked: null, fix: null };
    const why = "It has merge conflicts with its base branch. Autopilot could not start fixing them: Claude is not connected.";
    open(
      {
        [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([conflict(), mobile]) },
        [`POST ${FEATURE}/merge`]: {
          status: 200,
          body: answered({ fixing: [{ repo: BACKEND.repo, number: 12 }], failed: { repo: MOBILE.repo, number: 40, reason: why, conflict: true } }),
        },
      },
      detail({
        repos: [row("backend"), row("mobile")],
        can: { merge: [MERGE_BACKEND, { repo: MOBILE.repo, number: 40, sha: MOBILE_SHA }], mergeWait: null, answer: false, requestChanges: true },
      }),
    );
    const box = await card();
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 2 PRs" }));
    fireEvent.click(screen.getByRole("button", { name: "Fix conflicts and merge" }));
    const said = await screen.findByText(/Merge conflict detected in backend #12\./);
    expect(said.textContent).toBe(
      `Merge conflict detected in backend #12. Autopilot fixes it first, then merges once the fix's checks have passed. mobile #40 was not merged. ${why}`,
    );
    expect(said.closest('[role="alert"]')).not.toBeNull();
    // The first's fix shows its steps; the second still says it conflicts.
    await waitFor(() => expect(stepNow(within(box).getByRole("region", { name: "backend #12" }))).toContain("Now: Fixing the conflicts"));
    expect(within(box).getByRole("region", { name: "mobile #40" }).textContent).toContain("mobile #40 has merge conflicts with main");
  });

  it("heads each part by its repository when the ticket has several pull requests, and shows only those with something to say", async () => {
    const mobile: PullConflict = { repo: "mobile", pull: MOBILE, headSha: MOBILE_SHA, base: "main", conflicting: false, blocked: null, fix: null };
    const { posts } = open(
      {
        [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([conflict(), mobile]) },
        [`POST ${CONFLICTS}`]: { status: 200, body: { ...conflict({ fix: fix() }), refused: null } },
      },
      detail({
        repos: [row("backend"), row("mobile")],
        can: { merge: [], mergeWait: "mobile #40: Checks are still running: build.", answer: false, requestChanges: true },
      }),
    );
    const box = await card();
    expect(within(box).getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["backend #12"]);
    const part = within(box).getByRole("region", { name: "backend #12" });
    fireEvent.click(within(part).getByRole("button", { name: "Fix conflicts: backend #12" }));
    expect(await within(part).findByText("Fixing conflicts")).toBeTruthy();
    expect(posts()).toHaveLength(1);
  });
});

describe("Merge while a fix asked for alone is at work", () => {
  /** The ticket as the server has it while the fix goes: an agent's work, its merge still on offer. */
  const working = detail({
    status: "agent_working",
    conflicts: { state: "fixing", repo: BACKEND.repo, number: 12, line: "Fixing merge conflicts in #12", at: ago(0) },
  });

  it("says on the card and in the confirm what Merge does now, merges when fixed, and says what it set going", async () => {
    const { posts } = open(
      {
        [`GET ${CONFLICTS}`]: [
          { status: 200, body: conflicts([conflict({ fix: fix() })]) },
          { status: 200, body: conflicts([conflict({ fix: fix({ merge: { state: "waiting", note: "Autopilot merges once the conflicts are fixed.", at: null } }) })]) },
        ],
        [`POST ${FEATURE}/merge`]: { status: 200, body: answered({ fixing: [{ repo: BACKEND.repo, number: 12 }] }) },
      },
      working,
    );
    const box = await card();
    expect(within(box).getByText("Fixing conflicts")).toBeTruthy();
    expect(box.textContent).toContain(
      "When it is done, look at the fix and merge. Or press Merge feature now: it merges by itself once the conflicts are fixed.",
    );
    // Words, not a second button. And the fix has no run to watch: its log is on the card.
    expect(within(box).queryByRole("button")).toBeNull();
    expect(screen.queryByRole("link", { name: "Watch live" })).toBeNull();
    expect(inPlace()).toBeNull();

    const merge = screen.getByRole("button", { name: "Merge feature · 1 PR" }) as HTMLButtonElement;
    fireEvent.click(merge);
    const confirm = screen.getByRole("group", { name: "Merge feature" });
    expect(confirm.textContent).toContain("Merge 1 pull request: backend #12. Nothing is merged until the conflicts are fixed.");
    expect(confirm.textContent).toContain(
      "Claude is fixing the conflicts of backend #12 now. Autopilot merges it by itself once they are fixed and the checks on the fix's commit have passed. The fix's commit goes on top, and that is what gets merged.",
    );
    expect(confirm.textContent).not.toContain("the commit this page shows");
    // The fix at work has its model already: none is picked here.
    expect(within(confirm).queryByRole("combobox")).toBeNull();
    // The page's Merge is not shown as unavailable while its own confirm is open.
    expect(merge.disabled).toBe(false);
    fireEvent.click(within(confirm).getByRole("button", { name: "Merge when fixed" }));

    expect(
      await screen.findByText("Autopilot merges backend #12 by itself once Claude has fixed the conflicts and the checks on the fix's commit have passed."),
    ).toBeTruthy();
    expect(posts()).toEqual([[`${FEATURE}/merge`, { pulls: [MERGE_BACKEND] }]]);
    // The card shows the merge's steps, and the step now going stands in the Merge button's place.
    await waitFor(() => expect(stepNow(box)).toContain("Now: Fixing the conflicts"));
    expect(inPlace()).toBe("Fixing conflicts");
    expect(within(box).getByRole("link", { name: "Open the log" })).toBeTruthy();
  });

  it("names the press for what it does when two things apply: a fix first over failed checks, failed checks only on the others", async () => {
    const mobile: PullConflict = { repo: "mobile", pull: MOBILE, headSha: MOBILE_SHA, base: "main", conflicting: false, blocked: null, fix: null };
    open(
      { [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([conflict(), mobile]) } },
      detail({
        repos: [row("backend"), row("mobile")],
        can: {
          merge: [MERGE_BACKEND, { repo: MOBILE.repo, number: 40, sha: MOBILE_SHA, failedChecks: ["test"], failedCheckIds: ["run:7001"] }],
          mergeWait: null,
          answer: false,
          requestChanges: true,
        },
      }),
    );
    await card();
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 2 PRs" }));
    const confirm = screen.getByRole("group", { name: "Merge feature" });
    expect(confirm.textContent).toContain("Merge 2 pull requests in this order: backend #12, then mobile #40. Nothing is merged until the conflicts are fixed.");
    expect(confirm.textContent).toContain("Then mobile #40 is merged only if still at the commit this page shows; a refusal stops the rest.");
    expect(confirm.textContent).toContain("1 check failed on mobile #40: test. The merge goes past it.");
    expect(within(confirm).getByRole("button", { name: "Fix conflicts and merge" })).toBeTruthy();
    expect(within(confirm).queryByRole("button", { name: "Merge anyway" })).toBeNull();
  });
});

describe("the merge's confirm", () => {
  it("takes one of four forms, each with a button that names what the press does", () => {
    const fixing = conflict({ fix: fix() });
    const failingMerge = [{ ...MERGE_BACKEND, failedChecks: ["test"], failedCheckIds: ["run:1"] }];
    expect(mergeFormOf([MERGE_BACKEND], { fixFirst: [], joins: [] }).form).toBe("now");
    expect(mergeFormOf(failingMerge, { fixFirst: [], joins: [] }).form).toBe("anyway");
    expect(mergeFormOf(failingMerge, { fixFirst: [conflict()], joins: [] })).toMatchObject({ form: "fix", failing: [] });
    expect(mergeFormOf([MERGE_BACKEND], { fixFirst: [], joins: [fixing] }).form).toBe("join");
    // A pull request the press does not name is not spoken of.
    expect(mergeFormOf([{ repo: MOBILE.repo, number: 40, sha: MOBILE_SHA }], { fixFirst: [conflict()], joins: [] }).form).toBe("now");
    expect(MERGE_BUTTON).toEqual({ fix: "Fix conflicts and merge", join: "Merge when fixed", anyway: "Merge anyway", now: "Merge now" });
  });
});

describe("a pull request the page has as merged or closed", () => {
  /** The backend's row once the page has its pull request as merged or closed. */
  const gone = (state: "merged" | "closed", headSha: string = BEFORE): FeatureRepoRow => {
    const open = row("backend", headSha);
    return { ...open, stage: state === "merged" ? "merged" : open.stage, pull: { ...open.pull!, state } };
  };
  const none = { merge: [], mergeWait: null, answer: false, requestChanges: false };
  const refresh = () => fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  const MOBILE_QUIET: PullConflict = { repo: "mobile", pull: MOBILE, headSha: MOBILE_SHA, base: "main", conflicting: false, blocked: null, fix: null };

  it("takes Conflicts away the moment the page has it as closed or merged, and reads the conflicts again each time its state changes", async () => {
    const both = (backend: FeatureRepoRow) => ({ status: 200, body: detail({ repos: [backend, row("mobile")], can: none }) });
    // What is read of the conflicts lags the page: it goes on calling the pull request open and conflicting.
    const stale = conflicts([conflict(), MOBILE_QUIET]);
    const second = held();
    const { reads } = open(
      { [`GET ${CONFLICTS}`]: [{ status: 200, body: stale }, second.reply, { status: 200, body: stale }] },
      [both(row("backend")), both(gone("closed")), both(row("backend")), both(gone("merged"))],
    );
    const box = await card();
    expect(within(box).getByRole("region", { name: "backend #12" }).textContent).toContain("backend #12 has merge conflicts with main");
    expect(reads(CONFLICTS)).toBe(1);

    // Closed: the card goes with the ticket's own read, before the conflicts have answered again.
    refresh();
    await waitFor(() => expect(noCard()).toBeNull());
    await waitFor(() => expect(reads(CONFLICTS)).toBe(2));
    // What that read says of the closed one is not shown either.
    await act(async () => second.give({ status: 200, body: stale }));
    expect(noCard()).toBeNull();

    // Opened again: read again, and shown as it stands.
    refresh();
    await waitFor(() => expect(reads(CONFLICTS)).toBe(3));
    expect((await card()).textContent).toContain("backend #12 has merge conflicts with main");

    // Merged: gone again, and read again.
    refresh();
    await waitFor(() => expect(noCard()).toBeNull());
    await waitFor(() => expect(reads(CONFLICTS)).toBe(4));
    expect(noCard()).toBeNull();
  });

  it("does not go on saying Conflicts fixed, look at the fix, then merge, once the pull request is merged", async () => {
    const fixed = after({ fix: done() });
    const { reads, posts } = open(
      {
        // The server keeps a pull request's last fix, and gives it for a merged one as well.
        [`GET ${CONFLICTS}`]: [
          { status: 200, body: conflicts([fixed]) },
          { status: 200, body: conflicts([{ ...fixed, pull: { ...BACKEND, state: "merged" }, conflicting: null }]) },
        ],
        [`POST ${FEATURE}/merge`]: { status: 200, body: answered({ merged: [{ repo: BACKEND.repo, number: 12 }] }) },
      },
      [
        { status: 200, body: detail({ repos: [row("backend", FIXED)], can: { merge: [{ ...MERGE_BACKEND, sha: FIXED }], mergeWait: null, answer: false, requestChanges: true } }) },
        { status: 200, body: detail({ status: "merged", state: "Done", repos: [gone("merged", FIXED)], can: none }) },
      ],
    );
    const box = await card();
    expect(within(box).getByText("Conflicts fixed")).toBeTruthy();
    expect(box.textContent).toContain("backend #12 no longer conflicts with main. Look at the fix, then merge.");

    // The person looks at the fix, and merges.
    fireEvent.click(screen.getByRole("button", { name: "Merge feature · 1 PR" }));
    fireEvent.click(screen.getByRole("button", { name: "Merge now" }));
    expect(await screen.findByText("Merged backend #12.")).toBeTruthy();
    expect(posts()).toEqual([[`${FEATURE}/merge`, { pulls: [{ ...MERGE_BACKEND, sha: FIXED }] }]]);
    // The press's answer has the ticket read again: merged, and nothing more is said of its fix.
    await waitFor(() => expect(reads(FEATURE)).toBeGreaterThan(1));
    await waitFor(() => expect(noCard()).toBeNull());
    expect(screen.queryByText(/Look at the fix, then merge/)).toBeNull();
    expect(screen.queryByText("Conflicts fixed")).toBeNull();

    // For good: later too, and with no pull request open the conflicts are not asked for any more.
    const asked = reads(CONFLICTS);
    await tick(NOW + 61_000);
    await waitFor(() => expect(reads(FEATURE)).toBeGreaterThan(2));
    await tick(NOW + 122_000);
    expect(noCard()).toBeNull();
    expect(reads(CONFLICTS)).toBe(asked);
  });

  it("does not show Fixing conflicts on a merged pull request while the fix's task is still at work", async () => {
    // Asked for alone: the card says Fixing conflicts, and asks again every few seconds. The
    // ticket's other pull request stays open, so the conflicts go on being read.
    const both = (backend: FeatureRepoRow) => ({ status: 200, body: detail({ repos: [backend, row("mobile")], can: none }) });
    const alone = open(
      { [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([conflict({ fix: fix() }), MOBILE_QUIET]) } },
      [both(row("backend")), both(gone("merged"))],
    );
    expect(await within(await card()).findByText("Fixing conflicts")).toBeTruthy();
    expect(alone.reads(CONFLICTS)).toBe(1);
    // Someone merged it meanwhile, on GitHub: the task goes on for a while, and nothing is said of it.
    refresh();
    await waitFor(() => expect(noCard()).toBeNull());
    expect(screen.queryByText("Fixing conflicts")).toBeNull();
    // Read again as its state changed, and then no longer every few seconds.
    await waitFor(() => expect(alone.reads(CONFLICTS)).toBe(2));
    await later(NOW + CONFLICTS_POLL_MS + 1_000);
    await later(NOW + 2 * CONFLICTS_POLL_MS + 2_000);
    expect(alone.reads(CONFLICTS)).toBe(2);
    expect(noCard()).toBeNull();

    // After a Merge press it stood in the Merge button's place: that goes too.
    cleanup();
    resetBrowser();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    open(
      { [`GET ${CONFLICTS}`]: { status: 200, body: conflicts([conflict({ fix: fix({ merge: { state: "waiting", note: null, at: null } }) })]) } },
      [
        { status: 200, body: detail() },
        { status: 200, body: detail({ status: "merged", state: "Done", repos: [gone("merged")], can: none }) },
      ],
    );
    await waitFor(() => expect(inPlace()).toBe("Fixing conflicts"));
    expect(stepNow(await card())).toContain("Now: Fixing the conflicts");
    expect(screen.queryByText("Merged backend #12.")).toBeNull();
    refresh();
    await waitFor(() => expect(noCard()).toBeNull());
    expect(inPlace()).toBeNull();
    // The steps are gone with the card: the page says what became of the merge it showed under way.
    expect(await screen.findByText("Merged backend #12.")).toBeTruthy();
  });
});

describe("what the card shows of a pull request", () => {
  it("shows a fix while it is at work, and after for as long as it is of the pull request as it stands", () => {
    expect(viewOf(conflict({ conflicting: false }))).toEqual({ kind: "none" });
    expect(viewOf(conflict({ conflicting: null }))).toEqual({ kind: "none" });
    expect(viewOf(conflict())).toEqual({ kind: "conflict", last: null });
    expect(viewOf(conflict({ pull: { ...BACKEND, state: "closed" } }))).toEqual({ kind: "none" });

    const working = fix();
    expect(viewOf(conflict({ fix: working }))).toEqual({ kind: "fix", fix: working });
    // At work on an older commit: still shown, as it is still going.
    expect(viewOf(conflict({ headSha: "e".repeat(40), fix: working }))).toEqual({ kind: "fix", fix: working });
    const merge = { state: "waiting" as const, note: null, at: null };
    expect(viewOf(conflict({ fix: fix({ merge }) }))).toEqual({ kind: "merge", fix: fix({ merge }), merge });

    // Fixed: shown while GitHub still has the old head, and once it has the fix's.
    const fixed = done();
    expect(viewOf(conflict({ conflicting: null, fix: fixed }))).toEqual({ kind: "fix", fix: fixed });
    expect(viewOf(after({ fix: fixed }))).toEqual({ kind: "fix", fix: fixed });
    // New commits since: the fix is of another pull request than the one on the page.
    expect(viewOf(after({ headSha: "e".repeat(40), fix: fixed }))).toEqual({ kind: "none" });
    expect(viewOf(after({ headSha: "e".repeat(40), conflicting: true, fix: fixed }))).toEqual({ kind: "conflict", last: null });
    // It conflicts again on the fix's own commit: the base moved on. Why the merge stopped is kept.
    const again = "backend #12 conflicts with its base branch again.";
    expect(viewOf(after({ conflicting: true, fix: done({ merge: { state: "stopped", note: again, at: ago(0) } }) }))).toEqual({ kind: "conflict", last: again });

    // Failed: shown while the pull request is at the commit it was asked on.
    const failed = fix({ state: "failed", error: "Nothing was pushed." });
    expect(viewOf(conflict({ fix: failed }))).toEqual({ kind: "fix", fix: failed });
    expect(viewOf(conflict({ headSha: "e".repeat(40), fix: failed }))).toEqual({ kind: "conflict", last: null });
    expect(viewOf(conflict({ headSha: "e".repeat(40), conflicting: false, fix: failed }))).toEqual({ kind: "none" });
  });

  it("says nothing of a pull request that is merged or closed, but for the last step of the merge that followed its fix", () => {
    const merged = { ...BACKEND, state: "merged" } as const;
    const closed = { ...BACKEND, state: "closed" } as const;
    const waiting = { state: "waiting" as const, note: null, at: null };
    for (const pull of [merged, closed]) {
      // Not that it conflicts, not a fix at work, not one to look at before a merge, not one that failed.
      expect(viewOf(conflict({ pull }))).toEqual({ kind: "none" });
      expect(viewOf(conflict({ pull, fix: fix() }))).toEqual({ kind: "none" });
      expect(viewOf(conflict({ pull, fix: fix({ merge: waiting }) }))).toEqual({ kind: "none" });
      expect(viewOf(after({ pull, conflicting: null, fix: done() }))).toEqual({ kind: "none" });
      expect(viewOf(after({ pull, headSha: "e".repeat(40), conflicting: null, fix: done() }))).toEqual({ kind: "none" });
      expect(viewOf(conflict({ pull, fix: fix({ state: "failed", error: "Nothing was pushed." }) }))).toEqual({ kind: "none" });
      // Someone merged or closed it while the merge after the fix still waited, or after it had stopped.
      expect(viewOf(after({ pull, conflicting: null, fix: done({ merge: waiting }) }))).toEqual({ kind: "none" });
      expect(viewOf(after({ pull, conflicting: null, fix: done({ merge: { state: "stopped", note: "A check failed.", at: ago(0) } }) }))).toEqual({ kind: "none" });
    }
    // Autopilot merged it after the fix: the steps end on Merged, until the page shows the pull request as merged.
    const merge = { state: "merged" as const, note: null, at: ago(0) };
    expect(viewOf(after({ pull: merged, conflicting: null, fix: done({ merge }) }))).toEqual({ kind: "merge", fix: done({ merge }), merge });
  });

  it("says what a Merge press that met a conflict did, and nothing when it met none", () => {
    expect(fixingWords(answered({ merged: [{ repo: BACKEND.repo, number: 12 }] }))).toBeNull();
    expect(fixingWords(answered({ fixing: [] }))).toBeNull();
    expect(fixingWords(answered({ merged: [{ repo: BACKEND.repo, number: 12 }], fixing: [{ repo: MOBILE.repo, number: 40 }] }))).toBe(
      "Merged backend #12. Merge conflict detected in mobile #40. Autopilot fixes it first, then merges once the fix's checks have passed.",
    );
    expect(fixingWords(answered({ fixing: [{ repo: BACKEND.repo, number: 12 }, { repo: MOBILE.repo, number: 40 }] }))).toBe(
      "Merge conflict detected in backend #12 and mobile #40. Autopilot fixes them first, then merges once the fixes' checks have passed.",
    );
  });

  it("says why a fix stopped in plain words, and never shows a service's raw answer", () => {
    const fallback = "The fix failed, and nothing was pushed.";
    expect(stoppedWords(null, fallback)).toBe(fallback);
    expect(stoppedWords("  ", fallback)).toBe(fallback);
    expect(stoppedWords("The pull request's branch has moved since the fix was asked for. Nothing was pushed.", fallback)).toBe(
      "The pull request's branch has moved since the fix was asked for. Nothing was pushed.",
    );
    expect(stoppedWords('The control function answered 502: {"error":"GitHub could not be asked"} Nothing was pushed.', fallback)).toBe(
      "GitHub gave an error while the conflicts were being fixed. Nothing was pushed.",
    );
    expect(stoppedWords('The control function answered 500: {"error":"boom"}', fallback)).toBe(
      "A service the fix needs gave an error. Nothing was pushed.",
    );
  });
});
