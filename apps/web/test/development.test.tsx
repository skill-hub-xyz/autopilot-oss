// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceProvider } from "../src/api/resource";
import type {
  CommitsPage,
  FeatureRow,
  FeaturesPage,
  OpenPullRow,
  PullsPage,
  TicketsPage,
} from "../src/api/types";
import { PATHS, isReady } from "../src/routes";
import { DevelopmentPage } from "../src/screens/development/DevelopmentPage";
import { screen as developmentScreen } from "../src/screens/development";
import { DAY, MINUTE, NOW, ago, resetBrowser, serve, signedIn, type Reply, shellData } from "./support";

// Ages are told against the clock: it stands at the time the made-up data was made.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  resetBrowser();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

const SHA = "a".repeat(40);

function feature(over: Partial<FeatureRow> = {}): FeatureRow {
  return {
    key: "ENG-310",
    title: "Dashboard: Project Hub sections from API",
    url: "https://example.com/linear/ENG-310",
    status: "needs_you",
    parts: [
      {
        repo: "backend",
        stage: "ready_to_merge",
        pull: { repo: "example-org/backend", number: 12, url: "https://example.com/pull/12", state: "open" },
      },
      {
        repo: "mobile",
        stage: "ready_to_merge",
        pull: { repo: "example-org/mobile", number: 40, url: "https://example.com/pull/40", state: "open" },
      },
    ],
    next: { kind: "merge", label: "Merge feature" },
    updatedAt: ago(12 * MINUTE),
    ...over,
  };
}

const FEATURES: FeaturesPage = {
  features: [
    feature(),
    feature({
      key: "ENG-616",
      title: "Merge the two notification services",
      status: "agent_working",
      parts: [{ repo: "mobile", stage: "implementing", pull: null }],
      next: { kind: "watch", label: "Watch live" },
      updatedAt: ago(MINUTE),
    }),
    feature({
      key: "ENG-611",
      title: "Validate phone numbers",
      status: "merged",
      parts: [
        {
          repo: "backend",
          stage: "merged",
          pull: { repo: "example-org/backend", number: 9, url: "https://example.com/pull/9", state: "merged" },
        },
      ],
      next: { kind: "done", label: "Done" },
      updatedAt: ago(DAY),
    }),
    feature({
      key: "ENG-500",
      title: "An old one",
      status: "merged",
      parts: [{ repo: "web", stage: "merged", pull: null }],
      next: { kind: "done", label: "Done" },
      updatedAt: ago(40 * DAY),
    }),
  ],
  generatedAt: ago(20_000),
};

function pull(over: Partial<OpenPullRow> = {}): OpenPullRow {
  return {
    repo: "backend",
    fullName: "example-org/backend",
    number: 12,
    title: "ENG-310 sections endpoint",
    url: "https://example.com/pull/12",
    draft: false,
    author: { kind: "agent", login: "example-autopilot", you: false },
    ticketKey: "ENG-310",
    checks: "passed",
    checksStale: false,
    review: "approved",
    reviewBy: "codex",
    openedAt: ago(40 * MINUTE),
    headSha: SHA,
    ...over,
  };
}

function pulls(over: Partial<PullsPage> = {}): PullsPage {
  return {
    pulls: [
      pull(),
      pull({
        repo: "mobile",
        fullName: "example-org/mobile",
        number: 41,
        title: "ENG-616 notification services",
        draft: true,
        checks: "none",
        review: "waiting",
        reviewBy: "person",
        ticketKey: "ENG-616",
      }),
      pull({
        repo: "mobile",
        fullName: "example-org/mobile",
        number: 98,
        title: "xcodegen-migration",
        author: { kind: "person", login: "sample-approver", you: true },
        review: "none",
        reviewBy: null,
        ticketKey: null,
      }),
    ],
    unread: [],
    stale: [],
    more: false,
    canReview: true,
    generatedAt: ago(30_000),
    ...over,
  };
}

const TICKETS: TicketsPage = {
  tickets: [
    {
      key: "ENG-310",
      title: "Dashboard sections",
      url: "https://example.com/linear/ENG-310",
      state: "In Progress",
      repo: "backend",
      labelled: true,
      updatedAt: ago(MINUTE),
    },
    {
      key: "ENG-921",
      title: "Invoice reminders",
      url: "https://example.com/linear/ENG-921",
      state: "Todo",
      repo: null,
      labelled: false,
      updatedAt: ago(2 * MINUTE),
    },
  ],
  more: false,
  generatedAt: ago(10_000),
};

