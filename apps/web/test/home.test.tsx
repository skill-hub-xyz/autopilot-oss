// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResourceProvider } from "../src/api/resource";
import type { CardFacts, HomeScreen, InFlightRun, ProductionSummary, SearchHit } from "../src/api/types";
import { PATHS, isReady } from "../src/routes";
import { screen as homeScreen } from "../src/screens/home";
import { Home, type PauseState } from "../src/screens/home/Home";
import { HomePage } from "../src/screens/home/HomePage";
import { HomeSearch } from "../src/screens/home/Search";
import type { HomeState } from "../src/screens/home/useHome";
import { MINUTE, NOW, ago, event, gate, homeData, resetBrowser, serve, shellData, signedIn } from "./support";

afterEach(() => {
  cleanup();
  resetBrowser();
  vi.unstubAllGlobals();
});

function state(over: Partial<HomeState> = {}): HomeState {
  return { data: homeData(), at: NOW, loading: false, error: null, reload: () => {}, ...over };
}

function renderHome(over: Partial<HomeState> = {}, pause?: PauseState) {
  return render(<Home home={state(over)} pause={pause} now={NOW} />);
}

function withData(over: Partial<HomeScreen>) {
  return renderHome({ data: { ...homeData(), ...over } });
}

const RUN: InFlightRun = {
  runId: "a1b2c3d4e5f6",
  ticketKey: "ENG-912",
  ticketTitle: "Show a circle's cover picture",
  ticketUrl: "https://example.com/linear/ENG-912",
  repo: "mobile",
  kind: "code",
  part: { part: 2, of: 3 },
  startedAt: ago(6 * MINUTE),
  phase: 3,
  doing: "Checking the types",
  command: "npx tsc --noEmit",
  filesChanged: 14,
};

const CARDS: Record<string, CardFacts> = {
  "gate-1": { line: "Checks passed · Codex approved both", questions: [] },
  "gate-2": { line: null, questions: ["Which columns?", "Cancelled orders too?", "Who may export?"] },
};

const needsYou = () => screen.getByRole("region", { name: "Needs you" });
const inFlight = () => screen.getByRole("region", { name: "In flight" });

