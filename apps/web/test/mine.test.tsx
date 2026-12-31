// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NOT_YOURS, NOT_YOUR_RUN } from "@autopilot/core/screens";
import { ApiError, SignedOutError } from "../src/api/client";
import { ResourceProvider } from "../src/api/resource";
import type { FeaturesPage, HomeScreen, TicketView, ViewWord } from "../src/api/types";
import { DevelopmentPage } from "../src/screens/development/DevelopmentPage";
import { getFeature } from "../src/screens/development/api";
import { FeaturePage } from "../src/screens/feature/FeaturePage";
import { getRunLog } from "../src/screens/run-log/api";
import { RunLogPage } from "../src/screens/run-log/RunLogPage";
import { Home } from "../src/screens/home/Home";
import { SendSheet } from "../src/screens/send/SendSheet";
import { SignedInProvider } from "../src/api/signed-in";
import { forgetTeam, shownInAddress, withView } from "../src/screens/mine";
import { NOW, SESSION, TOKEN, TOKEN_KEY, homeData, resetBrowser, serve, shellData, signedIn } from "./support";

/**
 * Teams, steps 2 and 4, in the browser: whose tickets a page shows is the server's to cut; the page
 * asks for an admin's Everyone or one person's, says why a person with no Linear account sees so little, and says
 * whose another person's ticket is in its place.
 */

const MINE: ViewWord = { view: "mine", canSwitch: false, linked: true };
const ADMIN_MINE: ViewWord = { ...MINE, canSwitch: true };
const NOT_YOURS_ANSWER = { status: 403, body: { error: NOT_YOURS, ticket: "ENG-2", assignee: "Sam Lee" } };

const features = (view: ViewWord, keys: string[] = ["ENG-1"]): FeaturesPage => ({
  features: keys.map((key) => ({
    key,
    title: `Ticket ${key}`,
    url: `https://example.com/linear/${key}`,
    status: "agent_working",
    parts: [{ repo: "backend", stage: "implementing", pull: null }],
    next: { kind: "watch", label: "Watch live" },
    updatedAt: new Date(NOW).toISOString(),
  })),
  generatedAt: new Date(NOW).toISOString(),
  view,
});

const EMPTY_PULLS = { pulls: [], unread: [], stale: [], more: false, canReview: false, generatedAt: new Date(NOW).toISOString() };

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => {});
}

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
  signedIn();
});

