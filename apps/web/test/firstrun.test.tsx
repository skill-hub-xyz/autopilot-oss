// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SIGN_IN_PROVIDER } from "../src/api/client";
import type { HomeData, InFlightRun, SetupItem, SetupKey } from "../src/api/types";
import { PATHS, isReady } from "../src/routes";
import { Home } from "../src/screens/home/Home";
import { REFRESH_MS, useHome, type HomeState } from "../src/screens/home/useHome";
import {
  BACKLOG,
  backlogRow,
  MINUTE,
  NOW,
  SETUP,
  TOKEN,
  ago,
  dayZero,
  gate,
  held,
  resetBrowser,
  serve,
  signedIn,
  ticket,
} from "./support";

afterEach(() => {
  cleanup();
  resetBrowser();
});

function renderHome(data: HomeData, over: Partial<HomeState> = {}) {
  const home: HomeState = { data, at: NOW, loading: false, error: null, reload: () => {}, ...over };
  return render(<Home home={home} now={NOW} />);
}

/** The ticket keys in a table, top to bottom. */
function idsIn(name: string): (string | undefined)[] {
  return within(screen.getByRole("table", { name }))
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.querySelector(".home__ticket-key a")?.firstChild?.textContent ?? undefined);
}

/** The four numbers: their labels, what is shown, and what a screen reader says. */
function numbers(container: HTMLElement) {
  return [...container.querySelectorAll(".summary__tile")].map((tile) => {
    const value = tile.querySelector("dd");
    return {
      label: tile.querySelector("dt")?.textContent,
      shown: value?.querySelector('[aria-hidden="true"]')?.textContent ?? value?.textContent,
      spoken: value?.querySelector(".visually-hidden")?.textContent ?? value?.textContent,
    };
  });
}

/** Each repository in Repo readiness: its name, how it stands, and the line under them. */
function readiness(card: HTMLElement) {
  return [...card.querySelectorAll(".side-list__item")].map((item) => [
    item.querySelector(".side-list__name")?.textContent,
    item.querySelector(".status__label")?.textContent,
    item.querySelector("p.caption")?.textContent,
  ]);
}

/** A run going now, as Home's in-flight card shows it. */
const RUN: InFlightRun = {
  runId: "a1b2c3d4e5f6",
  ticketKey: "ENG-912",
  ticketTitle: "Show a circle's cover picture",
  ticketUrl: "https://example.com/linear/ENG-912",
  repo: "mobile",
  kind: "code",
  part: null,
  startedAt: ago(6 * MINUTE),
  phase: 3,
  doing: "Checking the types",
  command: "npx tsc --noEmit",
  filesChanged: 14,
};

const startHere = () => screen.getByRole("region", { name: "Start here" });
const backlog = () => screen.getByRole("table", { name: "Backlog" });
const startIn = (where: HTMLElement, key: string) => within(where).getByRole("link", { name: `Send ${key} to Autopilot` });