describe("Needs you", () => {
  it("is not there when nothing waits", () => {
    const { container } = withData({ gates: [] });
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
    expect(container.querySelector(".needs-you")).toBeNull();
  });

  it("has a card per gate, oldest first, each with exactly one primary button", () => {
    renderHome();
    const cards = within(needsYou()).getAllByRole("listitem");
    expect(cards).toHaveLength(2);
    expect(cards[0]?.textContent).toContain("ENG-903 · 1 pull request");
    expect(cards[1]?.textContent).toContain("ENG-904 · 3 questions");
    for (const card of cards) expect(card.querySelectorAll('[data-variant="primary"]')).toHaveLength(1);
    expect(needsYou().textContent).toContain("2 decisions waiting, oldest first");
  });

  it("holds the only primary buttons on Home while decisions wait", () => {
    const { container } = renderHome();
    const primary = [...container.querySelectorAll('[data-variant="primary"]')];
    expect(primary).toHaveLength(2);
    for (const button of primary) expect(button.closest(".need-card")).not.toBeNull();
  });

  it("keeps every card when there are many", () => {
    const gates = [1, 2, 3, 4, 5].map((n) => gate({ id: `gate-${n}`, ticketKey: `ENG-91${n}` }));
    withData({ gates });
    expect(within(needsYou()).getAllByRole("listitem")).toHaveLength(5);
  });

  it("opens the feature to review and merge, or to answer, with what is known on the card", () => {
    withData({ cards: CARDS });
    const [merge, answer] = within(needsYou()).getAllByRole("listitem");
    expect(merge?.textContent).toContain("Checks passed · Codex approved both");
    expect(answer?.textContent).toContain("Which columns?");
    expect(answer?.textContent).toContain("and 2 more questions");
    const review = within(merge!).getByRole("link", { name: "Review and merge" });
    const reply = within(answer!).getByRole("link", { name: "Answer" });
    if (isReady(PATHS.feature)) {
      expect(review.getAttribute("href")).toBe("/features/ENG-903");
      expect(reply.getAttribute("href")).toBe("/features/ENG-904");
      expect(review.getAttribute("target")).toBeNull();
    } else {
      expect(review.getAttribute("target")).toBe("_blank");
    }
  });

  it("shows what a session asks in amber, and opens the ticket's page to answer it", () => {
    withData({
      gates: [
        gate({
          id: "gate-s1",
          kind: "session",
          ticketKey: "ENG-918",
          ticketTitle: "Tell a user how to get back to their project",
          detail: "Claude asks",
          action: { label: "Answer", href: "https://example.com/linear/ENG-918" },
          runId: "6c4d2f1e0a93",
          ask: {
            askId: "a3f9c2e1b7d40",
            kind: "questions",
            questions: [
              { question: "What should the user see first?", options: [{ label: "A card" }, { label: "The project" }] },
              { question: "Which apps?", options: [{ label: "Web" }, { label: "iOS" }], multiSelect: true },
            ],
          },
        }),
        gate({
          id: "gate-s2",
          kind: "session",
          ticketKey: "ENG-919",
          repo: "backend",
          detail: "Plan ready",
          action: { label: "Review", href: "https://example.com/linear/ENG-919" },
          runId: "7d5e3f2a1b04",
          ask: {
            askId: "a7c1d9e4b0001",
            kind: "plan",
            plan: { summary: "Add the project name to the welcome email: 3 steps.", steps: ["One", "Two", "Three"] },
          },
        }),
      ],
    });
    const [asks, plan] = within(needsYou()).getAllByRole("listitem");
    expect(asks?.getAttribute("data-kind")).toBe("session");
    expect(asks?.textContent).toContain("ENG-918 · Web");
    expect(asks?.textContent).toContain("Claude asks");
    expect(asks?.textContent).toContain("What should the user see first?");
    expect(asks?.textContent).toContain("and 1 more question");
    expect(plan?.textContent).toContain("ENG-919 · Backend");
    expect(plan?.textContent).toContain("Plan ready for your OK");
    expect(plan?.textContent).toContain("Add the project name to the welcome email: 3 steps.");
    const answer = within(asks!).getByRole("link", { name: "Answer" });
    const review = within(plan!).getByRole("link", { name: "Review the plan" });
    // The ticket's page takes every answer: a session's, as one asked on the ticket.
    if (isReady(PATHS.feature)) {
      expect(answer.getAttribute("href")).toBe("/features/ENG-918");
      expect(review.getAttribute("href")).toBe("/features/ENG-919");
      expect(answer.getAttribute("target")).toBeNull();
    }
    for (const card of [asks!, plan!]) expect(card.querySelectorAll('[data-variant="primary"]')).toHaveLength(1);
  });

  it("still opens a session whose question does not read, without making one up", () => {
    withData({
      gates: [
        gate({
          id: "gate-s3",
          kind: "session",
          ticketKey: "ENG-920",
          repo: null,
          detail: "Claude asks",
          action: { label: "Answer", href: "https://example.com/linear/ENG-920" },
          ask: { askId: "not-an-id", kind: "questions", questions: [] } as never,
        }),
      ],
    });
    const card = within(needsYou()).getByRole("listitem");
    expect(card.textContent).toContain("ENG-920 · Live session");
    expect(card.textContent).toContain("Claude needs you");
    const open = within(card).getByRole("link", { name: "Open the session" });
    if (isReady(PATHS.run)) expect(open.getAttribute("href")).toBe("/run/ENG-920");
  });

  it("opens a ticket that stopped on its page in Autopilot, not in Linear", () => {
    withData({
      gates: [
        gate({
          id: "gate-9",
          kind: "blocked",
          ticketKey: "ENG-905",
          detail: "The run failed",
          action: { label: "Open ticket", href: "https://example.com/linear/ENG-905" },
        }),
      ],
    });
    const card = within(needsYou()).getByRole("listitem");
    expect(card.textContent).toContain("Stopped");
    const open = within(card).getByRole("link", { name: "See why it stopped" });
    expect(open.getAttribute("href")).toBe("/features/ENG-905");
    expect(open.getAttribute("target")).toBeNull();
  });
});