afterEach(() => {
  cleanup();
  resetBrowser();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("another person's ticket", () => {
  it("is a refusal of that page, with whose it is: the person stays signed in", async () => {
    serve({ "GET /api/features/ENG-2": NOT_YOURS_ANSWER });
    const refused = getFeature("ENG-2");
    await expect(refused).rejects.toBeInstanceOf(ApiError);
    await expect(getFeature("ENG-2")).rejects.toThrow("This ticket is assigned to Sam Lee.");
    await expect(getFeature("ENG-2")).rejects.not.toBeInstanceOf(SignedOutError);
    expect(localStorage.getItem(TOKEN_KEY) ?? sessionStorage.getItem(TOKEN_KEY)).toBe(TOKEN);
  });

  it("says who sent, or created, an unassigned one that is theirs; an older server's answer reads as before", async () => {
    const answer = (by?: string) => ({ status: 403, body: { error: NOT_YOURS, ticket: "ENG-3", assignee: "qa-tester", ...(by ? { by } : {}) } });
    serve({ "GET /api/features/ENG-3": answer("sent") });
    await expect(getFeature("ENG-3")).rejects.toThrow("This ticket is qa-tester's: they sent it to Autopilot.");
    serve({ "GET /api/features/ENG-3": answer("created") });
    await expect(getFeature("ENG-3")).rejects.toThrow("This ticket is qa-tester's: they created it in Linear.");
    // A word this page does not know: as assigned, still a refusal and never a sign-out.
    serve({ "GET /api/features/ENG-3": answer("later") });
    await expect(getFeature("ENG-3")).rejects.toThrow("This ticket is assigned to qa-tester.");
    await expect(getFeature("ENG-3")).rejects.not.toBeInstanceOf(SignedOutError);
  });

  it("opens an unassigned one another person sent as the same plain page", async () => {
    serve({ "GET /api/features/ENG-3": { status: 403, body: { error: NOT_YOURS, ticket: "ENG-3", assignee: "qa-tester", by: "sent" } } });
    render(
      <ResourceProvider>
        <FeaturePage params={{ key: "ENG-3" }} />
      </ResourceProvider>,
    );
    expect(await screen.findByText("This ticket is qa-tester's: they sent it to Autopilot.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to Home" }).getAttribute("href")).toBe("/");
    expect(screen.queryByText("The request failed")).toBeNull();
  });

  it("opens as a plain page that says whose it is, and nothing of it", async () => {
    serve({ "GET /api/features/ENG-2": NOT_YOURS_ANSWER });
    render(
      <ResourceProvider>
        <FeaturePage params={{ key: "ENG-2" }} />
      </ResourceProvider>,
    );
    expect(await screen.findByText("This ticket is assigned to Sam Lee.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to Home" }).getAttribute("href")).toBe("/");
    expect(screen.queryByText("The request failed")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });
});

describe("another person's run of no ticket", () => {
  const ID = "agent-5e6f7a8b";
  const REFUSED = { status: 403, body: { error: NOT_YOUR_RUN } };

  it("is a refusal of that page that names nobody: the person stays signed in", async () => {
    serve({ [`GET /api/runners/runs/${ID}/log`]: REFUSED });
    const refused = getRunLog(ID, null);
    await expect(refused).rejects.toBeInstanceOf(ApiError);
    await expect(getRunLog(ID, null)).rejects.toThrow("This run is someone else's.");
    await expect(getRunLog(ID, null)).rejects.not.toBeInstanceOf(SignedOutError);
    expect(localStorage.getItem(TOKEN_KEY) ?? sessionStorage.getItem(TOKEN_KEY)).toBe(TOKEN);
  });

  it("opens Run log as the same plain page, and nothing of the run", async () => {
    serve({ [`GET /api/runners/runs/${ID}/log`]: REFUSED });
    window.history.replaceState(null, "", `/runners/${ID}`);
    render(
      <ResourceProvider>
        <RunLogPage params={{ id: ID }} />
      </ResourceProvider>,
    );
    expect(await screen.findByText("This run is someone else's.")).toBeTruthy();
    expect(screen.getByText(/^Only they and an admin can open it\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Go to Home" }).getAttribute("href")).toBe("/");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
  });
});

describe("an admin's person dropdown", () => {
  const PEOPLE = {
    people: [
      { id: 1, login: "admin-one", name: "Admin One", role: "admin" },
      { id: 2, login: "dev-two", name: "Dev Two", role: "member" },
      { id: 3, login: "dev-three", name: null, role: "member" },
    ],
  };

  beforeEach(() => forgetTeam());

  const page = () =>
    render(
      <ResourceProvider>
        <DevelopmentPage params={{}} />
      </ResourceProvider>,
    );

  it("opens on Me, offers Me, Everyone and each person by name, and asks for whoever is picked, keeping it in the address", async () => {
    const calls = serve({
      "GET /api/people": { status: 200, body: PEOPLE },
      "GET /api/development/features": { status: 200, body: features(ADMIN_MINE) },
      "GET /api/development/features?view=everyone": { status: 200, body: features({ ...ADMIN_MINE, view: "everyone" }, ["ENG-1", "ENG-2"]) },
      "GET /api/development/features?view=2": { status: 200, body: features({ ...ADMIN_MINE, view: "person", person: 2 }, ["ENG-3"]) },
      "GET /api/development/pulls": { status: 200, body: EMPTY_PULLS },
      "GET /api/development/pulls?view=everyone": { status: 200, body: EMPTY_PULLS },
      "GET /api/development/pulls?view=2": { status: 200, body: EMPTY_PULLS },
    });
    page();
    const trigger = await screen.findByRole("button", { name: "Whose tickets: Me" });
    fireEvent.click(trigger);
    const list = screen.getByRole("listbox", { name: "Whose tickets" });
    await waitFor(() => expect(within(list).getAllByRole("option")).toHaveLength(5));
    expect(within(list).getAllByRole("option").map((one) => one.textContent)).toEqual(["Me", "Everyone", "Admin Oneadmin-one", "Dev Twodev-two", "dev-three"]);
    expect(within(list).getByRole("option", { name: "Me" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(within(list).getByRole("option", { name: "Everyone" }));
    expect(window.location.search).toBe("?view=everyone");
    await waitFor(() => expect(calls.some((call) => call.url === "/api/development/features?view=everyone")).toBe(true));
    expect(await screen.findByText("Ticket ENG-2")).toBeTruthy();
    // One person: the page asks for exactly what they see.
    fireEvent.click(screen.getByRole("button", { name: "Whose tickets: Everyone" }));
    fireEvent.click(screen.getByRole("option", { name: /Dev Two/ }));
    expect(window.location.search).toBe("?view=2");
    expect(await screen.findByText("Ticket ENG-3")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Whose tickets: Dev Two" })).toBeTruthy();
    // Back to Me: the address is as it was, and the list asked for once.
    fireEvent.click(screen.getByRole("button", { name: "Whose tickets: Dev Two" }));
    fireEvent.click(screen.getByRole("option", { name: "Me" }));
    expect(window.location.search).toBe("");
    expect(calls.filter((call) => call.url === "/api/people")).toHaveLength(1);
  });

  it("opens on whoever the address names", async () => {
    window.history.replaceState(null, "", "/development?view=everyone");
    const calls = serve({
      "GET /api/people": { status: 200, body: PEOPLE },
      "GET /api/development/features?view=everyone": { status: 200, body: features({ ...ADMIN_MINE, view: "everyone" }) },
      "GET /api/development/pulls?view=everyone": { status: 200, body: EMPTY_PULLS },
    });
    page();
    expect(await screen.findByRole("button", { name: "Whose tickets: Everyone" })).toBeTruthy();
    expect(calls.some((call) => call.url === "/api/development/features")).toBe(false);
  });

  it("keeps the pick while the admin moves to another screen", async () => {
    window.history.replaceState(null, "", "/development?view=2");
    serve({
      "GET /api/people": { status: 200, body: PEOPLE },
      "GET /api/development/features?view=2": { status: 200, body: features({ ...ADMIN_MINE, view: "person", person: 2 }) },
      "GET /api/development/pulls?view=2": { status: 200, body: EMPTY_PULLS },
    });
    const first = page();
    expect(await screen.findByRole("button", { name: "Whose tickets: Dev Two" })).toBeTruthy();
    first.unmount();
    // Another screen, its address without the view: it asks for the same person, and says so in its address.
    window.history.replaceState(null, "", "/runners");
    expect(shownInAddress()).toBe("2");
    expect(withView("/api/runners", shownInAddress())).toBe("/api/runners?view=2");
  });

  it("is not there for a member", async () => {
    const calls = serve({
      "GET /api/development/features": { status: 200, body: features(MINE) },
      "GET /api/development/pulls": { status: 200, body: EMPTY_PULLS },
    });
    page();
    expect(await screen.findByText("Ticket ENG-1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Whose tickets/ })).toBeNull();
    expect(calls.some((call) => call.url === "/api/people")).toBe(false);
  });
});

describe("a person with no Linear account linked", () => {
  const home = (view: ViewWord): HomeScreen => ({ ...homeData(), view }) as HomeScreen;
  const show = (data: HomeScreen) =>
    render(<Home home={{ data, loading: false, error: null, at: NOW, reload: () => {} } as never} now={NOW} />);

  it("is told in one line why only the unassigned tickets show, and that an admin links it", () => {
    show(home({ view: "mine", canSwitch: false, linked: false }));
    const line = screen.getByRole("note");
    expect(line.textContent).toBe("Your Linear account is not linked yet, so only unassigned tickets show. An admin can link it in Settings, Team.");
    // A member has nothing to press: nobody links themselves.
    expect(screen.queryByRole("link", { name: /Link/ })).toBeNull();
  });

  it("leads an admin to Settings, Team, for their own link and for anyone else's", () => {
    render(
      <SignedInProvider value={SESSION}>
        <Home home={{ data: { ...home({ view: "mine", canSwitch: true, linked: false }), unlinked: 2 }, loading: false, error: null, at: NOW, reload: () => {} } as never} now={NOW} />
      </SignedInProvider>,
    );
    const [own, others] = screen.getAllByRole("note");
    expect(own?.textContent).toBe("Your Linear account is not linked yet, so only unassigned tickets show. Link it in Settings, Team");
    expect(others?.textContent).toBe("2 people have no Linear account linked yet, so they see only unassigned tickets. Link them in Settings, Team");
    expect(screen.getByRole("link", { name: "Link them in Settings, Team" }).getAttribute("href")).toBe("/settings?tab=team");
    expect(screen.getByRole("link", { name: "Link it in Settings, Team" }).getAttribute("href")).toBe("/settings?tab=team");
  });

  it("is not told so once it is linked, nor on an admin's Everyone", () => {
    show(home(MINE));
    expect(screen.queryByRole("note")).toBeNull();
    cleanup();
    show(home({ view: "everyone", canSwitch: true, linked: false }));
    expect(screen.queryByRole("note")).toBeNull();
    // Nobody else unlinked: no line for an admin either.
    cleanup();
    show({ ...home(MINE), unlinked: 0 });
    expect(screen.queryByRole("note")).toBeNull();
  });
});

describe("the Send sheet", () => {
  const ticket = (over: Partial<TicketView>): TicketView => ({
    key: "ENG-3",
    title: "[BE] Add the endpoint",
    description: "Add it.",
    url: "https://example.com/linear/ENG-3",
    repo: "backend",
    readiness: "ready",
    reason: "Has acceptance criteria",
    closed: false,
    labelled: false,
    generatedAt: new Date(NOW).toISOString(),
    ...over,
  });
  const open = async (view: TicketView) => {
    serve({
      "GET /api/shell": { status: 200, body: shellData() },
      "GET /api/tickets/ENG-3": { status: 200, body: view },
      "GET /api/repos/backend/skills": { status: 200, body: { repo: "backend", skills: [], generatedAt: new Date(NOW).toISOString() } },
    });
    render(<SendSheet ticketKey="ENG-3" onStarted={vi.fn()} />);
    await settle();
  };
  const LINE = "Nobody has this ticket yet: it will be assigned to you in Linear.";

  it("says plainly that sending an unassigned ticket assigns it to the person", async () => {
    await open(ticket({ assignee: null, assignsYou: true }));
    expect(screen.getByText(LINE)).toBeTruthy();
  });

  it("says nothing of it for a ticket someone has, or one with Autopilot already", async () => {
    await open(ticket({ assignee: "Sam Lee", assignsYou: false }));
    expect(screen.queryByText(LINE)).toBeNull();
    cleanup();
    await open(ticket({ assignee: null, assignsYou: true, labelled: true }));
    expect(screen.queryByText(LINE)).toBeNull();
  });
});

describe("the sample's team", () => {
  const sample = async (scenario: string | null) => {
    vi.stubEnv("VITE_SAMPLE_DATA", "1");
    vi.resetModules();
    window.history.replaceState(null, "", scenario === null ? "/" : `/?sample=${scenario}`);
    const { answer } = await import("../src/sample/server");
    return async <T,>(method: string, address: string, body?: unknown) => (await answer(method, address, body)) as { status: number; body: T };
  };
  const keys = (home: HomeScreen) => [...home.tickets.map((row) => row.key), ...(home.backlog ?? []).map((row) => row.key)];

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("shows a member their own tickets and the unassigned ones, and refuses another person's", async () => {
    const ask = await sample("member");
    const home = (await ask<HomeScreen>("GET", "/api/home")).body;
    expect(home.view).toEqual(MINE);
    expect(keys(home)).toContain("ENG-899");
    expect(keys(home)).toContain("ENG-911");
    expect(keys(home)).not.toContain("ENG-901");
    // Everyone, or another person, is an admin's to pick: a member's list stays theirs. (Rows a few ms apart in age may swap places between two reads.)
    expect(keys((await ask<HomeScreen>("GET", "/api/home?view=everyone")).body).sort()).toEqual(keys(home).sort());
    expect(keys((await ask<HomeScreen>("GET", "/api/home?view=9100001")).body).sort()).toEqual(keys(home).sort());
    const refused = await ask("GET", "/api/features/ENG-904");
    expect(refused).toEqual({ status: 403, body: { error: NOT_YOURS, ticket: "ENG-904", assignee: "Sample Approver" } });
    // One they are asked to review opens, with nothing to steer (sample/reviewing.ts).
    const reviewed = await ask<{ viewer?: string; can: { merge: unknown[] } }>("GET", "/api/features/ENG-901");
    expect([reviewed.status, reviewed.body.viewer, reviewed.body.can.merge]).toEqual([200, "reviewer", []]);
    expect((await ask("POST", "/api/features/ENG-901/retry", { text: "", key: "post-0001" })).status).toBe(403);
    expect((await ask("POST", "/api/send", { ticket: "ENG-933" })).status).toBe(403);
    // Unassigned, and another person's: who sent it, or who created it.
    expect(await ask("GET", "/api/features/ENG-930")).toEqual({ status: 403, body: { error: NOT_YOURS, ticket: "ENG-930", assignee: "web-dev", by: "sent" } });
    expect(await ask("GET", "/api/features/ENG-908")).toEqual({ status: 403, body: { error: NOT_YOURS, ticket: "ENG-908", assignee: "Lead Sample", by: "created" } });
  });

  it("gives an admin everyone's tickets when asked", async () => {
    const ask = await sample(null);
    const mine = (await ask<HomeScreen>("GET", "/api/home")).body;
    const everyone = (await ask<HomeScreen>("GET", "/api/home?view=everyone")).body;
    expect(mine.view).toEqual(ADMIN_MINE);
    expect(keys(mine)).not.toContain("ENG-899");
    expect(keys(everyone)).toContain("ENG-899");
    expect(keys(everyone).length).toBeGreaterThan(keys(mine).length);
  });

  it("shows a person with no Linear account linked only the unassigned tickets", async () => {
    const ask = await sample("unlinked");
    const home = (await ask<HomeScreen>("GET", "/api/home")).body;
    expect(home.view).toEqual({ view: "mine", canSwitch: false, linked: false });
    const { sampleOwner } = await import("../src/sample/mine");
    expect(keys(home).length).toBeGreaterThan(0);
    expect(keys(home).filter((key) => sampleOwner(key) !== null)).toEqual([]);
  });

  it("tells the admin's Home how many have no Linear account linked, and lets no member link one", async () => {
    const admin = await sample(null);
    // web-dev, whose own pick did not match; qa-tester has never signed in.
    expect((await admin<HomeScreen>("GET", "/api/home")).body.unlinked).toBe(1);
    const member = await sample("member");
    expect((await member<HomeScreen>("GET", "/api/home")).body.unlinked).toBeUndefined();
    expect(await member("POST", "/api/people/9100006/linear", { linear: "lin-dev" })).toEqual({ status: 403, body: { error: "admins only" } });
  });

  it("makes an unassigned ticket the sender's", async () => {
    const ask = await sample("member");
    expect((await ask<TicketView>("GET", "/api/tickets/ENG-935")).body).toMatchObject({ assignee: null, assignsYou: true });
    expect((await ask("POST", "/api/send", { ticket: "ENG-935" })).status).toBe(200);
    expect((await ask<TicketView>("GET", "/api/tickets/ENG-935")).body).toMatchObject({ assignee: "Sample Dev", assignsYou: false });
  });
});
