// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOT_YOUR_RUN } from "@autopilot/core/screens";
import { SignedOutError } from "../src/api/client";
import type {
  CreatedTickets,
  DraftState,
  LinearUsage,
  RunEventsPage,
  TicketDraft,
  TicketView,
} from "../src/api/types";
import { getDraft, saveDraft } from "../src/screens/new-task/api";
import { NewTaskPage } from "../src/screens/new-task/NewTaskPage";
import { DRAFT_POLL_MS, EVENTS_POLL_MS } from "../src/screens/new-task/useDraft";
import { NOW, TOKEN, TOKEN_KEY, held, resetBrowser, serve, shellData, signedIn, type Call, type Reply } from "./support";

/**
 * New task, against a stand-in server: the composer, the draft as its task writes it, the
 * draft as the person checks it, and what saving makes. Nothing here calls Linear or Claude.
 */

const ID = "0123456789ab";
const LINEAR = "https://example.com/linear";

const LONG =
  "When a user opens an order that no longer exists, GET /orders/:id answers 500. It should answer 404 " +
  "with a clear message, and the app should show its existing not-found state instead of an error.";

function ticketDraft(over: Partial<TicketDraft> = {}): TicketDraft {
  return {
    title: "Return 404 for a missing class",
    description: LONG,
    repos: [
      { repo: "backend", reason: "the order handler answers 500" },
      { repo: "mobile", reason: "the order screen needs its not-found state" },
    ],
    doneWhen: ["A missing class id answers 404, not 500", "The app shows the not-found state"],
    figmaUrl: null,
    readiness: "ready",
    reason: "Has acceptance criteria",
    gaps: [{ text: "No Figma link.", fix: "Add one if the screen needs a new design." }],
    ...over,
  };
}

function draftState(over: Partial<DraftState> = {}): DraftState {
  return {
    draftId: ID,
    state: "ready",
    draft: ticketDraft(),
    error: null,
    asked: { text: "A missing order gives a 500.", figmaUrl: null, repos: ["backend", "mobile", "web"], picked: false },
    ticket: null,
    created: null,
    savedFields: null,
    startedAt: new Date(NOW - 60_000).toISOString(),
    generatedAt: new Date(NOW).toISOString(),
    ...over,
  };
}

const DRAFTING = draftState({ state: "drafting", draft: null });

function ticketView(over: Partial<TicketView> = {}): TicketView {
  return {
    key: "ENG-931",
    title: "[FE-web] Show the empty state on the orders page",
    description: "The orders page is blank when there are no orders.",
    url: `${LINEAR}/ENG-931`,
    repo: "web",
    readiness: "needs_input",
    reason: "Too short to act on",
    closed: false,
    labelled: false,
    generatedAt: new Date(NOW).toISOString(),
    ...over,
  };
}

const USAGE: LinearUsage = {
  used: 173,
  more: false,
  limit: 250,
  creator: "Sample Owner",
  generatedAt: new Date(NOW).toISOString(),
};

const CREATED: CreatedTickets = {
  parent: { key: "ENG-641", url: `${LINEAR}/ENG-641`, repo: null, sent: false },
  tickets: [
    { key: "ENG-642", url: `${LINEAR}/ENG-642`, repo: "backend", sent: true },
    { key: "ENG-643", url: `${LINEAR}/ENG-643`, repo: "mobile", sent: true },
  ],
  notSent: null,
};

const UNSENT: CreatedTickets = {
  ...CREATED,
  tickets: CREATED.tickets.map((ticket) => ({ ...ticket, sent: false })),
};

/** A page of events with none in it: the task is not listed yet, or has printed nothing. */
const NO_LOG = { runId: ID, events: [], next: null, done: true, missing: "no_log" };

/** The draft's id, as the page made it. */
const ANY_ID = expect.stringMatching(/^[0-9a-f]{12}$/);

function events(doing: string): RunEventsPage {
  return {
    runId: ID,
    events: [
      { v: 1, seq: 1, ts: new Date(NOW).toISOString(), runId: ID, phase: 0, kind: "run", title: doing, doing },
    ],
    next: "1",
    done: false,
  };
}

let calls: Call[] = [];