describe("In flight", () => {
  it("is not there when nothing runs", () => {
    withData({ inFlight: [] });
    expect(screen.queryByRole("region", { name: "In flight" })).toBeNull();
  });

  it("shows the ticket, its repository, its phase and what it is doing now", () => {
    withData({ inFlight: [RUN] });
    const region = inFlight();
    expect(region.textContent).toContain("ENG-912 · Show a circle's cover picture");
    expect(region.textContent).toContain("Mobile");
    expect(region.textContent).toContain("Part 2 of 3");
    expect(region.textContent).toContain("Coding · 6 min");
    expect(within(region).getByRole("list", { name: "Run phases: Implement, 4 of 7" })).toBeTruthy();
    const now = region.querySelector(".now-bar");
    expect(now?.textContent).toBe("nownpx tsc --noEmit14 files changed");
  });

  it("shows a ticket whose merge conflicts Claude fixes among the work going, with no run to watch or stop, and leads to its page", () => {
    const data = homeData();
    const row = data.tickets[0]!;
    const fixing = {
      ...row,
      key: "ENG-913",
      title: "Paginate the product reviews",
      repo: "backend" as const,
      status: "agent_working" as const,
      conflicts: { state: "fixing" as const, repo: "example-org/backend", number: 37, line: "Fixing merge conflicts in #37", at: ago(3 * MINUTE) },
    };
    renderHome({ data: { ...data, inFlight: [], canStop: true, tickets: [fixing, ...data.tickets] } });
    const region = inFlight();
    expect(region.textContent).toContain("ENG-913 · Paginate the product reviews");
    expect(region.textContent).toContain("Fixing conflicts · 3 min");
    expect(region.textContent).toContain("Fixing merge conflicts in #37");
    expect(within(region).queryByRole("button", { name: /Stop/ })).toBeNull();
    expect(within(region).queryByRole("link", { name: /Watch live/ })).toBeNull();
    const steps = within(region).queryByRole("link", { name: "See the steps, ENG-913" });
    if (isReady(PATHS.feature)) expect(steps?.getAttribute("href")).toBe("/features/ENG-913");
    else expect(steps).toBeNull();
    expect(within(needsYou()).queryByText(/ENG-913/)).toBeNull();

    cleanup();
    renderHome({ data: { ...data, inFlight: [], tickets: [{ ...fixing, conflicts: { ...fixing.conflicts, state: "merging", line: "Merging #37 once its checks pass" } }] } });
    expect(inFlight().textContent).toContain("Merging · 3 min");
    expect(inFlight().textContent).toContain("Merging #37 once its checks pass");
  });

  it("says so when the run has not said where it is, and makes up no phase", () => {
    withData({ inFlight: [{ ...RUN, phase: null, command: null, doing: null, filesChanged: null }] });
    const region = inFlight();
    expect(region.textContent).toContain("The run has not said which phase it is in yet.");
    expect(within(region).queryByRole("list", { name: /Run phases/ })).toBeNull();
    expect(region.querySelector(".now-bar")).toBeNull();
  });

  it("opens the live run from Watch live, once that screen is built", () => {
    withData({ inFlight: [RUN] });
    const watch = within(inFlight()).queryByRole("link", { name: /Watch live/ });
    if (isReady(PATHS.run)) expect(watch?.getAttribute("href")).toBe("/run/ENG-912");
    else expect(watch).toBeNull();
  });

  it("has Stop only when the server can stop a run", () => {
    withData({ inFlight: [RUN], canStop: false });
    expect(within(inFlight()).queryByRole("button", { name: /Stop/ })).toBeNull();
  });

  it("stops a run on the second press, says so, and asks Home again", async () => {
    signedIn();
    const calls = serve({ "POST /api/runs/a1b2c3d4e5f6/stop": { status: 200, body: { ok: true } } });
    const reload = vi.fn();
    renderHome({ data: { ...homeData(), inFlight: [RUN], canStop: true }, reload });
    fireEvent.click(within(inFlight()).getByRole("button", { name: "Stop, ENG-912" }));
    expect(calls).toHaveLength(0);
    const confirm = within(inFlight()).getByRole("button", { name: "Stop the run on ENG-912" });
    expect(document.activeElement).toBe(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    expect(calls[0]).toMatchObject({ method: "POST", url: "/api/runs/a1b2c3d4e5f6/stop" });
    expect(within(inFlight()).getByRole("status").textContent).toContain("Stop sent. The run on ENG-912 is ending.");
  });

  it("gives the focus back to Stop on Cancel, and says why a run was not stopped", async () => {
    signedIn();
    serve({ "POST /api/runs/a1b2c3d4e5f6/stop": { status: 502, body: { error: "upstream", connector: "AWS" } } });
    const reload = vi.fn();
    renderHome({ data: { ...homeData(), inFlight: [RUN], canStop: true }, reload });
    fireEvent.click(within(inFlight()).getByRole("button", { name: "Stop, ENG-912" }));
    fireEvent.click(within(inFlight()).getByRole("button", { name: "Cancel" }));
    expect(document.activeElement).toBe(within(inFlight()).getByRole("button", { name: "Stop, ENG-912" }));

    fireEvent.click(within(inFlight()).getByRole("button", { name: "Stop, ENG-912" }));
    fireEvent.click(within(inFlight()).getByRole("button", { name: "Stop the run on ENG-912" }));
    const alert = await within(inFlight()).findByRole("alert");
    expect(alert.textContent).toBe("Not stopped. AWS could not be reached.");
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("Production", () => {
  it("says it is not known until production can be read", () => {
    withData({ production: null });
    const card = screen.getByRole("region", { name: "Production" });
    expect(card.textContent).toContain("Not known yet");
  });

  it("lists each service with its health in words", () => {
    const production: ProductionSummary = {
      services: [
        { key: "api", name: "API", host: "api.example.com", health: "healthy", state: "1 of 1 tasks" },
        { key: "website", name: "Website", host: "example.com", health: "down", state: "Amplify" },
        { key: "ios", name: "iOS · TestFlight", host: null, health: "unknown", state: "Build 212" },
      ],
      generatedAt: ago(MINUTE),
    };
    withData({ production });
    const items = within(screen.getByRole("region", { name: "Production" })).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      "api.example.comHealthy",
      "example.comDown",
      "iOS · TestFlightBuild 212",
    ]);
  });
});

describe("activity", () => {
  it("lists what happened with who did it and how long ago", () => {
    renderHome();
    const region = screen.getByRole("region", { name: "Activity" });
    const items = within(region).getAllByRole("listitem");
    expect(items.map((item) => item.querySelector(".activity__text")?.textContent)).toEqual([
      "Labelled ENG-902 (opens in a new tab)",
      "Started work on ENG-901 (opens in a new tab)",
    ]);
    expect(items.map((item) => item.querySelector(".caption")?.textContent)).toEqual([
      "sample-admin · 5 min ago",
      "Agent · 5 min ago",
    ]);
    expect(items[0]?.querySelector("svg.spark")).toBeNull();
    expect(items[1]?.querySelector("svg.spark")).not.toBeNull();
  });

  it("shows the last ten events and no more", () => {
    const activity = Array.from({ length: 12 }, (_, index) =>
      event({ id: `event-${index}`, text: `Event ${index}`, at: ago(index * MINUTE) }),
    );
    withData({ activity });
    const items = within(screen.getByRole("region", { name: "Activity" })).getAllByRole("listitem");
    expect(items).toHaveLength(10);
    expect(items[0]?.textContent).toContain("Event 0");
    expect(items[9]?.textContent).toContain("Event 9");
  });

  it("opens an event about Autopilot's ticket on the ticket's page here, and the rest where the server says", () => {
    withData({
      activity: [
        event({ id: "event-1", text: "Ended ENG-905 without pushing anything", ticketKey: "ENG-905" }),
        event({ id: "event-2", text: "Web #12 merged", url: "https://github.com/example/web/pull/12" }),
      ],
    });
    const region = screen.getByRole("region", { name: "Activity" });
    const own = within(region).getByRole("link", { name: "Ended ENG-905 without pushing anything" });
    expect(own.getAttribute("href")).toBe("/features/ENG-905");
    expect(own.getAttribute("target")).toBeNull();
    const merged = within(region).getByRole("link", { name: /Web #12 merged/ });
    expect(merged.getAttribute("href")).toBe("https://github.com/example/web/pull/12");
    expect(merged.getAttribute("target")).toBe("_blank");
  });

  it("says so when nothing has happened", () => {
    withData({ activity: [] });
    expect(screen.getByText("Nothing has happened yet.")).toBeTruthy();
  });
});

describe("what the server sends is text", () => {
  const markup = '<img src="x" onerror="alert(1)"><script>alert(1)</script>';

  it("never becomes markup", () => {
    const { container } = withData({
      gates: [gate({ ticketKey: markup, ticketTitle: markup, detail: markup })],
      cards: { "gate-1": { line: markup, questions: [] } },
      inFlight: [{ ...RUN, ticketTitle: markup, command: markup }],
      activity: [event({ text: markup, who: markup, actor: "person" })],
    });
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(screen.getAllByText(markup, { exact: false }).length).toBeGreaterThan(0);
  });

  it("becomes a link elsewhere only for an https address", () => {
    const unsafe = "javascript:alert(1)";
    const { container } = withData({
      gates: [gate({ kind: "blocked", ticketUrl: unsafe, action: { label: "Open ticket", href: unsafe } })],
      activity: [event({ url: unsafe }), event({ id: "event-2", url: null })],
    });
    const hrefs = [...container.querySelectorAll("a")].map((link) => link.getAttribute("href") ?? "");
    for (const href of hrefs) expect(href.startsWith("/") || href.startsWith("https://")).toBe(true);
    // The card's button stays in the app, whatever address the server sent.
    expect(within(needsYou()).getByRole("link", { name: "See why it stopped" }).getAttribute("href")).toBe("/features/ENG-901");
  });
});

describe("loading and error", () => {
  it("shows grey bars while the first answer loads", () => {
    const { container } = renderHome({ data: null, loading: true });
    expect(screen.getByRole("heading", { level: 1, name: "Home" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Loading Home");
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(container.querySelectorAll(".skeleton").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
  });

  it("says the request failed, with a Retry button, when nothing could be loaded", () => {
    const reload = vi.fn();
    renderHome({ data: null, error: "The server answered with an error (500).", reload });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("The request failed");
    expect(alert.textContent).toContain("The server answered with an error (500).");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("keeps the last answer on screen when a refresh fails, and says how old it is", () => {
    const reload = vi.fn();
    renderHome({ data: homeData({ generatedAt: ago(7 * MINUTE) }), error: "The server could not be reached.", reload });
    expect(within(needsYou()).getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText("Data 7 min old")).toBeTruthy();
    const alert = screen.getByRole("alert");
    expect(alert.querySelector(".notice__text")?.textContent).toBe(
      "The request failed. The server could not be reached. Showing what was loaded 7 min ago.",
    );
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("the page header", () => {
  const pause = (over: Partial<PauseState> = {}): PauseState => ({
    paused: false,
    turning: false,
    error: null,
    turn: () => {},
    ...over,
  });

  it("says whether Autopilot is running or paused, in words, once the frame knows", () => {
    renderHome({}, pause());
    expect(screen.getByText("Autopilot running")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    cleanup();

    renderHome({}, pause({ paused: true }));
    expect(screen.getByText("Autopilot paused")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Resume" })).toBeTruthy();
    cleanup();

    // Not known: nothing is said, and there is nothing to press.
    renderHome({}, pause({ paused: null }));
    expect(screen.queryByText(/^Autopilot (running|paused)$/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Pause|Resume)$/ })).toBeNull();
  });

  it("asks again when Refresh is pressed, and waits while an answer is on its way", () => {
    const reload = vi.fn();
    renderHome({ reload });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(reload).toHaveBeenCalledTimes(1);
    cleanup();

    renderHome({ loading: true });
    expect(screen.getByRole("button", { name: "Refreshing" }).hasAttribute("disabled")).toBe(true);
  });
});

describe("Pause and Resume", () => {
  function openHomePage(routes: Parameters<typeof serve>[0]) {
    signedIn();
    const calls = serve({
      "GET /api/home": { status: 200, body: homeData() },
      "GET /api/shell": { status: 200, body: shellData({ paused: false }) },
      ...routes,
    });
    render(
      <ResourceProvider>
        <HomePage params={{}} />
      </ResourceProvider>,
    );
    return calls;
  }

  it("reads Home before the frame's data, pauses Autopilot, and offers Resume", async () => {
    // The server keeps the switch as it was last turned, and says so when the frame asks again.
    let kept = false;
    const calls = openHomePage({
      "GET /api/shell": () => ({ status: 200, body: shellData({ paused: kept }) }),
      "POST /api/pause": (call) => {
        kept = (JSON.parse(call.body ?? "{}") as { paused?: unknown }).paused === true;
        return { status: 200, body: { paused: kept } };
      },
    });
    const frameReads = () => calls.filter((call) => call.method === "GET" && call.url === "/api/shell").length;
    fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    expect(calls.slice(0, 2).map((call) => call.url)).toEqual(["/api/home", "/api/shell"]);
    expect(screen.getByRole("button", { name: "Pausing" }).hasAttribute("disabled")).toBe(true);
    expect(await screen.findByText("Autopilot paused")).toBeTruthy();
    expect(calls.find((call) => call.method === "POST")?.body).toBe(JSON.stringify({ paused: true }));
    // The press's answer has the frame read again, as every action does: it says the same.
    await waitFor(() => expect(frameReads()).toBe(2));
    expect(await screen.findByRole("button", { name: "Resume" })).toBeTruthy();
    expect(screen.getByText("Autopilot paused")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(await screen.findByText("Autopilot running")).toBeTruthy();
    expect(calls.filter((call) => call.method === "POST").map((call) => call.body)).toEqual([
      JSON.stringify({ paused: true }),
      JSON.stringify({ paused: false }),
    ]);
    await waitFor(() => expect(frameReads()).toBe(3));
    expect(await screen.findByRole("button", { name: "Pause" })).toBeTruthy();
  });

  it("says why Autopilot was not paused, and keeps it running", async () => {
    openHomePage({ "POST /api/pause": { status: 502, body: { error: "upstream", connector: "AWS" } } });
    fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Autopilot was not paused. AWS could not be reached.");
    expect(screen.getByText("Autopilot running")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
  });
});

describe("search in the top bar", () => {
  const HITS: SearchHit[] = [
    {
      kind: "ticket",
      title: "Show the plan name on the billing page",
      label: "ENG-901",
      repo: "web",
      path: "/features/ENG-901",
      url: "https://example.com/linear/ENG-901",
    },
    // A ticket not with Autopilot yet opens on its own page in the app, where it can be sent.
    {
      kind: "ticket",
      title: "Add a refund page",
      label: "ENG-923",
      repo: "web",
      path: "/run/ENG-923",
      url: "https://example.com/linear/ENG-923",
    },
    { kind: "pull", title: "Faster search", label: "#41", repo: "backend", path: null, url: "https://example.com/pull/41" },
  ];

  const field = () => screen.getByRole("searchbox", { name: "Search" });

  it("is Home's, at the start of the top bar", () => {
    expect(homeScreen.TopStart).toBe(HomeSearch);
  });

  it("looks once typing stops, and opens a feature in the app and the rest where it lives", async () => {
    signedIn();
    const calls = serve({ "GET /api/search?q=ENG-9": { status: 200, body: { hits: HITS } } });
    render(<HomeSearch params={{}} />);
    expect(screen.getByRole("search")).toBeTruthy();
    expect(field().getAttribute("placeholder")).toBe("Search tickets, PRs, shas");
    fireEvent.change(field(), { target: { value: "ENG-9" } });
    expect(calls).toHaveLength(0);

    const ticket = await screen.findByRole("link", { name: /ENG-901/ });
    expect(calls.map((call) => call.url)).toEqual(["/api/search?q=ENG-9"]);
    expect(ticket.getAttribute("href")).toBe("/features/ENG-901");
    expect(ticket.getAttribute("target")).toBeNull();
    const unsent = screen.getByRole("link", { name: /ENG-923/ });
    expect(unsent.getAttribute("href")).toBe("/run/ENG-923");
    expect(unsent.getAttribute("target")).toBeNull();
    const pull = screen.getByRole("link", { name: /#41/ });
    expect(pull.getAttribute("href")).toBe("https://example.com/pull/41");
    expect(pull.getAttribute("target")).toBe("_blank");
    expect(screen.getByRole("status").textContent).toBe("3 found");
    expect(field().getAttribute("aria-expanded")).toBe("true");

    // Escape closes the list and leaves the words.
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(field().getAttribute("aria-expanded")).toBe("false");
    expect((field() as HTMLInputElement).value).toBe("ENG-9");
  });

  it("asks nothing for one character", async () => {
    signedIn();
    const calls = serve({});
    render(<HomeSearch params={{}} />);
    fireEvent.change(field(), { target: { value: "S" } });
    await new Promise((resolve) => window.setTimeout(resolve, 400));
    expect(calls).toHaveLength(0);
  });

  it("waits longer before looking up what looks like a sha, and looks at once on Enter", async () => {
    signedIn();
    const calls = serve({
      "GET /api/search?q=abcdef0": { status: 200, body: { hits: [] } },
      "GET /api/search?q=1234567": { status: 200, body: { hits: [] } },
    });
    render(<HomeSearch params={{}} />);
    fireEvent.change(field(), { target: { value: "abcdef0" } });
    // Past the pause for words, and not yet past the one for a sha: GitHub is asked about a sha.
    await new Promise((resolve) => window.setTimeout(resolve, 500));
    expect(calls).toHaveLength(0);
    await waitFor(() => expect(calls.map((call) => call.url)).toEqual(["/api/search?q=abcdef0"]), { timeout: 2000 });
    fireEvent.change(field(), { target: { value: "1234567" } });
    fireEvent.submit(screen.getByRole("search"));
    await waitFor(() => expect(calls.map((call) => call.url)).toEqual(["/api/search?q=abcdef0", "/api/search?q=1234567"]), {
      timeout: 250,
    });
  });

  it("says when nothing is found, and when the search failed", async () => {
    signedIn();
    serve({
      "GET /api/search?q=zz": { status: 200, body: { hits: [] } },
      "GET /api/search?q=yy": { status: 502, body: { error: "upstream", connector: "Linear" } },
    });
    render(<HomeSearch params={{}} />);
    fireEvent.change(field(), { target: { value: "zz" } });
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Nothing found for “zz”"));
    fireEvent.change(field(), { target: { value: "yy" } });
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("The search failed. Linear could not be reached."),
    );
  });

  it("says to try again shortly once too many commits were looked up", async () => {
    signedIn();
    serve({ "GET /api/search?q=abcdef0": { status: 429, body: { error: "try again shortly" } } });
    render(<HomeSearch params={{}} />);
    fireEvent.change(field(), { target: { value: "abcdef0" } });
    fireEvent.submit(screen.getByRole("search"));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe(
        "The search failed. Too many commits were looked up in the last minute. Try again shortly.",
      ),
    );
  });
});
