// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { arrive, browser } from "../src/api/client";
import { ROUTES } from "../src/routes";
import {
  HANDOFF,
  SECRET,
  SECRET_KEY,
  SESSION,
  TOKEN,
  TOKEN_KEY,
  awaySigningIn,
  challengeFor,
  homeData,
  resetBrowser,
  shellData,
  elsewhere,
  held,
  serve,
  shownAgainAsLeft,
  signedIn,
} from "./support";
import type { Reply } from "./support";

/** The server giving a session for a hand-off. */
const OPENED: Reply = { status: 200, body: { token: TOKEN, session: SESSION } };

beforeEach(() => {
  // jsdom has no scrolling. The router scrolls to the top when the page changes.
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

/** Loads the app at an address, the way main.tsx does: the fragment is taken first. */
function open(address = "/") {
  window.history.replaceState(null, "", address);
  return render(<App arrival={arrive()} />);
}

/** Loads the app in a tab that signed in earlier. */
function openSignedIn(address = "/") {
  signedIn();
  return open(address);
}

function server(routes: Record<string, Reply | Reply[]> = {}) {
  return serve({
    "GET /api/session": { status: 200, body: SESSION },
    "GET /api/home": { status: 200, body: homeData() },
    "GET /api/shell": { status: 200, body: shellData() },
    "POST /auth/sign-out": { status: 204 },
    ...routes,
  });
}

function stored(): string | null {
  return window.localStorage.getItem(TOKEN_KEY);
}

function address(): string {
  return window.location.href.slice(window.location.origin.length);
}

/** The credit to SkillHub, found by what a screen reader says of it. */
function creditLink(): HTMLElement {
  return screen.getByRole("link", { name: /^Developed by SkillHub\s*\(opens in a new tab\)$/ });
}

/** The credit: SkillHub's small mark, its words, and SkillHub's homepage with the app's tags. */
function expectCredit(credit: HTMLElement): void {
  expect(credit.textContent).toBe("Developed by SkillHub (opens in a new tab)");
  expect(credit.querySelector(".skillhub-mark")).not.toBeNull();
  const href = new URL(credit.getAttribute("href") ?? "");
  expect(href.origin).toBe("https://skill-hub.xyz");
  expect(href.pathname).toBe("/");
  expect([...href.searchParams]).toEqual([
    ["utm_source", "autopilot"],
    ["utm_medium", "app"],
  ]);
  expect(credit.getAttribute("target")).toBe("_blank");
  expect(credit.getAttribute("rel")).toBe("noopener noreferrer");
}

function signInHeading() {
  return screen.findByRole("heading", { name: "Sign in to Autopilot" });
}

function pageHeading(name: string) {
  return screen.findByRole("heading", { level: 1, name });
}

/**
 * Waits for Home to have its data. The Refresh button is there only then: the grey rows
 * that stand in while it loads have the same title and the same table.
 */
function homeLoaded() {
  return screen.findByRole("button", { name: "Refresh" });
}

/** The bar across the top. The page's own header is a `header` element too. */
function topBar(): HTMLElement {
  const bar = document.querySelector<HTMLElement>("header.topbar");
  if (bar === null) throw new Error("no top bar");
  return bar;
}

describe("signing in", () => {
  it("shows the sign-in screen without calling the server when no token is stored", async () => {
    const calls = server();
    open("/");
    const heading = await signInHeading();
    // SkillHub's mark over Autopilot's name, and no pictures from anywhere else.
    expect(heading.textContent).toBe("Sign in to Autopilot");
    expect(document.querySelector(".sign-in__mark .skillhub-mark")).not.toBeNull();
    expect(document.querySelectorAll("main img")).toHaveLength(0);
    const button = screen.getByRole("button", { name: "Sign in with GitHub" });
    // The sign-in button: white with a border, at its largest size.
    expect(button.getAttribute("data-variant")).toBe("tertiary");
    expect(button.getAttribute("data-size")).toBe("large");
    expect(screen.getAllByRole("button")).toHaveLength(1);
    // The one link is the credit at the foot of the screen.
    expect(screen.getAllByRole("link")).toEqual([creditLink()]);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("ends with the credit to SkillHub: its mark, and a link to its homepage in a new tab", async () => {
    server();
    open("/");
    await signInHeading();
    const credit = creditLink();
    expect(credit.closest("footer")?.parentElement).toBe(screen.getByRole("main"));
    expectCredit(credit);
  });

  it("begins a sign-in from the button: a secret stays behind, its hash goes with the browser", async () => {
    const posted = vi.spyOn(browser, "post").mockImplementation(() => {});
    const calls = server();
    open("/");
    fireEvent.click(await screen.findByRole("button", { name: "Sign in with GitHub" }));
    await waitFor(() => expect(posted).toHaveBeenCalledTimes(1));

    const secret = window.localStorage.getItem(SECRET_KEY) ?? "";
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(posted.mock.calls[0]).toEqual(["/auth/start", { challenge: await challengeFor(secret) }]);
    expect(document.documentElement.outerHTML).not.toContain(secret);
    expect(calls).toHaveLength(0);
  });

  it("takes one press: after it the button waits, and more presses send nothing", async () => {
    const posted = vi.spyOn(browser, "post").mockImplementation(() => {});
    server();
    open("/");
    const button = await screen.findByRole<HTMLButtonElement>("button", { name: "Sign in with GitHub" });
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(posted).toHaveBeenCalledTimes(1));
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(posted).toHaveBeenCalledTimes(1);
    // Back on the page as it was left, it can be pressed again.
    act(() => shownAgainAsLeft());
    const again = screen.getByRole<HTMLButtonElement>("button", { name: "Sign in with GitHub" });
    expect(again.disabled).toBe(false);
    fireEvent.click(again);
    await waitFor(() => expect(posted).toHaveBeenCalledTimes(2));
  });

  it("says why when a sign-in cannot begin", async () => {
    const left = vi.spyOn(browser, "post").mockImplementation(() => {});
    server();
    open("/");
    const button = await screen.findByRole("button", { name: "Sign in with GitHub" });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    });
    fireEvent.click(button);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("This browser keeps nothing for this page");
    expect(left).not.toHaveBeenCalled();
    // Nothing left the page, so the button can be pressed again.
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });

  it("trades the hand-off for a session, clears the address bar, and sends the token as bearer", async () => {
    awaySigningIn();
    const calls = server({ "POST /auth/session": OPENED });
    const { container } = open(`/#handoff=${HANDOFF}`);

    // Out of the address before anything is drawn.
    expect(address()).toBe("/");

    expect(await pageHeading("Home")).toBeTruthy();
    await homeLoaded();
    // The session came with its owner's name, so nobody is asked a second time who it is. The
    // frame asks for the change stamp, to learn of what changes elsewhere (api/stamp.ts).
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST /auth/session",
      "GET /api/home",
      "GET /api/shell",
      "GET /api/stamp",
    ]);
    expect(calls[0]).toMatchObject({
      authorization: null,
      credentials: "omit",
      body: JSON.stringify({ handoff: HANDOFF, secret: SECRET }),
    });
    expect(calls[1]).toMatchObject({ authorization: `Bearer ${TOKEN}`, credentials: "omit" });
    expect(stored()).toBe(TOKEN);
    expect(window.localStorage.getItem(SECRET_KEY)).toBeNull();

    // None of the three is in the page, its title or its address.
    const html = container.ownerDocument.documentElement.outerHTML;
    for (const secret of [TOKEN, HANDOFF, SECRET]) {
      expect(html).not.toContain(secret);
      expect(window.location.href).not.toContain(secret);
    }
  });

  it("uses a stored token on a later load, with nothing in the address", async () => {
    const calls = server();
    openSignedIn();
    expect(await pageHeading("Home")).toBeTruthy();
    expect(calls[0]?.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("takes a hand-off that arrives without a page load the same way", async () => {
    const calls = server({ "POST /auth/session": OPENED });
    open("/");
    expect(await signInHeading()).toBeTruthy();
    awaySigningIn();
    window.location.hash = `#handoff=${HANDOFF}`;
    expect(await pageHeading("Home")).toBeTruthy();
    expect(address()).toBe("/");
    expect(stored()).toBe(TOKEN);
    expect(calls[0]).toMatchObject({ method: "POST", url: "/auth/session" });
  });

  it("opens nothing for a hand-off this browser did not begin", async () => {
    // A link somebody made. No secret waits for it here, so nothing is even sent.
    const calls = server({ "POST /auth/session": OPENED });
    const first = open(`/#handoff=${HANDOFF}`);
    expect(await signInHeading()).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(address()).toBe("/");
    expect(stored()).toBeNull();
    expect(calls).toHaveLength(0);
    first.unmount();

    // Where somebody is signed in, they stay who they are.
    signedIn();
    open(`/#handoff=${HANDOFF}`);
    expect(await pageHeading("Home")).toBeTruthy();
    expect(address()).toBe("/");
    expect(stored()).toBe(TOKEN);
    expect(calls.map((call) => call.url)).not.toContain("/auth/session");
  });

  it("shows the No access screen when the server refuses the account, with the login", async () => {
    awaySigningIn();
    const calls = server({
      "POST /auth/session": { status: 403, body: { error: "no access", login: "sample-person" } },
    });
    open(`/#handoff=${HANDOFF}`);
    expect(await pageHeading("No access")).toBeTruthy();
    expect(screen.getByText(/You are signed in as sample-person, but/)).toBeTruthy();
    expect(address()).toBe("/");
    expect(stored()).toBeNull();
    expect(calls.map((call) => call.url)).toEqual(["/auth/session"]);

    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await signInHeading()).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says that sign-in did not complete when the server does not take the hand-off", async () => {
    awaySigningIn();
    const left = vi.spyOn(browser, "post").mockImplementation(() => {});
    server({ "POST /auth/session": { status: 401, body: { error: "sign in" } } });
    open(`/#handoff=${HANDOFF}`);
    expect(await signInHeading()).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Sign-in did not complete. Please try again.");
    expect(stored()).toBeNull();

    // Trying again takes the line away.
    fireEvent.click(screen.getByRole("button", { name: "Sign in with GitHub" }));
    await waitFor(() => expect(left).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says the request failed when the session cannot be fetched, and offers sign-in again", async () => {
    awaySigningIn();
    server({ "POST /auth/session": "unreachable" });
    open(`/#handoff=${HANDOFF}`);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The request failed");
    expect(alert.textContent).toContain("The server could not be reached.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await signInHeading()).toBeTruthy();
  });

  it.each([
    "/#handoff=too-short",
    `/#handoff=${"a".repeat(2001)}`,
    `/#handoff=${HANDOFF}&next=/settings`,
    `/#session=${TOKEN}`,
    "/#denied=sample-person",
    `/#token=${TOKEN}`,
    "/#main",
  ])("ignores the fragment of %s", async (other) => {
    awaySigningIn();
    const calls = server({ "POST /auth/session": OPENED });
    open(other);
    expect(await signInHeading()).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "No access" })).toBeNull();
    expect(stored()).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe("coming back with Back or Forward", () => {
  const restored = () =>
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));

  it("shows the app, not the sign-in screen the page was left on, once the tab is signed in", async () => {
    const calls = server();
    open("/");
    expect(await signInHeading()).toBeTruthy();
    // The browser went away to sign in, and the person then pressed Back to this very page.
    signedIn();
    restored();
    expect(await pageHeading("Home")).toBeTruthy();
    expect(calls[0]).toMatchObject({ url: "/api/session", authorization: `Bearer ${TOKEN}` });
  });

  it("shows nothing of a session that was signed out since, on a later page or in another tab", async () => {
    const calls = server();
    openSignedIn();
    await homeLoaded();
    const before = calls.length;
    // Put away by the browser meanwhile, so told nothing. Then back as it was left.
    elsewhere(null, { tell: false });
    restored();
    expect(await signInHeading()).toBeTruthy();
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(calls).toHaveLength(before);
  });

  it("leaves an ordinary first showing of the page alone", async () => {
    const calls = server();
    openSignedIn();
    await homeLoaded();
    // Everything the event sets going has happened by the time `act` is over.
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }));
    });
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(calls.map((call) => call.url)).toEqual(["/api/session", "/api/home", "/api/shell", "/api/stamp"]);
  });
});