const COMMITS: CommitsPage = {
  commits: [
    {
      repo: "backend",
      sha: "0123456789abcdef0123456789abcdef01234567",
      title: "Merge pull request #9: ENG-611 validate phone numbers",
      author: "sample-approver",
      url: "https://example.com/commit/0123456",
      at: ago(DAY),
      ticketKey: "ENG-611",
    },
  ],
  unread: ["mobile"],
  stale: [],
  generatedAt: ago(10_000),
};

function open(routes: Record<string, Reply | Reply[]> = {}) {
  signedIn();
  const calls = serve({
    "GET /api/shell": { status: 200, body: shellData() },
    "GET /api/development/features": { status: 200, body: FEATURES },
    "GET /api/development/pulls": { status: 200, body: pulls() },
    "GET /api/development/tickets": { status: 200, body: TICKETS },
    "GET /api/development/commits": { status: 200, body: COMMITS },
    ...routes,
  });
  render(
    <ResourceProvider>
      <DevelopmentPage params={{}} />
    </ResourceProvider>,
  );
  return calls;
}

const table = (name: string) => screen.findByRole("table", { name });

/** Each row's cells, as text, once the rows are there. */
async function cells(name: string): Promise<string[][]> {
  // The grey rows' table gives way to the one with the answer.
  await waitFor(() =>
    expect(screen.getByRole("table", { name }).querySelector(".data-table__row, .data-table__empty")).not.toBeNull(),
  );
  return within(screen.getByRole("table", { name }))
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("cell").map((cell) => cell.textContent ?? ""));
}

const tab = (name: RegExp) => screen.getByRole("tab", { name });

describe("Development", () => {
  it("is built, and its address opens it", () => {
    expect(developmentScreen.ready).toBe(true);
    expect(isReady(PATHS.development)).toBe(true);
  });

  it("reads the features and the pull requests at once, and counts the open pull requests on the tab", async () => {
    const calls = open();
    await table("Features");
    expect(calls.map((call) => call.url).filter((url) => url !== "/api/shell").sort()).toEqual(["/api/development/features", "/api/development/pulls"]);
    await waitFor(() => expect(tab(/^Pull requests/).getAttribute("aria-label")).toBe("Pull requests, 3"));
    // How old the data is, as the server says: the oldest read behind it, not when it came.
    expect(screen.getByText("Data 20 s old")).toBeTruthy();
  });

  it("shows each feature's share in each repository, and what is next", async () => {
    open();
    expect(await cells("Features")).toEqual([
      [
        "ENG-310Dashboard: Project Hub sections from API",
        "Ready to merge",
        "Ready to merge",
        "none",
        "Merge feature, ENG-310",
        "12 min ago",
      ],
      [
        "ENG-616Merge the two notification services",
        "none",
        "Implementing",
        "none",
        isReady(PATHS.run) ? "Watch live, ENG-616" : "Agent working",
        "1 min ago",
      ],
      ["ENG-611Validate phone numbers", "Merged", "none", "none", "Done", "1 d ago"],
      ["ENG-500An old one", "none", "none", "Merged", "Done", "40 d ago"],
    ]);
    const merge = screen.getByRole("link", { name: "Merge feature, ENG-310" });
    expect(merge.getAttribute("href")).toBe("/features/ENG-310");
    expect(screen.getByRole("link", { name: "ENG-616" }).getAttribute("href")).toBe("/features/ENG-616");
  });

  it("shows a feature whose merge conflicts Claude fixes as an agent's work, with what is happening, and leads to its page", async () => {
    const fixing = feature({
      status: "agent_working",
      parts: [
        { repo: "backend", stage: "fixing_conflicts", pull: { repo: "example-org/backend", number: 12, url: "https://example.com/pull/12", state: "open" } },
        { repo: "mobile", stage: "merging", pull: { repo: "example-org/mobile", number: 40, url: "https://example.com/pull/40", state: "open" } },
      ],
      next: { kind: "open", label: "Follow the fix" },
      conflicts: { state: "fixing", repo: "example-org/backend", number: 12, line: "Fixing merge conflicts in backend #12", at: ago(MINUTE) },
    });
    open({ "GET /api/development/features": { status: 200, body: { ...FEATURES, features: [fixing] } } });
    expect((await cells("Features"))[0]).toEqual([
      "ENG-310Dashboard: Project Hub sections from APIFixing merge conflicts in backend #12",
      "Fixing conflicts",
      "Merging after fix",
      "none",
      "Follow the fix, ENG-310",
      "12 min ago",
    ]);
    expect(screen.getByRole("link", { name: "Follow the fix, ENG-310" }).getAttribute("href")).toBe("/features/ENG-310");
  });

  it("filters the features: in flight, merged in 30 days, and by words", async () => {
    open();
    await table("Features");
    const keys = async () => (await cells("Features")).map((row) => row[0]?.slice(0, 7));
    fireEvent.click(screen.getByRole("button", { name: "In flight" }));
    expect(await keys()).toEqual(["ENG-310", "ENG-616"]);
    fireEvent.click(screen.getByRole("button", { name: "Merged, 30 days" }));
    expect(screen.getByRole("button", { name: "In flight" }).getAttribute("aria-pressed")).toBe("false");
    expect(await keys()).toEqual(["ENG-611"]);
    fireEvent.click(screen.getByRole("button", { name: "Merged, 30 days" }));
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter features" }), { target: { value: "notification" } });
    expect(await keys()).toEqual(["ENG-616"]);
    fireEvent.change(screen.getByRole("searchbox", { name: "Filter features" }), { target: { value: "nothing like it" } });
    expect(screen.getByText("No feature fits the filter.")).toBeTruthy();
  });

  it("says the request failed, with Retry, when the features could not be loaded", async () => {
    open({ "GET /api/development/features": { status: 502, body: { error: "upstream", connector: "Linear" } } });
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The features could not be loaded. Linear could not be reached.");
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
  });
});