describe("Home before the first run", () => {
  it("shows four numbers: open tickets, the ready ones, open pull requests and this week's merges", () => {
    const { container } = renderHome({ ...dayZero(), shippedWeek: 3 } as HomeData);
    expect(numbers(container)).toEqual([
      { label: "Open tickets", shown: "6", spoken: "6" },
      { label: "Ready for Autopilot", shown: "2", spoken: "2" },
      { label: "Open PRs", shown: "7", spoken: "7" },
      { label: "Shipped this week", shown: "3", spoken: "3" },
    ]);
  });

  it("says when there are more tickets than were read, and when PRs are not known", () => {
    const summary = { openTickets: 100, more: true, ready: 2, openPulls: null, merged30: null };
    const { container } = renderHome(dayZero({ summary }));
    expect(numbers(container)).toEqual([
      { label: "Open tickets", shown: "100+", spoken: "at least 100" },
      // Only the tickets that were read were judged.
      { label: "Ready for Autopilot", shown: "2+", spoken: "at least 2" },
      { label: "Open PRs", shown: "–", spoken: "not known" },
      // GitHub has not answered: what shipped is not known either.
      { label: "Shipped this week", shown: "–", spoken: "not known" },
    ]);
    expect(screen.getByRole("region", { name: "Backlog" }).textContent).toContain(
      "the most recently changed",
    );
    expect(screen.getByRole("region", { name: "Activity" }).textContent).not.toContain("merged");
  });

  it("says when more pull requests are open, or were merged, than were counted", () => {
    const summary = {
      openTickets: 6,
      more: false,
      ready: 2,
      openPulls: 1000,
      merged30: 1000,
      pullsMore: true,
      mergedMore: true,
    };
    const { container } = renderHome(dayZero({ summary }));
    expect(numbers(container)[2]).toEqual({ label: "Open PRs", shown: "1000+", spoken: "at least 1000" });
    expect(screen.getByRole("region", { name: "Activity" }).textContent).toContain(
      "1000+ pull requests merged in 30 days",
    );
  });

  it("leaves Autopilot's own tickets to Development: no pipeline strip, no table of them", () => {
    const pipeline = dayZero().pipeline.map((segment) =>
      segment.status === "queued" ? { ...segment, count: 1 } : segment,
    );
    renderHome(dayZero({ tickets: [ticket({ key: "ENG-901", status: "queued" })], pipeline }));
    expect(screen.queryByRole("table", { name: "With Autopilot" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Queued, \d+ tickets?$/ })).toBeNull();
    // Nothing runs and nothing waits: Start here stays.
    expect(startHere()).toBeTruthy();
  });

  it("puts the best ready ticket in Start here, with Start as the one primary button", () => {
    const { container } = renderHome(dayZero());
    const region = startHere();
    expect(region.textContent).toContain("ENG-921");
    expect(region.textContent).toContain("Show invoice reminders on the home screen");
    expect(region.textContent).toContain("Clear, with acceptance criteria.");
    expect(region.textContent).toContain("Nothing is merged without you.");
    const start = startIn(region, "ENG-921");
    expect(start.getAttribute("data-variant")).toBe("primary");
    // Starting is the agent's work: the button carries its spark.
    expect(start.querySelector(".spark")).toBeTruthy();
    expect(container.querySelectorAll('[data-variant="primary"]')).toHaveLength(1);
  });

  it("gives way to the decisions that wait, and to the runs going now", () => {
    const { container } = renderHome(dayZero({ gates: [gate()] }));
    expect(screen.queryByRole("region", { name: "Start here" })).toBeNull();
    const primary = [...container.querySelectorAll('[data-variant="primary"]')];
    expect(primary).toHaveLength(1);
    expect(primary[0]?.closest(".need-card")).not.toBeNull();
    cleanup();

    renderHome({ ...dayZero(), inFlight: [RUN] } as HomeData);
    expect(screen.queryByRole("region", { name: "Start here" })).toBeNull();
    expect(screen.getByRole("region", { name: "In flight" })).toBeTruthy();
  });

  it("takes the first ready ticket when the suggested one is not listed", () => {
    renderHome(dayZero({ suggested: "ENG-999" }));
    expect(startIn(startHere(), "ENG-921")).toBeTruthy();
  });

  it("offers a ticket that lacks details when none is ready: Claude asks for what it needs", () => {
    const backlogRows = BACKLOG.filter((row) => row.readiness !== "ready");
    renderHome(dayZero({ backlog: backlogRows, suggested: null }));
    const region = startHere();
    expect(region.textContent).toContain("ENG-931");
    expect(region.textContent).toContain("No acceptance criteria. Claude will ask what done means.");
    expect(startIn(region, "ENG-931").getAttribute("href")).toBe("/run/ENG-931?send=1");
  });

  it("says why when no ticket can start, and where new work begins", () => {
    const refused = [
      backlogRow({ key: "ENG-940", readiness: "not_suitable", reason: "Infrastructure work" }),
      backlogRow({ key: "ENG-941", readiness: "not_suitable", reason: "Infrastructure work" }),
      backlogRow({ key: "ENG-942", readiness: "not_suitable", reason: "Split into 2 tickets" }),
    ];
    renderHome(dayZero({ backlog: refused, suggested: null }));
    expect(startHere().textContent).toContain("No ticket can start now. The most common reason: infrastructure work, on 2 tickets.");
    expect(within(startHere()).queryByRole("link", { name: /^Send .* to Autopilot$/ })).toBeNull();
    if (isReady(PATHS.newTask)) {
      expect(within(startHere()).getByRole("link", { name: "New task" }).getAttribute("href")).toBe(PATHS.newTask);
    }
  });

  it("lists the backlog: ready first, then what needs input, then the rest, each with what happens before it starts", () => {
    renderHome(dayZero());
    expect(idsIn("Backlog")).toEqual([
      "ENG-921",
      "ENG-922",
      "ENG-931",
      "ENG-932",
      "ENG-933",
      "ENG-930",
    ]);
    const headers = within(backlog()).getAllByRole("columnheader");
    expect(headers.map((header) => header.textContent)).toEqual(["Ticket", "Repo", "Before it starts", "Action"]);
    const rows = within(backlog()).getAllByRole("row").slice(1);
    expect(rows[0]?.textContent).toContain("Show invoice reminders on the home screen");
    expect(rows[0]?.textContent).toContain("Clear, with acceptance criteria.");
    expect(startIn(rows[0]!, "ENG-921")).toBeTruthy();
    // A ticket that lacks details starts all the same: Claude asks for them. No Fix.
    expect(rows[2]?.textContent).toContain("No acceptance criteria. Claude will ask what done means.");
    expect(startIn(rows[2]!, "ENG-931").getAttribute("href")).toBe("/run/ENG-931?send=1");
    expect(rows[4]?.textContent).toContain("Long for one session. Claude will ask what matters most.");
    expect(startIn(rows[4]!, "ENG-933")).toBeTruthy();
    expect(within(backlog()).queryByRole("link", { name: /^Fix/ })).toBeNull();
    // Infrastructure is not a session's: no button, and the note says why.
    expect(rows[5]?.textContent).toContain("Infrastructure stays out of Autopilot.");
    expect(within(rows[5]!).queryByRole("link", { name: /^Send .* to Autopilot$/ })).toBeNull();
    expect(screen.getByRole("region", { name: "Backlog" }).textContent).toContain(
      "Scored for Autopilot · 6 tickets without the label · 5 can start",
    );
    expect(screen.getByRole("region", { name: "Backlog" }).textContent).toContain(
      "A ticket that is unclear still starts: Claude asks you what it needs, on its session page.",
    );
  });

  it("filters the backlog by who it is assigned to and by priority", () => {
    const rows = [
      backlogRow({ key: "ENG-960", priority: 1, assignee: "priya" }),
      backlogRow({ key: "ENG-961", priority: 2, assignee: "Sam" }),
      backlogRow({ key: "ENG-962", priority: 2, assignee: "priya" }),
      backlogRow({ key: "ENG-963", priority: 0, assignee: null }),
      // From a server before the assignee was sent: nobody's.
      backlogRow({ key: "ENG-964", priority: 4 }),
    ];
    renderHome(dayZero({ backlog: rows, suggested: null }));
    const region = screen.getByRole("region", { name: "Backlog" });
    const assignee = within(region).getByRole("combobox", { name: "Assignee" });
    const priority = within(region).getByRole("combobox", { name: "Priority" });
    // Each person once, by name, after anyone and nobody. Linear's priorities, most urgent first.
    expect(within(assignee).getAllByRole("option").map((option) => option.textContent)).toEqual(["Anyone", "Unassigned", "priya", "Sam"]);
    expect(within(priority).getAllByRole("option").map((option) => option.textContent)).toEqual([
      "Any priority",
      "Urgent",
      "High",
      "Medium",
      "Low",
      "No priority",
    ]);
    // Each row says both, beside its key.
    const meta = within(backlog())
      .getAllByRole("row")
      .slice(1)
      .map((row) => row.querySelector(".backlog__meta")?.textContent);
    expect(meta).toEqual(["Urgent · priya", "High · Sam", "High · priya", "No priority · Unassigned", "Low · Unassigned"]);
    expect(within(region).queryByRole("button", { name: "Clear filters" })).toBeNull();

    fireEvent.change(assignee, { target: { value: "person:priya" } });
    expect(idsIn("Backlog")).toEqual(["ENG-960", "ENG-962"]);
    expect(within(region).getByRole("status").textContent).toBe("2 of 5 tickets");
    fireEvent.change(priority, { target: { value: "2" } });
    expect(idsIn("Backlog")).toEqual(["ENG-962"]);
    fireEvent.change(assignee, { target: { value: "none" } });
    expect(region.textContent).toContain("No ticket matches these filters.");
    fireEvent.change(priority, { target: { value: "any" } });
    expect(idsIn("Backlog")).toEqual(["ENG-963", "ENG-964"]);

    fireEvent.click(within(region).getByRole("button", { name: "Clear filters" }));
    expect(idsIn("Backlog")).toEqual(["ENG-960", "ENG-961", "ENG-962", "ENG-963", "ENG-964"]);
    expect(within(region).queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("holds back a ticket split into parts, or in progress in Linear, and shows a reason it does not know as it came", () => {
    const rows = [
      backlogRow({ key: "ENG-950", readiness: "not_suitable", reason: "Split into 3 tickets" }),
      backlogRow({ key: "ENG-951", readiness: "not_suitable", reason: "In progress in Linear" }),
      // A newer server's readiness: its reason shown as it came, and nothing starts it.
      backlogRow({ key: "ENG-952", readiness: "later" as never, reason: "Waits for a design review" }),
      backlogRow({ key: "ENG-953", readiness: "later" as never, reason: "No acceptance criteria" }),
    ];
    renderHome(dayZero({ backlog: rows, suggested: null }));
    const shown = within(backlog()).getAllByRole("row").slice(1);
    expect(shown.map((row) => row.querySelector(".backlog__why")?.textContent)).toEqual([
      "Split into 3 tickets. Start those.",
      "In progress in Linear: someone has it.",
      "Waits for a design review",
      "No acceptance criteria",
    ]);
    expect(within(backlog()).queryByRole("link", { name: /^Send .* to Autopilot$/ })).toBeNull();
  });

  it("says so when every open ticket is with Autopilot", () => {
    renderHome(dayZero({ backlog: [], suggested: null }));
    expect(screen.getByText("Every open ticket is with Autopilot.")).toBeTruthy();
  });

  it("shows each repository's readiness, and names its gaps", () => {
    renderHome(dayZero());
    const card = screen.getByRole("region", { name: "Repo readiness" });
    expect(card.textContent).toContain("Checked 3 min ago");
    expect(readiness(card)).toEqual([
      ["backend", "1 gap", "No workflow runs on pull requests"],
      // A repository that could not be read says so, and makes up nothing.
      ["mobile", "Could not be read", undefined],
    ]);
  });

  it("shows a dash for a check that is not known", () => {
    const repos = [
      {
        repo: "web" as const,
        name: "example-org/web",
        checkedAt: ago(MINUTE),
        checks: [
          { key: "pr_checks" as const, ok: true, detail: "ci.yml runs on pull requests" },
          { key: "tests" as const, ok: null, detail: "Too many files to read them all" },
        ],
      },
    ];
    renderHome(dayZero({ repos }));
    const card = screen.getByRole("region", { name: "Repo readiness" });
    expect(readiness(card)).toEqual([["web", "Not fully known", "Tests: not known"]]);
    cleanup();

    const ready = [{ ...repos[0]!, checks: [repos[0]!.checks[0]!] }];
    renderHome(dayZero({ repos: ready }));
    expect(readiness(screen.getByRole("region", { name: "Repo readiness" }))).toEqual([
      ["web", "Ready", "ci.yml runs on pull requests"],
    ]);
  });

  it("shows setup as one line, and what each connection unlocks once it is opened", () => {
    renderHome(dayZero());
    const setup = screen.getByText("Setup").closest("details");
    expect(setup?.open).toBe(false);
    expect(setup?.querySelector("summary")?.textContent).toContain("3 of 6 connected");
    const items = [...(setup?.querySelectorAll(".setup__item") ?? [])].map((item) => [
      item.querySelector(".setup__name")?.textContent,
      item.querySelector(".status__label")?.textContent,
    ]);
    expect(items).toEqual([
      ["Linear", "Connected"],
      [SIGN_IN_PROVIDER, "Connected"],
      ["Claude", "Not checked yet"],
      ["Codex", "Not set up"],
      ["Figma", "Not set up"],
      ["AWS", "Connected"],
    ]);
    const codex = setup?.querySelectorAll(".setup__item")[3];
    expect(codex?.textContent).toContain("Did not run on ENG-901: no key · 2 h ago");
    expect(codex?.textContent).toContain("Reviews each pull request Autopilot opens");
  });

  it("names the install's own runner where there is no AWS", () => {
    const docker = { key: "aws", name: "Docker", state: "connected", detail: "Workers run in containers on this machine" } as const;
    renderHome(dayZero({ setup: SETUP.map((item) => (item.key === "aws" ? docker : item)) }));
    const names = [...document.querySelectorAll(".setup__item .setup__name")].map((name) => name.textContent);
    expect(names).toContain("Docker");
    expect(names).not.toContain("AWS");
    const runner = [...document.querySelectorAll(".setup__item")].find((item) => item.querySelector(".setup__name")?.textContent === "Docker");
    expect(runner?.textContent).toContain("Workers run in containers on this machine");
    expect(runner?.textContent).toContain("Runs the worker for each ticket");
  });

  it("offers to connect Figma in Settings only while it is not set up", () => {
    const figmaItem = () =>
      [...document.querySelectorAll(".setup__item")].find(
        (item) => item.querySelector(".setup__name")?.textContent === "Figma",
      );
    const withFigma = (figma: SetupItem) => SETUP.map((item) => (item.key === "figma" ? figma : item));
    expect(isReady(PATHS.settings)).toBe(true);

    renderHome(dayZero());
    const missing = figmaItem();
    expect(missing?.querySelector(".status__label")?.textContent).toBe("Not set up");
    expect(missing?.querySelector(".setup__detail")?.textContent).toBe("Not connected to Autopilot · Connect Figma");
    expect(missing?.querySelector("a")?.getAttribute("href")).toBe(PATHS.settings);
    cleanup();

    renderHome(dayZero({ setup: withFigma({ key: "figma", state: "connected", detail: "Runs can read its designs" }) }));
    expect(figmaItem()?.querySelector(".status__label")?.textContent).toBe("Connected");
    expect(figmaItem()?.querySelector("a")).toBeNull();
    cleanup();

    // Not known is not shown as not set up.
    const unknown = { key: "figma", state: "unchecked", detail: "Not known: Settings could not be read" } as const;
    renderHome(dayZero({ setup: withFigma(unknown) }));
    expect(figmaItem()?.querySelector(".status__label")?.textContent).toBe("Not checked yet");
    expect(figmaItem()?.querySelector(".setup__detail")?.textContent).toBe("Not known: Settings could not be read");
    expect(figmaItem()?.querySelector("a")).toBeNull();
  });

  it("leaves out setup once everything is connected, and a connection it does not know", () => {
    const connected = SETUP.map((item) => ({ ...item, state: "connected" as const }));
    renderHome(dayZero({ setup: connected }));
    expect(screen.queryByText("Setup")).toBeNull();
    cleanup();

    const unknown = { key: "jira" as SetupKey, state: "missing" as const, detail: "Jira" };
    renderHome(dayZero({ setup: [...SETUP, unknown] }));
    expect(screen.getByText("3 of 6 connected")).toBeTruthy();
    expect(screen.queryByText("Jira")).toBeNull();
  });

  it("counts the pull requests merged in the last 30 days", () => {
    renderHome(dayZero());
    expect(screen.getByRole("region", { name: "Activity" }).textContent).toContain(
      "23 pull requests merged in 30 days",
    );
  });

  it("says how old the data is: that of its oldest source", () => {
    renderHome(dayZero());
    expect(screen.getByText("Data under a minute old")).toBeTruthy();
    cleanup();

    renderHome(dayZero({ githubAt: ago(7 * MINUTE) }));
    const age = screen.getByText("Data 7 min old");
    expect(age.getAttribute("dateTime")).toBe(ago(7 * MINUTE));
    cleanup();

    // The open tickets, when Linear could not list them again and the last list is shown.
    renderHome(dayZero({ backlogAt: ago(12 * MINUTE) }));
    expect(screen.getByText("Data 12 min old")).toBeTruthy();
  });
});

describe("sending a ticket", () => {
  it("opens the ticket's session page, where the Send sheet asks before anything starts", () => {
    signedIn();
    const calls = serve({});
    renderHome(dayZero());
    const fromStart = startIn(startHere(), "ENG-921");
    expect(fromStart.getAttribute("href")).toBe("/run/ENG-921?send=1");
    expect(startIn(backlog(), "ENG-921").getAttribute("href")).toBe("/run/ENG-921?send=1");
    expect(startIn(backlog(), "ENG-922").getAttribute("href")).toBe("/run/ENG-922?send=1");

    fireEvent.click(startIn(backlog(), "ENG-922"));
    expect(`${window.location.pathname}${window.location.search}`).toBe("/run/ENG-922?send=1");
    // One press sends nothing: Start run on the sheet does.
    expect(calls).toHaveLength(0);
  });
});

describe("Home asks again", () => {
  function Probe() {
    const { data, loading } = useHome();
    if (data === null) return <p>nothing</p>;
    return <p>{`${data.summary?.openTickets} open${loading ? ", asking" : ""}`}</p>;
  }

  it("every minute while the page is in view, and at once when it is looked at again", async () => {
    vi.useFakeTimers();
    signedIn();
    const calls = serve({ "GET /api/home": { status: 200, body: dayZero() } });
    const asked = () => calls.filter((call) => call.url === "/api/home").length;
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    render(<Probe />);
    await act(async () => {});
    expect(screen.getByText("6 open")).toBeTruthy();
    expect(asked()).toBe(1);

    await act(async () => vi.advanceTimersByTime(REFRESH_MS - 10_000));
    expect(asked()).toBe(1);
    await act(async () => vi.advanceTimersByTime(10_000));
    expect(asked()).toBe(2);
    expect(screen.getByText("6 open")).toBeTruthy();

    // A tab in the background asks nothing.
    visibility.mockReturnValue("hidden");
    await act(async () => vi.advanceTimersByTime(3 * REFRESH_MS));
    expect(asked()).toBe(2);
    visibility.mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(asked()).toBe(3);
  });
});