function server(routes: Record<string, Reply | Reply[]> = {}) {
  calls = serve({
    "GET /api/shell": { status: 200, body: shellData({ slots: { used: 0, total: 2 } }) },
    "GET /api/linear/usage": { status: 200, body: USAGE },
    "POST /api/drafts": { status: 200, body: { draftId: ID } },
    [`GET /api/drafts/${ID}`]: { status: 200, body: draftState() },
    [`GET /api/runs/${ID}/events`]: { status: 501, body: { error: "not built yet" } },
    ...routes,
  });
  return calls;
}

const made = (method: string, url: string) => calls.filter((call) => call.method === method && call.url === url);
const sent = (method: string, url: string) => JSON.parse(made(method, url).at(-1)?.body ?? "null") as unknown;

/** Lets the stand-in server's answers arrive, and React show them. */
async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => {});
}

async function open(address = "/new") {
  window.history.replaceState(null, "", address);
  const view = render(<NewTaskPage params={{}} />);
  await settle();
  return view;
}

const address = () => window.location.pathname + window.location.search;
const words = () => screen.getByRole("textbox", { name: /Describe the task|Anything to add/ });
const draftButton = () => screen.getByRole("button", { name: /Draft the ticket|Drafting/ });
const draftRegion = () => screen.getByRole("region", { name: "2 · Check the draft" });
const press = async (name: string | RegExp) => {
  fireEvent.click(screen.getByRole("button", { name }));
  await settle();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  vi.stubGlobal("scrollTo", vi.fn());
  signedIn();
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

describe("the composer", () => {
  it("asks Claude nothing until Draft is pressed, then starts one draft with what was asked", async () => {
    server();
    await open();
    expect(screen.getByRole("heading", { level: 1, name: "New task" })).toBeTruthy();
    fireEvent.change(words(), { target: { value: "  A missing order gives a 500.  " } });
    fireEvent.click(screen.getByRole("radio", { name: "site" }));
    fireEvent.click(screen.getByRole("button", { name: "Add a Figma link" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Figma link" }), {
      target: { value: "https://www.figma.com/design/abc123/Orders" },
    });
    await settle();
    expect(made("POST", "/api/drafts")).toHaveLength(0);
    expect(calls.some((call) => call.url.startsWith("/api/drafts/"))).toBe(false);

    await press("Draft the ticket");
    expect(made("POST", "/api/drafts")).toHaveLength(1);
    expect(sent("POST", "/api/drafts")).toEqual({
      draftId: ANY_ID,
      text: "A missing order gives a 500.",
      repos: ["web"],
      figmaUrl: "https://www.figma.com/design/abc123/Orders",
    });
    // Opened again, or reloaded, the page shows the same draft.
    expect(address()).toBe(`/new?draft=${ID}`);
    expect(within(draftRegion()).getByRole("textbox", { name: "Title" })).toHaveProperty(
      "value",
      "Return 404 for a missing class",
    );
  });

  it("lets Autopilot pick the repositories unless the person picks one", async () => {
    server();
    await open();
    expect(screen.getByRole("radio", { name: "Autopilot picks" })).toHaveProperty("checked", true);
    expect(screen.getAllByRole("radio").map((radio) => radio.parentElement?.textContent)).toEqual([
      "Autopilot picks",
      "api",
      "app",
      "site",
    ]);
    fireEvent.change(words(), { target: { value: "Fix it" } });
    await press("Draft the ticket");
    expect(sent("POST", "/api/drafts")).toEqual({ draftId: ANY_ID, text: "Fix it", repos: [] });
  });

  it("drafts nothing from nothing, or from a link that is not Figma's", async () => {
    server();
    await open();
    await press("Draft the ticket");
    expect(screen.getByRole("alert").textContent).toBe("Say what you want done, or start from a Linear ticket.");
    fireEvent.change(words(), { target: { value: "Fix it" } });
    fireEvent.click(screen.getByRole("button", { name: "Add a Figma link" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Figma link" }), {
      target: { value: "https://example.com/design" },
    });
    await press("Draft the ticket");
    expect(screen.getByRole("alert").textContent).toMatch(/^A Figma link is an address on figma\.com\./);
    expect(made("POST", "/api/drafts")).toHaveLength(0);
  });

  it("says why the server would not draft", async () => {
    server({ "POST /api/drafts": { status: 409, body: { error: "every agent slot is in use", running: 2, limit: 2 } } });
    await open();
    fireEvent.change(words(), { target: { value: "Fix it" } });
    await press("Draft the ticket");
    expect(screen.getByRole("alert").textContent).toBe("Every agent slot is in use. Draft the ticket when a run ends.");
    expect(draftButton()).toHaveProperty("disabled", false);
    expect(address()).toBe("/new");
  });

  it("asks again under the same id when no answer came, so a second task cannot start", async () => {
    server({
      "POST /api/drafts": [
        { status: 502, body: { error: "upstream", connector: "AWS" } },
        { status: 200, body: { draftId: ID } },
      ],
    });
    await open();
    fireEvent.change(words(), { target: { value: "Fix it" } });
    await press("Draft the ticket");
    expect(screen.getByRole("alert").textContent).toBe("AWS could not be reached.");
    await press("Draft the ticket");
    const [first, second] = made("POST", "/api/drafts").map((call) => JSON.parse(call.body ?? "{}") as { draftId: string });
    expect(second!.draftId).toBe(first!.draftId);
    expect(address()).toBe(`/new?draft=${ID}`);
  });

  it("keeps the id while every agent slot is in use, so the draft starts under it when one frees", async () => {
    server({
      "POST /api/drafts": [
        { status: 409, body: { error: "every agent slot is in use", running: 2, limit: 2 } },
        { status: 200, body: { draftId: ID } },
      ],
    });
    await open();
    fireEvent.change(words(), { target: { value: "Fix it" } });
    await press("Draft the ticket");
    await press("Draft the ticket");
    const ids = made("POST", "/api/drafts").map((call) => (JSON.parse(call.body ?? "{}") as { draftId: string }).draftId);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(address()).toBe(`/new?draft=${ID}`);
  });

  it("makes a new id when the id is somebody else's, or for other words", async () => {
    server({
      "POST /api/drafts": [
        { status: 409, body: { error: "that draft is somebody else's" } },
        { status: 502, body: { error: "upstream", connector: "AWS" } },
        { status: 502, body: { error: "upstream", connector: "AWS" } },
      ],
    });
    await open();
    fireEvent.change(words(), { target: { value: "Fix it" } });
    await press("Draft the ticket");
    expect(screen.getByRole("alert").textContent).toBe("That draft could not be started. Draft the ticket again.");
    await press("Draft the ticket");
    fireEvent.change(words(), { target: { value: "Fix it now" } });
    await press("Draft the ticket");
    const ids = made("POST", "/api/drafts").map((call) => (JSON.parse(call.body ?? "{}") as { draftId: string }).draftId);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
  });
});

describe("the draft while it is written", () => {
  it("shows what the task is doing, asks again every two seconds, and stops once it is ready", async () => {
    server({
      [`GET /api/drafts/${ID}`]: [
        { status: 200, body: DRAFTING },
        { status: 200, body: DRAFTING },
        { status: 200, body: draftState() },
      ],
      [`GET /api/runs/${ID}/events`]: { status: 200, body: events("Cloning api") },
    });
    await open();
    fireEvent.change(words(), { target: { value: "Fix it" } });
    await press("Draft the ticket");
    const region = draftRegion();
    expect(within(region).getByText("Drafting")).toBeTruthy();
    expect(region.textContent).toContain("Cloning api");
    // One draft at a time.
    expect(draftButton()).toHaveProperty("disabled", true);

    await act(async () => vi.advanceTimersByTime(DRAFT_POLL_MS));
    await settle();
    expect(within(draftRegion()).getByText("Drafting")).toBeTruthy();
    await act(async () => vi.advanceTimersByTime(DRAFT_POLL_MS));
    await settle();
    expect(within(draftRegion()).getByRole("textbox", { name: "Title" })).toBeTruthy();
    expect(made("GET", `/api/drafts/${ID}`)).toHaveLength(3);

    await act(async () => vi.advanceTimersByTime(10 * DRAFT_POLL_MS));
    await settle();
    expect(made("GET", `/api/drafts/${ID}`)).toHaveLength(3);
    expect(draftButton()).toHaveProperty("disabled", false);
  });

  it("does without the task's events when they cannot be had", async () => {
    server({ [`GET /api/drafts/${ID}`]: { status: 200, body: DRAFTING } });
    await open();
    fireEvent.change(words(), { target: { value: "Fix it" } });
    await press("Draft the ticket");
    for (let i = 0; i < 5; i++) {
      await act(async () => vi.advanceTimersByTime(EVENTS_POLL_MS));
      await settle();
    }
    // Three tries, then no more; the draft itself is still read.
    expect(made("GET", `/api/runs/${ID}/events`)).toHaveLength(3);
    expect(made("GET", `/api/drafts/${ID}`).length).toBeGreaterThan(3);
    expect(within(draftRegion()).getByText("Drafting")).toBeTruthy();
  });

  it("says the task is starting while no record of its steps is found, and asks every five seconds", async () => {
    server({
      [`GET /api/drafts/${ID}`]: { status: 200, body: DRAFTING },
      [`GET /api/runs/${ID}/events`]: [
        { status: 200, body: NO_LOG },
        { status: 200, body: NO_LOG },
        { status: 200, body: events("Claude Code is reading the code") },
      ],
    });
    await open();
    fireEvent.change(words(), { target: { value: "Fix it" } });
    await press("Draft the ticket");
    expect(draftRegion().textContent).toContain("The draft task is starting.");
    await act(async () => vi.advanceTimersByTime(EVENTS_POLL_MS - 1));
    await settle();
    expect(made("GET", `/api/runs/${ID}/events`)).toHaveLength(1);
    await act(async () => vi.advanceTimersByTime(1));
    await settle();
    expect(made("GET", `/api/runs/${ID}/events`)).toHaveLength(2);
    expect(draftRegion().textContent).toContain("The draft task is starting.");
    await act(async () => vi.advanceTimersByTime(EVENTS_POLL_MS));
    await settle();
    expect(draftRegion().textContent).toContain("Claude Code is reading the code");
    expect(draftRegion().textContent).not.toContain("starting");
  });

  it("asks nothing about the task's steps once the draft is ready", async () => {
    server({ [`GET /api/runs/${ID}/events`]: { status: 200, body: events("Claude Code is reading the code") } });
    await open(`/new?draft=${ID}`);
    await act(async () => vi.advanceTimersByTime(3 * EVENTS_POLL_MS));
    await settle();
    expect(made("GET", `/api/runs/${ID}/events`)).toHaveLength(0);
  });

  it("says plainly that the steps are not on record once a draft is over without them", async () => {
    server({
      [`GET /api/drafts/${ID}`]: {
        status: 200,
        body: draftState({ state: "failed", draft: null, error: "The draft task stopped without a result." }),
      },
      [`GET /api/runs/${ID}/events`]: { status: 200, body: NO_LOG },
    });
    await open(`/new?draft=${ID}`);
    expect(draftRegion().textContent).toContain("Its steps are not on record.");
    await act(async () => vi.advanceTimersByTime(3 * EVENTS_POLL_MS));
    await settle();
    expect(made("GET", `/api/runs/${ID}/events`)).toHaveLength(1);
  });

  it("says why a draft failed", async () => {
    server({
      [`GET /api/drafts/${ID}`]: {
        status: 200,
        body: draftState({ state: "failed", draft: null, error: "The draft task stopped without a result." }),
      },
    });
    await open(`/new?draft=${ID}`);
    const region = draftRegion();
    expect(within(region).getByText("Failed")).toBeTruthy();
    expect(within(region).getByRole("alert").textContent).toBe("The draft task stopped without a result.");
  });
});

describe("checking the draft", () => {
  async function ready(routes: Record<string, Reply | Reply[]> = {}, state: DraftState = draftState()) {
    server({ [`GET /api/drafts/${ID}`]: { status: 200, body: state }, ...routes });
    await open(`/new?draft=${ID}`);
    return draftRegion();
  }

  it("shows the draft as the composer asked for it, with what it still lacks", async () => {
    const region = await ready();
    // The composer shows what was asked.
    expect(words()).toHaveProperty("value", "A missing order gives a 500.");
    expect(within(region).getByText("Ready · Has acceptance criteria")).toBeTruthy();
    expect(within(region).getByRole("textbox", { name: "What the ticket says" })).toHaveProperty("value", LONG);
    expect(within(region).getByRole("checkbox", { name: /api · the order handler answers 500/ })).toBeTruthy();
    expect(region.textContent).toContain("Becomes a feature with one ticket per repository. They run in parallel.");
    expect(within(region).getByRole("list", { name: "What the ticket still lacks" }).textContent).toBe(
      "No Figma link. Add one if the screen needs a new design.",
    );
  });

  it("works its readiness out again as the draft changes", async () => {
    const region = await ready();
    // Without done-when it lacks details: it starts all the same, and Claude will ask.
    fireEvent.change(within(region).getByRole("textbox", { name: "Done when" }), { target: { value: " \n " } });
    expect(within(region).getByText("Needs input · No acceptance criteria")).toBeTruthy();
    expect(within(region).getByRole("button", { name: "Create and start" })).toHaveProperty("disabled", false);
    expect(within(region).queryByRole("status")).toBeNull();
    expect(region.textContent).toContain("No acceptance criteria. Claude will ask what done means.");

    // A title that names infrastructure: Autopilot does not start it.
    fireEvent.change(within(region).getByRole("textbox", { name: "Title" }), { target: { value: "Move the API behind the new load balancer" } });
    expect(within(region).getByRole("button", { name: "Create and start" })).toHaveProperty("disabled", true);
    expect(within(region).getByRole("status").textContent).toBe(
      "Autopilot does not start this ticket: infrastructure work. Change the draft, or save it to Linear only.",
    );
    expect(within(region).getByRole("button", { name: "Save to Linear only" })).toHaveProperty("disabled", false);

    fireEvent.change(within(region).getByRole("textbox", { name: "Title" }), { target: { value: "  " } });
    expect(within(region).getByRole("button", { name: "Save to Linear only" })).toHaveProperty("disabled", true);
    expect(within(region).getByRole("status").textContent).toBe("The ticket needs a title.");
  });

  it("creates the feature and a ticket per repository, and says what it made", async () => {
    const answer = held();
    const region = await ready({ "POST /api/tickets": answer.reply });
    fireEvent.change(within(region).getByRole("textbox", { name: "Done when" }), {
      target: { value: "A missing class id answers 404, not 500\n\n  The app shows the not-found state  \n" },
    });
    const asked = Date.now();
    await press("Create and start");
    // The answer takes a while: a run may start before it comes.
    vi.setSystemTime(asked + 90_000);
    answer.give({ status: 200, body: CREATED });
    await settle();
    expect(sent("POST", "/api/tickets")).toEqual({
      draftId: ID,
      start: true,
      draft: {
        title: "Return 404 for a missing class",
        description: LONG,
        repos: [
          { repo: "backend", reason: "the order handler answers 500" },
          { repo: "mobile", reason: "the order screen needs its not-found state" },
        ],
        doneWhen: ["A missing class id answers 404, not 500", "The app shows the not-found state"],
        figmaUrl: null,
      },
    });
    const saved = within(draftRegion()).getByRole("status");
    expect(saved.textContent).toContain("Created 3 tickets in Linear.");
    expect(within(saved).getByRole("link", { name: /ENG-641/ }).getAttribute("href")).toBe(`${LINEAR}/ENG-641`);
    expect(saved.textContent).toContain("ENG-642 (opens in a new tab)apiSent to Autopilot");
    expect(saved.textContent).toContain("ENG-643 (opens in a new tab)appSent to Autopilot");
    // Sent is not started: nothing claims a run until the run shows.
    expect(saved.textContent).not.toMatch(/started/i);
    expect(saved.textContent).toContain("Until the run shows on its page, nothing is running.");
    // Each sent ticket links to its own live run, and the page goes on to the first one's,
    // which waits there for a run started since Create and start was pressed.
    const watch = within(saved).getAllByRole("link", { name: "Watch the run" });
    expect(watch.map((link) => link.getAttribute("href"))).toEqual(["/run/ENG-642", "/run/ENG-643"]);
    expect(address()).toBe(`/run/ENG-642?sent=${asked}`);
  });

  it("says which tickets went to Autopilot and which did not, and sends the rest", async () => {
    const partly: CreatedTickets = {
      ...CREATED,
      tickets: [CREATED.tickets[0]!, { ...CREATED.tickets[1]!, sent: false }],
      notSent: "Linear could not be reached.",
    };
    const rest = held();
    const region = await ready({
      "POST /api/tickets": [{ status: 200, body: partly }, rest.reply],
    });
    await press("Create and start");
    // Something was not sent, so the page stays: it says what, and sends the rest.
    expect(address()).toBe(`/new?draft=${ID}`);
    const saved = within(draftRegion()).getByRole("status");
    expect(saved.textContent).toContain("ENG-642 (opens in a new tab)apiSent to Autopilot");
    expect(saved.textContent).toContain("ENG-643 (opens in a new tab)appNot sent");
    expect(within(saved).getByRole("alert").textContent).toContain("Not sent: ENG-643. Linear could not be reached.");
    expect(region).toBeTruthy();

    // Minutes later the rest is sent, and the answer takes a while.
    vi.setSystemTime(Date.now() + 10 * 60_000);
    const asked = Date.now();
    await press("Send it");
    vi.setSystemTime(asked + 90_000);
    rest.give({ status: 200, body: CREATED });
    await settle();
    expect(made("POST", "/api/tickets")).toHaveLength(2);
    // Everything is sent now. The page goes on to the live run of the ticket this send sent,
    // waiting for a run started since it was asked for: ENG-642's may be over by now.
    expect(address()).toBe(`/run/ENG-643?sent=${asked}`);
    // What was saved is sent: nothing is sent again to change it.
    expect(sent("POST", "/api/tickets")).toEqual({ draftId: ID, start: true });
    expect(within(draftRegion()).getByRole("status").textContent).not.toContain("Not sent");
  });

  it("shows what was saved, and no longer lets it change, once saving has begun", async () => {
    const partly = draftState({
      savedFields: {
        title: "Return 404 for a missing class",
        description: LONG,
        repos: [{ repo: "backend", reason: "the order handler answers 500" }],
        doneWhen: ["A missing class id answers 404, not 500"],
        figmaUrl: null,
      },
    });
    server({
      [`GET /api/drafts/${ID}`]: [
        { status: 200, body: draftState() },
        { status: 200, body: partly },
      ],
      "POST /api/tickets": [
        { status: 502, body: { error: "upstream", connector: "Linear" } },
        { status: 200, body: CREATED },
      ],
    });
    await open(`/new?draft=${ID}`);
    fireEvent.change(within(draftRegion()).getByRole("textbox", { name: "Title" }), { target: { value: "Edited" } });
    await press("Create and start");
    // The save failed part way: the draft is read again, and shows what was saved.
    const region = draftRegion();
    expect(within(region).getByRole("alert").textContent).toBe("Linear could not be reached.");
    expect(region.textContent).toContain("Saving has begun, so this draft can no longer change. Finish saving it as it is.");
    const title = within(region).getByRole("textbox", { name: "Title" });
    expect(title).toHaveProperty("value", "Return 404 for a missing class");
    expect(title).toHaveProperty("readOnly", true);
    expect(within(region).getByRole("checkbox", { name: /api/ })).toHaveProperty("checked", true);
    expect(within(region).getByRole("checkbox", { name: /app/ })).toHaveProperty("checked", false);
    expect(within(region).getByRole("checkbox", { name: /app/ })).toHaveProperty("disabled", true);
    expect(within(region).getByRole("textbox", { name: "Done when" })).toHaveProperty(
      "value",
      "A missing class id answers 404, not 500",
    );

    // Finished as it was saved: nothing is sent to change it.
    await press("Create and start");
    expect(sent("POST", "/api/tickets")).toEqual({ draftId: ID, start: true });
    expect(within(draftRegion()).getByRole("status").textContent).toContain("Created 3 tickets in Linear.");
  });

  it("leaves out a repository the person unticks", async () => {
    const one: CreatedTickets = {
      parent: null,
      tickets: [{ key: "ENG-644", url: `${LINEAR}/ENG-644`, repo: "backend", sent: false }],
      notSent: null,
    };
    const region = await ready({ "POST /api/tickets": { status: 200, body: one } });
    fireEvent.click(within(region).getByRole("checkbox", { name: /app/ }));
    expect(region.textContent).toContain("One ticket, tagged for api.");
    await press("Save to Linear only");
    expect(sent("POST", "/api/tickets")).toMatchObject({
      start: false,
      draft: { repos: [{ repo: "backend", reason: "the order handler answers 500" }] },
    });
    const saved = within(draftRegion()).getByRole("status").textContent;
    expect(saved).toContain("Created 1 ticket in Linear.");
    expect(saved).toContain("It carries no autopilot label, so nothing runs. Start it from Home when you are ready.");
  });

  it("starts nothing while Autopilot is paused, or without enough free agent slots", async () => {
    const paused = await ready({ "GET /api/shell": { status: 200, body: shellData({ paused: true }) } });
    expect(within(paused).getByRole("button", { name: "Create and start" })).toHaveProperty("disabled", true);
    expect(within(paused).getByRole("status").textContent).toBe("Autopilot is paused. Resume it to start new work.");
    cleanup();

    const full = await ready({ "GET /api/shell": { status: 200, body: shellData({ slots: { used: 1, total: 2 } }) } });
    expect(within(full).getByRole("button", { name: "Create and start" })).toHaveProperty("disabled", true);
    expect(within(full).getByRole("status").textContent).toBe(
      "Starting needs 2 free agent slots, and 1 of 2 are in use.",
    );
    // One repository needs one slot.
    fireEvent.click(within(full).getByRole("checkbox", { name: /app/ }));
    expect(within(full).getByRole("button", { name: "Create and start" })).toHaveProperty("disabled", false);
  });

  it("starts every ticket however many run, when Settings sets no limit", async () => {
    const free = await ready({ "GET /api/shell": { status: 200, body: shellData({ slots: { used: 9, total: null } }) } });
    expect(within(free).getByRole("button", { name: "Create and start" })).toHaveProperty("disabled", false);
    expect(free.textContent).not.toContain("free agent slots");
  });

  it("says why Linear's tickets were not made", async () => {
    const region = await ready({ "POST /api/tickets": { status: 409, body: { error: "not enough agent slots" } } });
    await press("Create and start");
    expect(within(region).getByRole("alert").textContent).toBe(
      "Not enough agent slots are free to start every ticket. Save to Linear only, and send them later.",
    );
    const down = await (async () => {
      cleanup();
      return await ready({ "POST /api/tickets": { status: 502, body: { error: "upstream", connector: "Linear" } } });
    })();
    await press("Save to Linear only");
    expect(within(down).getByRole("alert").textContent).toBe("Linear could not be reached.");
    cleanup();
    const busy = await ready({ "POST /api/tickets": { status: 409, body: { error: "the draft is busy with another change" } } });
    await press("Save to Linear only");
    expect(within(busy).getByRole("alert").textContent).toBe("Another save of this draft was under way. Try again.");
    cleanup();
    // A ticket an earlier save made is judged as Linear has it now, and refused as Send refuses it.
    const changed = await ready({
      "POST /api/tickets": {
        status: 409,
        body: { error: "the ticket cannot start", reason: "In progress in Linear", ticket: "ENG-902" },
      },
    });
    await press("Create and start");
    expect(within(changed).getByRole("alert").textContent).toBe(
      "A ticket this draft saved cannot start as it stands in Linear: it is in progress, split into parts, or infrastructure.",
    );
  });

  it("shows Linear's count against the Free plan, and whose name the tickets carry", async () => {
    const region = await ready();
    expect(region.textContent).toContain("Linear: 173 of 250 tickets used on the Free plan.");
    expect(region.textContent).toContain(
      "Linear records Sample Owner, the API key's owner, as the creator of each ticket Autopilot makes.",
    );
    cleanup();
    const unknown = await ready({
      "GET /api/linear/usage": { status: 502, body: { error: "upstream", connector: "Linear" } },
    });
    expect(unknown.textContent).toContain("Linear's ticket count is not known: Linear could not be reached.");
    expect(unknown.textContent).toContain("Linear records the API key's owner as the creator of each ticket");
  });

  it("shows what a draft made, when the page is opened again", async () => {
    const region = await ready({}, draftState({ created: UNSENT }));
    expect(within(region).getByRole("status").textContent).toContain("Created 3 tickets in Linear.");
    await press("New task");
    expect(address()).toBe("/new");
    expect(screen.queryByRole("region", { name: "2 · Check the draft" })).toBeNull();
    expect(words()).toHaveProperty("value", "");
  });

  it("says when the draft is gone, and lets the person draft again", async () => {
    server({ [`GET /api/drafts/${ID}`]: { status: 404, body: { error: "no such draft" } } });
    await open(`/new?draft=${ID}`);
    expect(within(draftRegion()).getByRole("alert").textContent).toContain("The draft is gone. Draft the ticket again.");
    expect(draftButton()).toHaveProperty("disabled", false);
    await act(async () => vi.advanceTimersByTime(5 * DRAFT_POLL_MS));
    await settle();
    expect(made("GET", `/api/drafts/${ID}`)).toHaveLength(1);
  });
});

describe("fixing a ticket", () => {
  const FIXING = draftState({
    asked: { text: "", figmaUrl: null, repos: ["backend", "mobile", "web"], picked: false },
    ticket: { key: "ENG-931", title: "[FE-web] Show the empty state", url: `${LINEAR}/ENG-931`, stateType: "backlog", children: 0 },
    draft: ticketDraft({ repos: [{ repo: "web", reason: "the orders page lives there" }] }),
  });

  it("starts from the ticket the address names, and changes it in Linear", async () => {
    server({
      "GET /api/tickets/ENG-931": { status: 200, body: ticketView() },
      [`GET /api/drafts/${ID}`]: { status: 200, body: FIXING },
      "POST /api/tickets/ENG-931": {
        status: 200,
        body: { parent: null, tickets: [{ key: "ENG-931", url: `${LINEAR}/ENG-931`, repo: "web", sent: false }], notSent: null },
      },
    });
    await open("/new?fix=ENG-931");
    expect(screen.getByRole("link", { name: /Show the empty state on the orders page/ })).toBeTruthy();
    expect(screen.getByText("Needs input · Too short to act on")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Anything to add? (optional)" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Start from a Linear ticket" })).toBeNull();

    await press("Draft the ticket");
    expect(sent("POST", "/api/drafts")).toEqual({ draftId: ANY_ID, text: "", repos: [], ticketKey: "ENG-931" });
    const region = draftRegion();
    expect(region.textContent).toContain("The ticket's title gets the tag that pins it to site.");
    expect(region.textContent).not.toContain("Linear: 173 of 250");
    await press("Update in Linear only");
    expect(sent("POST", "/api/tickets/ENG-931")).toMatchObject({ draftId: ID, start: false });
    expect(made("POST", "/api/tickets")).toHaveLength(0);
    expect(within(draftRegion()).getByRole("status").textContent).toContain("Changed ENG-931 in Linear.");
  });

  it("starts from a ticket the person names", async () => {
    server({ "GET /api/tickets/ENG-310": { status: 200, body: ticketView({ key: "ENG-310", title: "Add a refund page" }) } });
    await open();
    await press("Start from a Linear ticket");
    const field = screen.getByRole("textbox", { name: "Linear ticket" });
    fireEvent.change(field, { target: { value: "refund" } });
    await press("Start from it");
    expect(screen.getByRole("alert").textContent).toBe("Type the ticket's key, such as ENG-123.");
    fireEvent.change(field, { target: { value: " eng-310 " } });
    await press("Start from it");
    expect(screen.getByRole("link", { name: /Add a refund page/ })).toBeTruthy();
    await press("Do not start from ENG-310");
    expect(screen.queryByRole("link", { name: /Add a refund page/ })).toBeNull();
    expect(screen.getByRole("textbox", { name: "Describe the task" })).toBeTruthy();
  });

  it("says when the ticket is not in Linear", async () => {
    server({ "GET /api/tickets/ENG-999": { status: 404, body: { error: "no such ticket" } } });
    await open("/new?fix=ENG-999");
    expect(screen.getByText("Linear has no such ticket in the team.")).toBeTruthy();
  });
});

describe("another person's draft", () => {
  const REFUSED = { status: 403, body: { error: NOT_YOUR_RUN } };

  it("is a refusal of that page that names nobody: the person stays signed in", async () => {
    server({ [`GET /api/drafts/${ID}`]: REFUSED, "POST /api/tickets": REFUSED });
    await expect(getDraft(ID)).rejects.toThrow("This draft is someone else's.");
    await expect(getDraft(ID)).rejects.not.toBeInstanceOf(SignedOutError);
    await expect(saveDraft({ draftId: ID, start: false }, null)).rejects.toThrow("This draft is someone else's.");
    expect(localStorage.getItem(TOKEN_KEY) ?? sessionStorage.getItem(TOKEN_KEY)).toBe(TOKEN);
  });

  it("opens New task as the same plain page, and nothing of the draft", async () => {
    server({ [`GET /api/drafts/${ID}`]: REFUSED });
    await open(`/new?draft=${ID}`);
    expect(screen.getByText("This draft is someone else's.")).toBeTruthy();
    expect(screen.getByText(/^Only they and an admin can open it\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to Home" }).getAttribute("href")).toBe("/");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // Not asked again on its own, and its run's steps are not asked for.
    await act(async () => {
      vi.advanceTimersByTime(3 * DRAFT_POLL_MS);
    });
    await settle();
    expect(made("GET", `/api/drafts/${ID}`)).toHaveLength(1);
    expect(made("GET", `/api/runs/${ID}/events`)).toEqual([]);
  });
});