describe("Development's pull requests", () => {
  async function openPulls(routes: Record<string, Reply | Reply[]> = {}) {
    const calls = open(routes);
    await table("Features");
    fireEvent.click(tab(/^Pull requests/));
    await table("Open pull requests");
    return calls;
  }

  it("lists every open pull request, agent and human, with its checks and review", async () => {
    await openPulls();
    const rows = await cells("Open pull requests");
    expect(rows.map((row) => row.slice(1, 6))).toEqual([
      ["Backend", "Claude", "Passed", "Codex approved", "40 min"],
      ["Mobile", "Claude", "No checks", "Waiting", "40 min"],
      ["Mobile", "You", "Passed", "None yet", "40 min"],
    ]);
    expect(rows[1]?.[0]).toContain("mobile #41 · draft · ENG-616");
  });

  it("offers Merge only on Autopilot's own pull requests whose checks passed, approved or not", async () => {
    await openPulls({
      "GET /api/development/pulls": {
        status: 200,
        body: pulls({
          pulls: [
            pull({ review: "none", reviewBy: null }),
            pull({ number: 13, checks: "running" }),
            pull({ number: 14, checks: "failed" }),
            pull({ number: 15, draft: true }),
            pull({ number: 16, checks: "none" }),
            pull({ number: 17, author: { kind: "person", login: "sample-approver", you: true }, review: "approved", reviewBy: "person" }),
            // GitHub did not give its checks just now: "passed" is from before, and not known.
            pull({ number: 18, checksStale: true }),
          ],
        }),
      },
    });
    const rows = await cells("Open pull requests");
    const offered = screen.queryAllByRole("button", { name: /^Merge / }).map((button) => button.getAttribute("aria-label") ?? button.textContent);
    expect(offered).toEqual(["Merge backend #12", "Merge backend #16"]);
    expect(rows[6]?.[3]).toBe("Not known just now");
  });

  it("says no checks ran before a merge without them, and sends that it was said", async () => {
    const calls = await openPulls({
      "GET /api/development/pulls": { status: 200, body: pulls({ pulls: [pull({ checks: "none" })] }) },
      "POST /api/pulls/merge": { status: 200, body: { merged: true, sha: "b".repeat(40) } },
    });
    fireEvent.click(screen.getByRole("button", { name: "Merge backend #12" }));
    expect(screen.getByText("No checks ran on this pull request.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm merging backend #12" }));
    expect(await screen.findByText("Merged backend #12.")).toBeTruthy();
    expect(calls.find((call) => call.method === "POST")?.body).toBe(
      JSON.stringify({ repo: "example-org/backend", number: 12, sha: SHA, noChecks: true }),
    );
  });

  it("merges an approved pull request on the second press, and reads the lists again", async () => {
    const calls = await openPulls({ "POST /api/pulls/merge": { status: 200, body: { merged: true, sha: "b".repeat(40) } } });
    const before = calls.filter((call) => call.url === "/api/development/pulls").length;
    fireEvent.click(screen.getByRole("button", { name: "Merge backend #12" }));
    expect(calls.some((call) => call.method === "POST")).toBe(false);
    const confirm = screen.getByRole("button", { name: "Confirm merging backend #12" });
    expect(document.activeElement).toBe(confirm);
    fireEvent.click(confirm);
    expect(await screen.findByText("Merged backend #12.")).toBeTruthy();
    expect(calls.find((call) => call.method === "POST")).toMatchObject({
      url: "/api/pulls/merge",
      body: JSON.stringify({ repo: "example-org/backend", number: 12, sha: SHA }),
    });
    await waitFor(() =>
      expect(calls.filter((call) => call.url === "/api/development/pulls").length).toBeGreaterThan(before),
    );
  });

  it("reads Merged where Merge stood, and on the ticket's rows until Linear has closed it", async () => {
    const calls = await openPulls({ "POST /api/pulls/merge": { status: 200, body: { merged: true, sha: "b".repeat(40) } } });
    expect(screen.queryByText("Updating")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Merge backend #12" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm merging backend #12" }));
    expect(await screen.findByText("Merged backend #12.")).toBeTruthy();
    // The row says so in the button's place, until the list, read again at once, leaves it out.
    expect((await cells("Open pull requests"))[0]?.at(-1)).toBe("Merged");
    expect(screen.queryByRole("button", { name: "Merge backend #12" })).toBeNull();
    // Linear closes the ticket a few seconds later. Until its list of open tickets leaves it
    // out, the page looks, says it is updating, and the ticket reads Merged on every tab.
    await waitFor(() => expect(calls.some((call) => call.url === "/api/development/tickets")).toBe(true));
    expect(screen.getByText("Updating")).toBeTruthy();
    fireEvent.click(tab(/^Features/));
    const features = await cells("Features");
    expect(features.map((row) => row[4])).toEqual(["Merged", "Watch live, ENG-616", "Done", "Done"]);
    fireEvent.click(tab(/^Tickets/));
    const tickets = await cells("Tickets");
    expect(tickets.map((row) => row[2])).toEqual(["Merged", "Todo"]);
  });

  it("says why GitHub did not merge it", async () => {
    await openPulls({
      "POST /api/pulls/merge": {
        status: 200,
        body: { merged: false, reason: "It changed since this page read it. Look again before merging." },
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Merge backend #12" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm merging backend #12" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain(
      "backend #12 was not merged. It changed since this page read it. Look again before merging.",
    );
  });

  it("asks Codex about a pull request it has not reviewed, once the review run is there", async () => {
    const calls = await openPulls({ "POST /api/pulls/review": { status: 200, body: { runId: "c".repeat(12) } } });
    // A draft is not asked about, and one Codex approved needs no asking.
    expect(screen.queryByRole("button", { name: "Ask Codex to review mobile #41" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Ask Codex to review backend #12" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Ask Codex to review mobile #98" }));
    expect(await screen.findByText(/^Codex is reviewing mobile #98\./)).toBeTruthy();
    expect(calls.find((call) => call.method === "POST")).toMatchObject({
      url: "/api/pulls/review",
      body: JSON.stringify({ repo: "example-org/mobile", number: 98 }),
    });
    expect(screen.getByRole("button", { name: "Ask Codex to review mobile #98" }).textContent).toBe("Asked");
  });

  it("says when every agent slot is busy", async () => {
    await openPulls({ "POST /api/pulls/review": { status: 409, body: { error: "busy", running: 2, limit: 2 } } });
    fireEvent.click(screen.getByRole("button", { name: "Ask Codex to review mobile #98" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Codex was not asked about mobile #98. Every agent slot is busy.");
  });

  it("has no Ask Codex until the review run is there", async () => {
    await openPulls({ "GET /api/development/pulls": { status: 200, body: pulls({ canReview: false }) } });
    expect(screen.queryByRole("button", { name: /^Ask Codex/ })).toBeNull();
  });

  it("filters by who opened them", async () => {
    await openPulls();
    fireEvent.click(screen.getByRole("button", { name: "Yours" }));
    expect((await cells("Open pull requests")).map((row) => row[2])).toEqual(["You"]);
    fireEvent.click(screen.getByRole("button", { name: "By Autopilot" }));
    expect((await cells("Open pull requests")).map((row) => row[2])).toEqual(["Claude", "Claude"]);
  });
});

describe("Development's tickets and commits", () => {
  it("reads the tickets only when their tab is opened, and links Autopilot's to their feature", async () => {
    const calls = open();
    await table("Features");
    expect(calls.some((call) => call.url === "/api/development/tickets")).toBe(false);
    fireEvent.click(tab(/^Tickets/));
    const rows = await cells("Tickets");
    expect(calls.some((call) => call.url === "/api/development/tickets")).toBe(true);
    expect(rows.map((row) => [row[0], row[2], row[3]])).toEqual([
      ["ENG-310Dashboard sections", "In Progress", "With Autopilot"],
      ["ENG-921 (opens in a new tab)Invoice reminders", "Todo", "Not sent"],
    ]);
    expect(screen.getByRole("link", { name: "ENG-310" }).getAttribute("href")).toBe("/features/ENG-310");
  });

  it("ticks every ticket that can be sent from the header's box, and unticks every one", async () => {
    const unsent = (key: string, title: string) => ({ key, title, url: `https://example.com/linear/${key}`, state: "Todo", repo: null, labelled: false, updatedAt: ago(MINUTE) });
    open({
      "GET /api/development/tickets": {
        status: 200,
        body: { ...TICKETS, tickets: [...TICKETS.tickets, unsent("ENG-922", "Export invoices"), unsent("ENG-923", "Archive old invoices")] },
      },
    });
    await table("Features");
    fireEvent.click(tab(/^Tickets/));
    await cells("Tickets");
    const box = (name: string) => screen.getByRole("checkbox", { name }) as HTMLInputElement;
    const each = ["ENG-921", "ENG-922", "ENG-923"].map((key) => `Tick ${key} to send`);
    fireEvent.click(box("Tick every ticket shown that can be sent"));
    expect(each.map((name) => box(name).checked)).toEqual([true, true, true]);
    expect(box("Tick every ticket shown that can be sent").checked).toBe(true);
    fireEvent.click(box("Tick every ticket shown that can be sent"));
    expect(each.map((name) => box(name).checked)).toEqual([false, false, false]);
    // One ticked by hand, then all: the header's box adds the other two.
    fireEvent.click(box("Tick ENG-922 to send"));
    fireEvent.click(box("Tick every ticket shown that can be sent"));
    expect(each.map((name) => box(name).checked)).toEqual([true, true, true]);
  });

  it("lists the newest commits, and says which repository could not be read", async () => {
    open();
    await table("Features");
    fireEvent.click(tab(/^Commits/));
    const rows = await cells("Commits");
    expect(rows[0]?.[0]).toBe("0123456 (opens in a new tab)");
    expect(rows[0]?.[4]).toBe("ENG-611");
    expect(screen.getByText("GitHub could not list Mobile's commits just now. The others are shown.")).toBeTruthy();
  });

  it("keeps what GitHub gave before for a repository it did not answer for, and says how old it is", async () => {
    open({
      "GET /api/development/commits": {
        status: 200,
        body: { ...COMMITS, unread: [], stale: [{ repo: "backend", at: ago(4 * MINUTE) }], generatedAt: ago(4 * MINUTE) },
      },
    });
    await table("Features");
    fireEvent.click(tab(/^Commits/));
    expect((await cells("Commits"))[0]?.[4]).toBe("ENG-611");
    expect(
      screen.getByText("GitHub did not answer for Backend just now. Its commits are shown as they were 4 min ago."),
    ).toBeTruthy();
    expect(screen.getByText("Data 4 min old")).toBeTruthy();
  });

  it("opens the tab an address asks for", async () => {
    window.history.replaceState(null, "", "/development?tab=commits");
    open();
    expect(await table("Commits")).toBeTruthy();
    expect(tab(/^Commits/).getAttribute("aria-selected")).toBe("true");
  });
});

describe("GitHub's merge rules in the pull requests' list", () => {
  it("says why GitHub would not merge one of Autopilot's in Merge's place, and how one is merged where merge commits are off", async () => {
    const calls = open({
      "GET /api/development/pulls": {
        status: 200,
        body: pulls({
          pulls: [
            pull({ githubBlocks: "Waiting on a review from sample-teammate." }),
            pull({ number: 13, method: "squash" }),
            // A person's own is never Autopilot's to merge: nothing changes for it.
            pull({ number: 14, author: { kind: "person", login: "sample-approver", you: true }, githubBlocks: "Behind main: update the branch on GitHub." }),
          ],
        }),
      },
      "POST /api/pulls/merge": { status: 200, body: { merged: true, sha: "b".repeat(40) } },
    });
    await table("Features");
    fireEvent.click(tab(/^Pull requests/));
    await cells("Open pull requests");
    expect(screen.queryByRole("button", { name: "Merge backend #12" })).toBeNull();
    expect(screen.getByText("Waiting on a review from sample-teammate.")).toBeTruthy();
    expect(screen.queryByText("Behind main: update the branch on GitHub.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Merge backend #13" }));
    expect(screen.getByText("Squashed: the repository allows no merge commits.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm merging backend #13" }));
    expect(await screen.findByText("Merged backend #13.")).toBeTruthy();
    expect(calls.find((call) => call.method === "POST")?.body).toBe(JSON.stringify({ repo: "example-org/backend", number: 13, sha: SHA }));
  });
});