describe("another tab of the same browser", () => {
  const OTHER_TOKEN = "another-token_9876543210.zyxwvutsrq";

  it("signs this tab out at once when it signs out", async () => {
    server();
    openSignedIn();
    await homeLoaded();
    elsewhere(null);
    expect(await signInHeading()).toBeTruthy();
    expect(screen.queryByRole("navigation")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("signs this tab in when it signs in, after asking the server who that is", async () => {
    const calls = server();
    open("/");
    expect(await signInHeading()).toBeTruthy();
    elsewhere(TOKEN);
    expect(await pageHeading("Home")).toBeTruthy();
    expect(calls[0]).toMatchObject({ url: "/api/session", authorization: `Bearer ${TOKEN}` });
  });

  it("asks again who is signed in when it signs in anew", async () => {
    const calls = server();
    openSignedIn();
    await homeLoaded();
    elsewhere(OTHER_TOKEN);
    await waitFor(() =>
      expect(calls.filter((call) => call.url === "/api/session").map((call) => call.authorization)).toEqual([
        `Bearer ${TOKEN}`,
        `Bearer ${OTHER_TOKEN}`,
      ]),
    );
    await homeLoaded();
  });

  it("lets a sign-in that this tab is finishing finish", async () => {
    awaySigningIn();
    const answer = held();
    const calls = server({ "POST /auth/session": answer.reply });
    open(`/#handoff=${HANDOFF}`);
    await waitFor(() => expect(calls).toHaveLength(1));
    act(() => elsewhere(null));
    // Still waiting for its own answer: no sign-in screen, and no second question.
    expect(screen.queryByRole("heading", { name: "Sign in to Autopilot" })).toBeNull();
    expect(calls).toHaveLength(1);
    // And when its answer comes, it counts.
    answer.give({ status: 200, body: { token: TOKEN, session: SESSION } });
    expect(await pageHeading("Home")).toBeTruthy();
    expect(stored()).toBe(TOKEN);
  });

  it("opens the app for an account that was refused here, once another one signs in", async () => {
    awaySigningIn();
    server({ "POST /auth/session": { status: 403, body: { error: "no access", login: "sample-person" } } });
    open(`/#handoff=${HANDOFF}`);
    expect(await pageHeading("No access")).toBeTruthy();
    elsewhere(TOKEN);
    expect(await pageHeading("Home")).toBeTruthy();
  });
});

describe("sample data", () => {
  it("signs in from the button and shows Home, without a server", async () => {
    vi.stubEnv("VITE_SAMPLE_DATA", "1");
    vi.resetModules();
    const sample = await import("../src/App");
    const client = await import("../src/api/client");
    const calls = serve({});
    window.history.replaceState(null, "", "/nowhere");
    render(<sample.App arrival={client.arrive()} />);

    expect(await signInHeading()).toBeTruthy();
    expect(screen.getByText(/Sample data\. The button signs you in as a made-up person\./)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sign in with GitHub" }));

    // The way back from sign-in is taken as it is with a server: out of the address, and
    // traded for a session.
    expect(await pageHeading("Not found")).toBeTruthy();
    expect(address()).toBe("/nowhere");
    expect(stored()).toMatch(/^sample-/);
    expect(window.localStorage.getItem(SECRET_KEY)).toBeNull();
    expect(calls).toHaveLength(0);
  });
});

describe("what the server says about the session", () => {
  it("shows sign-in and drops the token when the session check answers 401", async () => {
    const calls = server({ "GET /api/session": { status: 401 } });
    openSignedIn();
    expect(await signInHeading()).toBeTruthy();
    expect(stored()).toBeNull();
    expect(calls.map((call) => call.url)).toEqual(["/api/session"]);
  });

  it("shows sign-in and drops the token when a later call answers 401", async () => {
    const calls = server({ "GET /api/home": { status: 401 } });
    openSignedIn();
    expect(await signInHeading()).toBeTruthy();
    expect(stored()).toBeNull();
    expect(calls.map((call) => call.url)).toEqual(["/api/session", "/api/home", "/api/shell", "/api/stamp"]);
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("shows the No access screen when the session check answers 403", async () => {
    const calls = server({ "GET /api/session": { status: 403, body: { login: "sample-person" } } });
    openSignedIn();
    expect(await pageHeading("No access")).toBeTruthy();
    expect(screen.getByText(/You are signed in as sample-person, but/)).toBeTruthy();
    expect(calls.map((call) => call.url)).toEqual(["/api/session"]);

    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await signInHeading()).toBeTruthy();
    expect(stored()).toBeNull();
    expect(calls[1]).toMatchObject({ method: "POST", url: "/auth/sign-out", storedToken: null });
  });

  it("shows the No access screen when a later call answers 403: the account left the list", async () => {
    server({
      "GET /api/home": [
        { status: 200, body: homeData() },
        { status: 403, body: { error: "no access", login: "sample-approver" } },
      ],
    });
    openSignedIn();
    fireEvent.click(await homeLoaded());
    expect(await pageHeading("No access")).toBeTruthy();
    expect(screen.getByText(/You are signed in as sample-approver, but/)).toBeTruthy();
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("shows the No access screen without a name when the server gives none", async () => {
    server({ "GET /api/session": { status: 403 } });
    openSignedIn();
    expect(await pageHeading("No access")).toBeTruthy();
    expect(screen.getByText(/You are signed in, but this account/)).toBeTruthy();
  });

  it("says the request failed, with Retry, when the session check fails", async () => {
    const calls = server({
      "GET /api/session": [{ status: 500 }, "unreachable", { status: 200, body: SESSION }],
    });
    openSignedIn();
    const first = await screen.findByRole("alert");
    expect(first.textContent).toContain("The request failed");
    expect(first.textContent).toContain("The server answered with an error (500).");
    expect(stored()).toBe(TOKEN);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("The server could not be reached.");
    });

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await pageHeading("Home")).toBeTruthy();
    expect(calls.filter((call) => call.url === "/api/session")).toHaveLength(3);
  });
});

describe("the app shell", () => {
  async function openHome(routes: Record<string, Reply | Reply[]> = {}) {
    const calls = server(routes);
    const view = openSignedIn();
    await homeLoaded();
    return { calls, ...view };
  }

  // Read from the route table, so that building a screen changes no test here.
  const SIDEBAR_ORDER = ["/", "/development", "/runners", "/releases", "/environments", "/insights", "/usage", "/security", "/settings"];
  const built = (path: string) => ROUTES.some((route) => route.path === path && route.screen.ready);
  const example = (path: string) => path.replace(":ticket", "ENG-616").replace(":key", "ENG-310");

  it("lists the screens that are built, in the sidebar's order, and marks the one that is open", async () => {
    await openHome();
    const nav = screen.getByRole("navigation", { name: "Main" });
    const links = within(nav).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual(SIDEBAR_ORDER.filter(built));
    expect(links.map((link) => link.getAttribute("aria-current"))).toEqual(
      SIDEBAR_ORDER.filter(built).map((path) => (path === "/" ? "page" : null)),
    );
    const newTask = screen.queryByRole("link", { name: "New task" });
    expect(newTask !== null).toBe(built("/new"));
  });

  it.each(ROUTES.filter((route) => !route.screen.ready).map((route) => route.path))(
    "has no page for %s until its screen is built, and no place for it in the sidebar",
    async (path) => {
      server();
      openSignedIn(example(path));
      expect(await screen.findByText("This page does not exist")).toBeTruthy();
      expect(screen.queryByText("Not built yet")).toBeNull();
      const nav = screen.getByRole("navigation", { name: "Main" });
      const hrefs = within(nav).getAllByRole("link").map((link) => link.getAttribute("href"));
      expect(hrefs).not.toContain(path);
      await waitFor(() => expect(document.title).toBe("Not found · Autopilot"));
    },
  );

  it("shows how many agent slots are in use", async () => {
    await openHome({ "GET /api/shell": { status: 200, body: shellData({ slots: { used: 1, total: 2 } }) } });
    const meter = await screen.findByRole("meter", { name: "Agent runs" });
    expect(meter.getAttribute("aria-valuetext")).toBe("1 of 2");
  });

  it("puts a count and an attention mark beside an entry, in words too", async () => {
    await openHome({
      "GET /api/shell": { status: 200, body: shellData({ counts: { home: 3 }, attention: ["home"] }) },
    });
    const nav = screen.getByRole("navigation", { name: "Main" });
    const home = await within(nav).findByRole("link", { name: "Home, 3, needs attention" });
    expect(home.querySelector(".sidebar__count")?.textContent).toBe("3");
    expect(home.querySelector(".sidebar__attention")).not.toBeNull();
  });

  it("makes up no number, and no meter, while the frame's data is not known", async () => {
    const { calls } = await openHome({ "GET /api/shell": { status: 500 } });
    await waitFor(() => expect(calls.some((call) => call.url === "/api/shell")).toBe(true));
    expect(within(topBar()).queryByRole("link", { name: /Needs you/ })).toBeNull();
    expect(screen.queryByRole("meter")).toBeNull();
    // Home still opens: the frame's data is no part of the page's.
    expect(screen.getByRole("region", { name: "Needs you" })).toBeTruthy();
  });

  it("opens Home from its address, and says so for an address of nothing", async () => {
    const { calls } = await openHome();
    cleanup();

    open("/nowhere");
    expect(await screen.findByText("This page does not exist")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "Go to Home" }));
    expect(address()).toBe("/");
    expect(await pageHeading("Home")).toBeTruthy();
    await waitFor(() => expect(document.title).toBe("Home · Autopilot"));
    expect(document.activeElement).toBe(screen.getByRole("main"));
    // Moving between pages asks the server nothing new: Home was loaded with the session.
    expect(calls.filter((call) => call.url === "/api/home")).toHaveLength(2);
  });

  it("follows Back", async () => {
    server();
    openSignedIn("/nowhere");
    fireEvent.click(await screen.findByRole("link", { name: "Go to Home" }));
    expect(await pageHeading("Home")).toBeTruthy();
    window.history.back();
    expect(await screen.findByText("This page does not exist")).toBeTruthy();
    expect(address()).toBe("/nowhere");
  });

  it("leaves a click with a modifier key to the browser", async () => {
    server();
    openSignedIn("/nowhere");
    const link = await screen.findByRole("link", { name: "Go to Home" });
    link.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(link, { metaKey: true });
    expect(address()).toBe("/nowhere");
    expect(screen.getByRole("heading", { level: 1, name: "Not found" })).toBeTruthy();
  });

  it("shows how many decisions wait, as a link to Home", async () => {
    await openHome();
    const count = within(topBar()).getByRole("link", { name: "Needs you, 2 decisions waiting" });
    expect(count.getAttribute("href")).toBe("/");
    expect(count.querySelector(".status__label")?.textContent).toBe("Needs you");
    expect(count.querySelector(".status__count")?.textContent).toBe("2");

    window.history.pushState(null, "", "/nowhere");
    window.dispatchEvent(new PopStateEvent("popstate"));
    expect(await screen.findByText("This page does not exist")).toBeTruthy();
    fireEvent.click(within(topBar()).getByRole("link", { name: /^Needs you, 2 decisions/ }));
    expect(address()).toBe("/");
    expect(await screen.findByRole("region", { name: "Needs you" })).toBeTruthy();
  });

  it("collapses the sidebar to icons and keeps every label for screen readers", async () => {
    const { container } = await openHome();
    const shell = container.querySelector(".shell");
    expect(shell?.getAttribute("data-sidebar")).toBe("expanded");

    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(shell?.getAttribute("data-sidebar")).toBe("collapsed");
    const nav = screen.getByRole("navigation", { name: "Main" });
    const home = within(nav).getByRole("link", { name: "Home" });
    expect(home.getAttribute("data-tooltip")).toBe("Home");

    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expect(shell?.getAttribute("data-sidebar")).toBe("expanded");
    expect(home.hasAttribute("data-tooltip")).toBe(false);
  });

  it("ends the sidebar with the credit to SkillHub, and keeps it for when the sidebar is open", async () => {
    const { container } = await openHome();
    const credit = creditLink();
    expect(credit.closest(".sidebar__foot")).not.toBeNull();
    // Under the collapse control: the last thing in the sidebar.
    expect(container.querySelector(".sidebar__foot")?.lastElementChild?.contains(credit)).toBe(true);
    expectCredit(credit);

    // Collapsed to icons, as on a phone, the sidebar has no room for a line. It comes back
    // with the sidebar.
    fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(screen.queryByRole("link", { name: /Developed by SkillHub/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    expectCredit(creditLink());
  });

  it("adds no search and no pause control of its own", async () => {
    // Home puts both in its page. Around a page that asks for neither, the frame has neither,
    // even once its own data has come.
    server();
    openSignedIn("/no-such-page");
    expect(await pageHeading("Not found")).toBeTruthy();
    expect(await screen.findByRole("meter")).toBeTruthy();
    expect(screen.queryByRole("search")).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: /pause|resume/i })).toBeNull();
  });
});

describe("the user menu", () => {
  async function openMenu(routes: Record<string, Reply | Reply[]> = {}) {
    const calls = server(routes);
    openSignedIn();
    const trigger = await screen.findByRole("button", { name: /^Account:\s*sample-approver$/ });
    fireEvent.click(trigger);
    return { calls, trigger };
  }

  it("shows the login, the name and the role", async () => {
    const { trigger } = await openMenu();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const panel = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
    expect(panel?.textContent).toContain("Sample Approver");
    expect(panel?.textContent).toContain("sample-approver");
    expect(panel?.textContent).toContain("Role: Admin");
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  });

  it("closes on Escape and gives focus back to its button", async () => {
    const { trigger } = await openMenu();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on a click elsewhere", async () => {
    const { trigger } = await openMenu();
    fireEvent.pointerDown(screen.getByRole("main"));
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("signs out: the token goes first, then the server is told, then sign-in", async () => {
    const { calls } = await openMenu();
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(stored()).toBeNull();
    expect(await signInHeading()).toBeTruthy();
    const last = calls.at(-1);
    expect(last).toMatchObject({
      method: "POST",
      url: "/auth/sign-out",
      authorization: `Bearer ${TOKEN}`,
      credentials: "omit",
      storedToken: null,
    });
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("signs out all the same when the server cannot be reached", async () => {
    await openMenu({ "POST /auth/sign-out": "unreachable" });
    fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
    expect(await signInHeading()).toBeTruthy();
    expect(stored()).toBeNull();
  });
});

describe("Home in the app", () => {
  it("says the request failed and asks again on Retry", async () => {
    const calls = server({
      "GET /api/home": [{ status: 500 }, { status: 200, body: homeData() }],
    });
    openSignedIn();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The request failed");

    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await homeLoaded();
    expect(screen.getByRole("region", { name: "Needs you" })).toBeTruthy();
    expect(calls.filter((call) => call.url === "/api/home")).toHaveLength(2);
  });

  it("keeps what it had when a refresh fails", async () => {
    server({ "GET /api/home": [{ status: 200, body: homeData() }, "unreachable"] });
    openSignedIn();
    fireEvent.click(await homeLoaded());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The request failed. The server could not be reached.");
    expect(screen.getByRole("region", { name: "Needs you" })).toBeTruthy();
  });

  it("shows grey rows until the first answer arrives", async () => {
    server({ "GET /api/home": "pending" });
    const { container } = openSignedIn();
    expect(await screen.findByText("Loading Home")).toBeTruthy();
    expect(container.querySelectorAll(".skeleton").length).toBeGreaterThan(0);
  });
});
