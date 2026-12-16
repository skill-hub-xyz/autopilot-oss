// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { arrive } from "../src/api/client";
import type { FeatureDetail, TicketRuns } from "../src/api/types";
import { Link, cameFrom, goBack, navigate, usePath } from "../src/lib/router";
import { TicketTop, runPath, ticketPath } from "../src/screens/ticket/TicketTop";
import { MINUTE, SESSION, ago, homeData, resetBrowser, serve, shellData, signedIn } from "./support";

/**
 * A ticket's two pages, its ticket page and its run page, and how a person gets to them, between
 * them and back: the top both carry (screens/ticket/TicketTop.tsx) and what the router keeps for
 * it. Every ticket and address is made up.
 */

const KEY = "ENG-903";

/** Back or Forward, as the browser does them: the address has changed once this resolves. */
function moved(go: () => void): Promise<void> {
  return act(async () => {
    const there = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
    go();
    await there;
  });
}

const settle = async () => {
  for (let i = 0; i < 8; i++) await act(async () => {});
};

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
  // A new entry, opened from none: a test before this one may have gone back, and what lay
  // ahead of it then is gone, so that the entries counted here are this test's own.
  window.history.pushState(null, "", "/");
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

describe("where a page was opened from", () => {
  it("is kept with the page, and is none for a page opened by its address", () => {
    expect(cameFrom()).toBeNull();
    navigate("/development");
    expect(cameFrom()).toBe("/");
    navigate(`/features/${KEY}`);
    expect(cameFrom()).toBe("/development");
    // With what the address asked for: the way back names the page, whatever it showed.
    window.history.replaceState(window.history.state, "", `/features/${KEY}?tab=files`);
    navigate("/runners");
    expect(cameFrom()).toBe(`/features/${KEY}?tab=files`);
  });

  it("stays what it was when a page takes the place of the one shown", () => {
    navigate(`/features/${KEY}`);
    const entries = window.history.length;
    navigate(`/run/${KEY}`, { replace: true });
    expect(window.location.pathname).toBe(`/run/${KEY}`);
    expect(window.history.length).toBe(entries);
    expect(cameFrom()).toBe("/");
    // An ordinary link adds to the way back, as before.
    navigate("/runners");
    expect(window.history.length).toBe(entries + 1);
    expect(cameFrom()).toBe(`/run/${KEY}`);
  });

  it("is believed only when it is a path of the app", () => {
    for (const state of [null, "/", 7, {}, { from: 7 }, { from: "" }, { from: "https://example.com/" }, { from: "//example.com/" }, { from: "development" }]) {
      window.history.replaceState(state, "", "/runners");
      expect(cameFrom(), JSON.stringify(state)).toBeNull();
    }
    window.history.replaceState({ from: "/development" }, "", "/runners");
    expect(cameFrom()).toBe("/development");
  });

  it("is where Back goes: the browser's own, or else the page named", async () => {
    navigate("/development");
    navigate(`/features/${KEY}`);
    await moved(() => goBack("/runners"));
    expect(window.location.pathname).toBe("/development");
    // Forward is still there: nothing was added to go back.
    await moved(() => window.history.forward());
    expect(window.location.pathname).toBe(`/features/${KEY}`);
    // Opened by its address: there is nowhere to go back to, so it goes where it is told.
    window.history.replaceState(null, "", `/features/${KEY}`);
    const entries = window.history.length;
    goBack("/runners");
    expect(window.location.pathname).toBe("/runners");
    expect(window.history.length).toBe(entries + 1);
  });

  it("is left alone by a link that replaces, and the browser keeps a click with a modifier key", () => {
    navigate(`/features/${KEY}`);
    function Here() {
      return <span data-testid="path">{usePath()}</span>;
    }
    render(
      <>
        <Here />
        <Link href={`/run/${KEY}`} replace>
          Run
        </Link>
      </>,
    );
    const entries = window.history.length;
    // A new tab, a new window: the browser's, and this page stays where it is.
    for (const key of [{ metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      fireEvent.click(screen.getByRole("link", { name: "Run" }), key);
      expect(window.location.pathname).toBe(`/features/${KEY}`);
    }
    fireEvent.click(screen.getByRole("link", { name: "Run" }));
    expect(screen.getByTestId("path").textContent).toBe(`/run/${KEY}`);
    expect(window.history.length).toBe(entries);
    expect(cameFrom()).toBe("/");
  });
});

describe("the top of a ticket's two pages", () => {
  const back = () => screen.getByRole("link", { name: /^Back to/ });
  const sides = () =>
    within(screen.getByRole("navigation", { name: `Pages of ${KEY}` }))
      .getAllByRole("link")
      .map((link) => [link.textContent, link.getAttribute("href"), link.getAttribute("aria-current")]);

  it("names the two pages, and marks the one shown", () => {
    expect(ticketPath(KEY)).toBe(`/features/${KEY}`);
    expect(runPath(KEY)).toBe(`/run/${KEY}`);
    render(<TicketTop ticketKey={KEY} on="ticket" title="Show the plan name" />);
    expect(sides()).toEqual([
      ["Ticket", `/features/${KEY}`, "page"],
      ["Run", `/run/${KEY}`, null],
    ]);
    cleanup();
    render(<TicketTop ticketKey={KEY} on="run" title="Show the plan name" />);
    expect(sides()).toEqual([
      ["Ticket", `/features/${KEY}`, null],
      ["Run", `/run/${KEY}`, "page"],
    ]);
  });

  it("lays out the same on both: the way back, the ticket over its title with the actions beside, then the switch", () => {
    const { container } = render(
      <TicketTop ticketKey={KEY} on="run" title="Show the plan name" meta={<span>{KEY} in Linear</span>}>
        <button>Stop run</button>
      </TicketTop>,
    );
    const top = container.querySelector(".ticket-top") as HTMLElement;
    expect([...top.children].map((child) => child.className)).toEqual(["ticket-top__back", "ticket-top__header", "tabs ticket-top__switch"]);
    const header = top.querySelector("header") as HTMLElement;
    expect([...header.children].map((child) => child.className)).toEqual(["ticket-top__start", "ticket-top__end"]);
    expect([...header.querySelector(".ticket-top__start")!.children].map((child) => child.className)).toEqual(["ticket-top__meta", "page-title"]);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Show the plan name");
    expect(within(header.querySelector(".ticket-top__end") as HTMLElement).getByRole("button", { name: "Stop run" })).toBeTruthy();
    cleanup();
    // Without actions there is no empty place for them, and without a title no header at all.
    const bare = render(<TicketTop ticketKey={KEY} on="ticket" title={KEY} />);
    expect(bare.container.querySelector(".ticket-top__end")).toBeNull();
    cleanup();
    const untitled = render(<TicketTop ticketKey={KEY} on="run" />);
    expect(untitled.container.querySelector("header")).toBeNull();
    expect(screen.queryByRole("heading")).toBeNull();
    expect(sides()).toHaveLength(2);
  });

  it("names the way back by where the page was opened from", () => {
    const opened: [string, string][] = [
      ["/", "Back to Home"],
      ["/development", "Back to Development"],
      ["/development?tab=pulls", "Back to Development"],
      ["/releases", "Back to Releases"],
      ["/runners", "Back to Runners"],
      ["/runners/123456", "Back to Run log"],
      ["/new", "Back to New task"],
      ["/features/ENG-12", "Back to ENG-12"],
      ["/run/ENG-12", "Back to ENG-12"],
    ];
    for (const [from, name] of opened) {
      window.history.replaceState({ from }, "", `/features/${KEY}`);
      render(<TicketTop ticketKey={KEY} on="ticket" title={KEY} />);
      expect(back().textContent, from).toBe(name);
      // The address it names is the link's own: a new tab opens it.
      expect(back().getAttribute("href"), from).toBe(from);
      cleanup();
    }
  });

  it("leads to Development when the page was opened from none, or from an address the app does not have", () => {
    for (const state of [null, { from: "/no/such/page" }, { from: "//example.com" }]) {
      window.history.replaceState(state, "", `/features/${KEY}`);
      render(<TicketTop ticketKey={KEY} on="ticket" title={KEY} />);
      expect(back().textContent).toBe("Back to Development");
      expect(back().getAttribute("href")).toBe("/development");
      cleanup();
    }
    window.history.replaceState(null, "", `/features/${KEY}`);
    render(<TicketTop ticketKey={KEY} on="ticket" title={KEY} />);
    const entries = window.history.length;
    fireEvent.click(back());
    expect(window.location.pathname).toBe("/development");
    expect(window.history.length).toBe(entries + 1);
  });

  it("goes back as the browser does, and leaves a click with a modifier key to the browser", async () => {
    navigate("/development");
    navigate(`/run/${KEY}`);
    render(<TicketTop ticketKey={KEY} on="run" title={KEY} />);
    fireEvent.click(back(), { metaKey: true });
    expect(window.location.pathname).toBe(`/run/${KEY}`);
    await moved(() => fireEvent.click(back()));
    expect(window.location.pathname).toBe("/development");
    await moved(() => window.history.forward());
    expect(window.location.pathname).toBe(`/run/${KEY}`);
  });

  it("switches in place: the other page takes this one's place, and Back leaves both", async () => {
    navigate("/development");
    navigate(`/features/${KEY}`);
    const entries = window.history.length;
    function Top() {
      return <TicketTop ticketKey={KEY} on={usePath().startsWith("/run/") ? "run" : "ticket"} title={KEY} />;
    }
    render(<Top />);
    for (const [name, path] of [["Run", `/run/${KEY}`], ["Ticket", `/features/${KEY}`], ["Run", `/run/${KEY}`]] as const) {
      fireEvent.click(screen.getByRole("link", { name }));
      expect(window.location.pathname).toBe(path);
      expect(screen.getByRole("link", { name }).getAttribute("aria-current")).toBe("page");
      expect(window.history.length).toBe(entries);
      expect(back().textContent).toBe("Back to Development");
    }
    await moved(() => window.history.back());
    expect(window.location.pathname).toBe("/development");
  });
});

describe("through the app, from Home to a ticket and back", () => {
  const TITLE = "Show the plan name on the billing page";
  const RUN = "0123456789ab";

  const feature: FeatureDetail = {
    key: KEY,
    title: TITLE,
    url: `https://example.com/linear/${KEY}`,
    status: "needs_you",
    state: "In Review",
    doneEarly: false,
    longThread: false,
    repos: [],
    thread: [],
    runs: [{ runId: RUN, kind: "code", repo: "web", startedAt: ago(60 * MINUTE), endedAt: ago(40 * MINUTE), outcome: "pull_request" }],
    questions: [],
    stopped: null,
    account: null,
    pending: null,
    can: { merge: [{ repo: "example-org/web", number: 12, sha: "a".repeat(40) }], mergeWait: null, answer: false, requestChanges: true, retry: false, drop: false },
    ages: { linear: ago(MINUTE), github: ago(MINUTE), readiness: null },
    generatedAt: ago(MINUTE),
  };

  const runs: TicketRuns = {
    ticket: { key: KEY, title: TITLE, url: `https://example.com/linear/${KEY}` },
    current: null,
    earlier: [
      {
        runId: RUN,
        kind: "run",
        ticketKey: KEY,
        ticketTitle: TITLE,
        ticketUrl: `https://example.com/linear/${KEY}`,
        repo: "web",
        state: "done",
        phase: 5,
        doing: "",
        command: null,
        filesChanged: 2,
        startedAt: ago(60 * MINUTE),
        endedAt: ago(40 * MINUTE),
        pullUrl: "https://example.com/github/web/pull/12",
      },
    ],
    generatedAt: ago(0),
  };

  function open(home = homeData(), detail: FeatureDetail = feature) {
    signedIn();
    const calls = serve({
      "GET /api/session": { status: 200, body: SESSION },
      "GET /api/shell": { status: 200, body: shellData() },
      "GET /api/home": { status: 200, body: home },
      [`GET /api/features/${KEY}`]: { status: 200, body: detail },
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: runs },
      [`GET /api/runs/${RUN}/events`]: { status: 200, body: { runId: RUN, events: [], next: null, done: true, missing: "no_log" } },
    });
    render(<App arrival={arrive()} />);
    return calls;
  }

  const heading = () => screen.getByRole("heading", { level: 1 }).textContent;
  const current = () => within(screen.getByRole("navigation", { name: `Pages of ${KEY}` })).getByRole("link", { current: "page" }).textContent;

  it("opens the ticket's page from what needs the person, switches to its run and back, and returns to Home", async () => {
    open();
    await settle();
    expect(heading()).toBe("Home");
    const entries = window.history.length;

    // What needs the person leads to the ticket's page.
    const card = screen.getAllByRole("listitem").find((item) => item.textContent?.includes(KEY))!;
    fireEvent.click(within(card).getByRole("link", { name: "Review and merge" }));
    await settle();
    expect(window.location.pathname).toBe(`/features/${KEY}`);
    expect(heading()).toBe(TITLE);
    expect(current()).toBe("Ticket");
    expect(screen.getByRole("button", { name: "Merge feature · 1 PR" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to Home" })).toBeTruthy();
    expect(window.history.length).toBe(entries + 1);

    // The run page is the same ticket's other side: same top, same way back, nothing added to it.
    fireEvent.click(screen.getByRole("link", { name: "Run" }));
    await settle();
    expect(window.location.pathname).toBe(`/run/${KEY}`);
    expect(heading()).toBe(TITLE);
    expect(current()).toBe("Run");
    expect(screen.getByRole("link", { name: "Back to Home" })).toBeTruthy();
    expect(window.history.length).toBe(entries + 1);
    // Its next step is the ticket's: it leads back to where the merge is.
    const next = screen.getByRole("region", { name: "Ready to merge" });
    expect(next.textContent).toContain("web #12 can be merged now.");
    fireEvent.click(within(next).getByRole("link", { name: "Review and merge" }));
    await settle();
    expect(window.location.pathname).toBe(`/features/${KEY}`);
    expect(current()).toBe("Ticket");
    expect(window.history.length).toBe(entries + 1);

    // Back, the page's own, leaves the ticket for where it was opened from.
    await moved(() => fireEvent.click(screen.getByRole("link", { name: "Back to Home" })));
    await settle();
    expect(window.location.pathname).toBe("/");
    expect(heading()).toBe("Home");
  });

  it("opens the ticket's page from a conflict fix's See the steps on Home, and its run page leads back to it", async () => {
    const conflicts = { state: "fixing" as const, repo: "example-org/web", number: 12, line: "Fixing merge conflicts in #12", at: ago(MINUTE) };
    const home = homeData();
    const row = { ...home.tickets.find((ticket) => ticket.key === KEY)!, title: TITLE, status: "agent_working" as const, conflicts };
    open(
      { ...home, gates: home.gates.filter((one) => one.ticketKey !== KEY), tickets: [row, ...home.tickets.filter((ticket) => ticket.key !== KEY)] },
      { ...feature, status: "agent_working", conflicts, can: { ...feature.can, merge: [] } },
    );
    await settle();
    expect(heading()).toBe("Home");
    fireEvent.click(screen.getByRole("link", { name: `See the steps, ${KEY}` }));
    await settle();
    expect(window.location.pathname).toBe(`/features/${KEY}`);
    expect(screen.getByRole("link", { name: "Back to Home" })).toBeTruthy();
    // The run page has no run going: it says the fix goes without one, and leads to the ticket's page.
    fireEvent.click(screen.getByRole("link", { name: "Run" }));
    await settle();
    expect(screen.getByRole("link", { name: "Back to Home" })).toBeTruthy();
    const next = screen.getByRole("region", { name: "No run under way" });
    expect(next.textContent).toContain("Fixing merge conflicts in #12.");
    fireEvent.click(within(next).getByRole("link", { name: "See the steps" }));
    await settle();
    expect(window.location.pathname).toBe(`/features/${KEY}`);
    expect(screen.getByRole("link", { name: "Back to Home" })).toBeTruthy();
  });

  it("shows the ticket's two pages under Development in the sidebar, and names each in the browser's tab", async () => {
    window.history.replaceState(null, "", `/features/${KEY}`);
    open();
    await settle();
    expect(document.title).toBe(`${KEY} · Feature · Autopilot`);
    const nav = () => screen.getAllByRole("link", { current: "page" }).map((link) => link.textContent);
    expect(nav()).toEqual(expect.arrayContaining(["Ticket"]));
    fireEvent.click(screen.getByRole("link", { name: "Run" }));
    await settle();
    expect(document.title).toBe(`${KEY} · Live run · Autopilot`);
    // Opened by its address: the way back is Development, which lists every ticket.
    expect(screen.getByRole("link", { name: "Back to Development" }).getAttribute("href")).toBe("/development");
  });
});
