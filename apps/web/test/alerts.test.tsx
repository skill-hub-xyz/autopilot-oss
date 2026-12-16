// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALERTS_LATER_KEY, ALERTS_OFF_KEY, ALERTS_PUSHED_KEY } from "../src/api/client";
import type { ShellAsk } from "../src/api/types";
import { GOT_WAIT_MS, RESULT_WAIT_MS, hiddenHelp, useAskAlerts } from "../src/shell/alerts";
import { RETELL_MS } from "../src/shell/push";
import { AppShell } from "../src/shell/AppShell";
import { TopBar } from "../src/shell/TopBar";
import { HOUR, NOW, held, resetBrowser, serve, signedIn } from "./support";

/** The browser's alerts, as far as Autopilot uses them: each one made is kept. */
class FakeNotification {
  static permission: NotificationPermission = "granted";
  static made: FakeNotification[] = [];
  static requestPermission = vi.fn(async (): Promise<NotificationPermission> => {
    FakeNotification.permission = "granted";
    return "granted";
  });
  onclick: (() => void) | null = null;
  closed = false;
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    FakeNotification.made.push(this);
  }
  close() {
    this.closed = true;
  }
}

const ask = (over: Partial<ShellAsk> = {}): ShellAsk => ({
  id: "session:aaaaaaaaaaaa:ask-1",
  ticketKey: "ENG-42",
  ticketTitle: "Replace manifest placeholders",
  kind: "questions",
  line: "Which name should the manifest use?",
  // As an API from before alerts led to the ticket's page says it for a live run's ask.
  page: "run",
  ...over,
});

/** The frame's use of the alerts: the asks it was given, and the switch in the top bar. */
function Frame({ asks }: { asks: ShellAsk[] | null }) {
  const alerts = useAskAlerts(asks);
  return (
    <TopBar
      session={{ login: "octo-cat", name: null, avatarUrl: null, role: "admin" } as never}
      needsYou={asks?.length ?? null}
      onSignOut={() => {}}
      alerts={{
        state: alerts.state,
        reach: alerts.reach,
        onTurnOn: () => void alerts.turnOn(),
        onTurnOff: alerts.turnOff,
        test: alerts.test,
        onTest: () => void alerts.sendTest(),
        last: alerts.last,
        onOpen: alerts.opened,
      }}
    />
  );
}

/** The top bar's alerts button, whatever it says. */
const bell = () => screen.getByRole("button", { name: /^Alerts (?:on|off|blocked)$/ });
/** The panel under it, or null while it is closed. */
const panel = () => screen.queryByRole("group", { name: "Alerts" });
/** Presses a button and lets what it started settle. */
const press = async (name: string | RegExp) => {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
};

/** Lets what a press or a visit started run to its end: the stand-in server answers at once. */
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
/** Where the panel says what a test alert came to. */
const said = () => screen.getByRole("status").textContent;

const MAC_HELP =
  "Nothing showed? Then this Mac is hiding this browser's alerts. Open System Settings, then Notifications, pick this browser, and turn on Allow notifications. A Focus hides them too.";

/** Says which computer the browser runs on, as `navigator.platform` does. */
function onComputer(platform: string) {
  Object.defineProperty(navigator, "platform", { value: platform, configurable: true });
}

beforeEach(() => {
  FakeNotification.permission = "granted";
  FakeNotification.made = [];
  FakeNotification.requestPermission.mockClear();
  vi.stubGlobal("Notification", FakeNotification);
});

afterEach(() => {
  cleanup();
  resetBrowser();
  delete (navigator as { platform?: string }).platform;
});

describe("browser alerts for what Claude asks", () => {
  it("alerts once for each ask that appears after the page opened, and not for what already waited", () => {
    const waiting = ask({ id: "ENG-1:bbbbbbbbbbbb", ticketKey: "ENG-1", page: "feature", line: "Which columns?" });
    const { rerender } = render(<Frame asks={[waiting]} />);
    expect(FakeNotification.made).toEqual([]);
    rerender(<Frame asks={[waiting, ask()]} />);
    expect(FakeNotification.made).toHaveLength(1);
    expect(FakeNotification.made[0]).toMatchObject({
      title: "Claude asks on ENG-42",
      options: { body: "Which name should the manifest use?", tag: "session:aaaaaaaaaaaa:ask-1" },
    });
    // Asked for again: the same asks make no second alert.
    rerender(<Frame asks={[waiting, ask()]} />);
    expect(FakeNotification.made).toHaveLength(1);
  });

  it("says when it is a plan, and opens the ticket's page on a click, whatever asks", () => {
    const { rerender } = render(<Frame asks={[]} />);
    rerender(<Frame asks={[ask({ id: "session:cccccccccccc:ask-2", kind: "plan", line: "Add the table, then the screen." })]} />);
    rerender(
      <Frame
        asks={[
          ask({ id: "session:cccccccccccc:ask-2", kind: "plan", line: "Add the table, then the screen." }),
          ask({ id: "ENG-7:dddddddddddd", ticketKey: "ENG-7", page: "feature", line: null, ticketTitle: "Export invoices" }),
        ]}
      />,
    );
    const [plan, stopped] = FakeNotification.made;
    expect(plan).toMatchObject({ title: "Claude has a plan for your OK on ENG-42", options: { body: "Add the table, then the screen." } });
    // Nothing to quote: the ticket's title says what it is about.
    expect(stopped).toMatchObject({ title: "Claude asks on ENG-7", options: { body: "Export invoices" } });
    // A live run's plan too: the ticket's page takes every answer, and the run's page is the
    // live view. An older API says "run" for it, and that is not followed.
    act(() => plan!.onclick?.());
    expect(window.location.pathname).toBe("/features/ENG-42");
    expect(plan!.closed).toBe(true);
    act(() => stopped!.onclick?.());
    expect(window.location.pathname).toBe("/features/ENG-7");
  });

  it("is turned on in the panel under the top bar's button, asking the browser first, and turned off again", async () => {
    FakeNotification.permission = "default";
    const { rerender } = render(<Frame asks={[]} />);
    expect(bell().textContent).toBe("Alerts off");
    expect(bell().getAttribute("aria-expanded")).toBe("false");
    expect(panel()).toBeNull();
    // Not allowed yet: no alert.
    rerender(<Frame asks={[ask()]} />);
    expect(FakeNotification.made).toEqual([]);

    await press("Alerts off");
    expect(bell().getAttribute("aria-expanded")).toBe("true");
    expect(panel()!.textContent).toContain("Get a browser alert when Claude asks, while Autopilot is open in a tab.");
    // Nothing is asked of the browser until the person says so.
    expect(FakeNotification.requestPermission).not.toHaveBeenCalled();
    await press("Turn on alerts");
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1);
    expect(bell().textContent).toBe("Alerts on");
    // The panel stays, and the tab makes a first alert, so the person sees one at once.
    expect(panel()!.textContent).toContain("A browser alert comes when Claude asks, while Autopilot is open in a tab.");
    expect(panel()!.textContent).toContain("This tab made a test alert. It should be on screen now.");
    expect(FakeNotification.made.map((made) => made.title)).toEqual(["Autopilot test alert"]);
    rerender(<Frame asks={[ask(), ask({ id: "session:eeeeeeeeeeee:ask-3" })]} />);
    expect(FakeNotification.made).toHaveLength(2);

    // Off here, though the browser still allows them: kept for the next visit.
    await press("Turn off alerts");
    expect(bell().textContent).toBe("Alerts off");
    expect(window.localStorage.getItem(ALERTS_OFF_KEY)).toBe("1");
    expect(screen.getByRole("button", { name: "Turn on alerts" })).toBeTruthy();
    rerender(<Frame asks={[ask(), ask({ id: "session:eeeeeeeeeeee:ask-3" }), ask({ id: "session:ffffffffffff:ask-4" })]} />);
    expect(FakeNotification.made).toHaveLength(2);
  });

  it("says how to allow them when the browser blocks them, and shows nothing in a browser without them", async () => {
    FakeNotification.permission = "denied";
    render(<Frame asks={[]} />);
    await press("Alerts blocked");
    expect(panel()!.textContent).toBe(
      "This browser blocks Autopilot's alerts. Allow notifications for this site in the browser's settings, then load Autopilot again.",
    );
    expect(screen.queryByRole("button", { name: /Turn o|test/ })).toBeNull();
    cleanup();
    vi.stubGlobal("Notification", undefined);
    delete (window as { Notification?: unknown }).Notification;
    render(<Frame asks={[]} />);
    expect(screen.queryByRole("button", { name: /Alerts/ })).toBeNull();
  });

  it("makes a test alert when asked, and says where to look when nothing showed: the computer may hide them", async () => {
    onComputer("MacIntel");
    render(<Frame asks={[]} />);
    await press("Alerts on");
    expect(FakeNotification.made).toEqual([]);
    await press("Send a test alert");
    expect(FakeNotification.made).toHaveLength(1);
    expect(FakeNotification.made[0]).toMatchObject({
      title: "Autopilot test alert",
      options: { body: "Alerts reach this computer. When Claude asks, one like this comes, while Autopilot is open in a tab." },
    });
    expect(said()).toBe(`This tab made a test alert. It should be on screen now.${MAC_HELP}`);
    // A second test is an alert of its own: it does not quietly take the first one's place.
    vi.spyOn(Date, "now").mockReturnValue(NOW + 1);
    await press("Send a test alert");
    expect(new Set(FakeNotification.made.map((made) => made.options.tag)).size).toBe(2);
  });

  it("names the settings of the computer it runs on", () => {
    expect(hiddenHelp("macOS")).toContain("System Settings, then Notifications");
    expect(hiddenHelp("Win32")).toBe(
      "Nothing showed? Then Windows is hiding this browser's alerts. Open Settings, then System, then Notifications, and turn this browser on. Do not disturb hides them too.",
    );
    expect(hiddenHelp("")).toBe(
      "Nothing showed? Then this computer is hiding this browser's alerts. Allow them in the computer's notification settings, and check that Do not disturb is off.",
    );
  });

  it("closes the panel on Escape, on a click elsewhere and when focus goes on, and not when focus leaves the page", async () => {
    render(
      <>
        <Frame asks={[]} />
        <button type="button">Elsewhere</button>
      </>,
    );
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    await press("Alerts on");
    expect(panel()).not.toBeNull();
    // The browser asking whether to allow alerts takes focus out of the page: the panel stays.
    fireEvent.blur(bell(), { relatedTarget: null });
    expect(panel()).not.toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(bell());

    await press("Alerts on");
    fireEvent.pointerDown(elsewhere);
    expect(panel()).toBeNull();

    await press("Alerts on");
    fireEvent.blur(bell(), { relatedTarget: elsewhere });
    expect(panel()).toBeNull();
  });
});

/** Autopilot's public push key, as the API gives it: a P-256 point, uncompressed. */
const KEY_BYTES = [4, ...Array.from({ length: 64 }, (_, i) => i + 1)];
const KEY = btoa(String.fromCharCode(...KEY_BYTES)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/this-browser";
/** The address a browser gets when it subscribes a second time. */
const RENEWED = "https://fcm.googleapis.com/fcm/send/this-browser-again";
const KEYS = { p256dh: "BrowserKey", auth: "BrowserAuth" };
const SUBSCRIBED = { endpoint: ENDPOINT, keys: KEYS };

/**
 * A browser that can take pushed alerts: its service worker container and push manager, as far
 * as Autopilot uses them. Its first subscription is at ENDPOINT, and one made after that at
 * RENEWED.
 */
function pushBrowser(fail = false) {
  const made: { userVisibleOnly: boolean; key: number[] }[] = [];
  const registered: { url: string; scope?: string }[] = [];
  let current: { endpoint: string; key: number[] } | null = null;
  let unsubscribed = 0;
  const listeners = new Set<(event: MessageEvent) => void>();
  const says = (data: unknown) => {
    for (const listener of listeners) listener(new MessageEvent("message", { data }));
  };
  const subscription = () =>
    current && {
      endpoint: current.endpoint,
      options: { applicationServerKey: new Uint8Array(current.key).buffer },
      toJSON: () => ({ endpoint: current!.endpoint, keys: KEYS }),
      unsubscribe: async () => {
        unsubscribed++;
        current = null;
        return true;
      },
    };
  const pushManager = {
    getSubscription: async () => subscription(),
    subscribe: async (options: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }) => {
      if (fail) throw new DOMException("Registration failed - push service error", "AbortError");
      made.push({ userVisibleOnly: options.userVisibleOnly, key: [...options.applicationServerKey] });
      current = { endpoint: made.length === 1 ? ENDPOINT : RENEWED, key: [...options.applicationServerKey] };
      return subscription();
    },
  };
  const registration = { pushManager };
  const container = {
    register: async (url: string, options?: { scope?: string }) => {
      registered.push({ url, scope: options?.scope });
      return registration;
    },
    getRegistration: async () => (registered.length > 0 ? registration : undefined),
    addEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.add(listener),
    removeEventListener: (_type: string, listener: (event: MessageEvent) => void) => listeners.delete(listener),
    startMessages: () => {},
  };
  Object.defineProperty(navigator, "serviceWorker", { value: container, configurable: true });
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("isSecureContext", true);
  return {
    made,
    registered,
    subscribed: () => current,
    unsubscribed: () => unsubscribed,
    /** The service worker says a pushed alert was clicked. */
    clicked: (path: string) => says({ kind: "autopilot-open", path }),
    /** The service worker says it showed a pushed alert: the browser got it from its push service. */
    shown: (id: string) => says({ kind: "autopilot-shown", id }),
  };
}

type Routes = Parameters<typeof serve>[0];

const pushRoutes = (more: Routes = {}) =>
  serve({
    "GET /api/alerts/push": { status: 200, body: { key: KEY } },
    "POST /api/alerts/push": { status: 200, body: { ok: true } },
    "POST /api/alerts/push/off": { status: 200, body: { ok: true } },
    "POST /api/alerts/push/state": { status: 200, body: { listed: true, last: null } },
    ...more,
  });

const posted = (calls: ReturnType<typeof serve>, path: string) =>
  calls.filter((call) => call.method === "POST" && call.url.endsWith(path)).map((call) => JSON.parse(call.body ?? "null"));

const AT = new Date(NOW).toISOString();
/** What the push service said to the alert Autopilot sends a browser new to it. */
const FIRST_TAKEN = { id: "autopilot:alerts-on", at: AT, ok: true, status: 201 };
const TEST_ID = `autopilot:test:${NOW}`;
/** What it said to a test alert. */
const TEST_TAKEN = { id: TEST_ID, at: AT, ok: true, status: 201 };
const tested = (last: unknown = TEST_TAKEN) => ({ status: 200, body: { listed: true, last } });

/** A browser Autopilot already pushes to, as a person comes back to it: told an hour ago. */
function pushedBefore() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const browser = pushBrowser();
  signedIn();
  window.localStorage.setItem(ALERTS_PUSHED_KEY, JSON.stringify({ endpoint: ENDPOINT, at: NOW - HOUR }));
  return browser;
}

/** The page with alerts pushed here, once the visit's check is done. */
async function shownPushed(browser: ReturnType<typeof pushBrowser>, asks: ShellAsk[] = []) {
  const view = render(<Frame asks={asks} />);
  await waitFor(() => expect(browser.subscribed()).not.toBeNull());
  await settle();
  return view;
}

describe("alerts on the computer, with Autopilot open or not", () => {
  afterEach(() => {
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  });

  it("subscribes this browser when they are turned on, and the page then makes none of its own", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const browser = pushBrowser();
    signedIn();
    // New to Autopilot, the browser is sent a first alert: the answer says its push service took it.
    const calls = pushRoutes({ "POST /api/alerts/push": { status: 200, body: { ok: true, first: FIRST_TAKEN } } });
    FakeNotification.permission = "default";
    const { rerender } = render(<Frame asks={[]} />);
    await press("Alerts off");
    expect(panel()!.textContent).toContain("Get an alert on this computer when Claude asks, when a run stops or does not start, when a ticket is ready to merge, and when a scan finds something critical, with Autopilot open or not.");
    await press("Turn on alerts");
    await waitFor(() => expect(posted(calls, "/api/alerts/push")).toHaveLength(1));
    expect(browser.registered).toEqual([{ url: "/alerts-sw.js", scope: "/" }]);
    // Subscribed with Autopilot's key, and every push shows an alert.
    expect(browser.made).toEqual([{ userVisibleOnly: true, key: KEY_BYTES }]);
    expect(posted(calls, "/api/alerts/push")).toEqual([SUBSCRIBED]);
    expect(JSON.parse(window.localStorage.getItem(ALERTS_PUSHED_KEY)!)).toEqual({ endpoint: ENDPOINT, at: NOW });
    await waitFor(() => expect(bell().textContent).toBe("Alerts on"));
    await waitFor(() =>
      expect(panel()!.textContent).toContain("An alert comes to this computer when Claude asks, when a run stops or does not start, when a ticket is ready to merge, and when a scan finds something critical, with Autopilot open or not."),
    );
    // The first alert is the test: it went out, and the service worker says when the browser has it.
    expect(said()).toBe("The test alert went out. Waiting for this browser to get it.");
    act(() => browser.shown("autopilot:alerts-on"));
    expect(said()).toContain("This browser got the test alert and passed it to the computer. It should be on screen now.");
    expect(said()).toContain("Nothing showed? Then this computer is hiding this browser's alerts.");
    // Autopilot pushes it, and the service worker shows it: the page makes no alert of its own.
    rerender(<Frame asks={[ask()]} />);
    await settle();
    expect(FakeNotification.made).toEqual([]);
  });

  it("sends a test when they are turned on in a browser Autopilot already pushes to, so that an alert comes all the same", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    pushBrowser();
    signedIn();
    // Not new to Autopilot: it sends no first alert of its own.
    const calls = pushRoutes({ "POST /api/alerts/push/test": tested() });
    FakeNotification.permission = "default";
    render(<Frame asks={[]} />);
    await press("Alerts off");
    await press("Turn on alerts");
    await waitFor(() => expect(posted(calls, "/api/alerts/push/test")).toEqual([{ endpoint: ENDPOINT }]));
    await waitFor(() => expect(said()).toBe("The test alert went out. Waiting for this browser to get it."));
  });

  it("is checked on each visit: Autopilot is told again once a day, or when the browser's address changed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    pushBrowser();
    signedIn();
    window.localStorage.setItem(ALERTS_PUSHED_KEY, JSON.stringify({ endpoint: ENDPOINT, at: NOW - HOUR }));
    let calls = pushRoutes();
    render(<Frame asks={[]} />);
    await waitFor(() => expect(calls.some((call) => call.url.endsWith("/api/alerts/push"))).toBe(true));
    await settle();
    // Subscribed again with the same key: told an hour ago, so not told again.
    expect(posted(calls, "/api/alerts/push")).toEqual([]);
    // Autopilot is asked whether it still pushes here. It does: nothing more.
    expect(posted(calls, "/api/alerts/push/state")).toEqual([{ endpoint: ENDPOINT }]);
    cleanup();

    window.localStorage.setItem(ALERTS_PUSHED_KEY, JSON.stringify({ endpoint: ENDPOINT, at: NOW - RETELL_MS - 1 }));
    calls = pushRoutes();
    render(<Frame asks={[]} />);
    await waitFor(() => expect(posted(calls, "/api/alerts/push")).toEqual([SUBSCRIBED]));
  });

  it("subscribes anew on a visit when Autopilot no longer pushes to this browser, so the page does not wait for alerts that will not come", async () => {
    const browser = pushedBefore();
    // The browser's push service said it was gone, and Autopilot forgot it. The browser was not told.
    const calls = pushRoutes({
      "POST /api/alerts/push/state": [
        { status: 200, body: { listed: false, last: null } },
        { status: 200, body: { listed: true, last: FIRST_TAKEN } },
      ],
      "POST /api/alerts/push": { status: 200, body: { ok: true, first: FIRST_TAKEN } },
    });
    render(<Frame asks={[]} />);
    await waitFor(() => expect(posted(calls, "/api/alerts/push")).toEqual([{ endpoint: RENEWED, keys: KEYS }]));
    expect(posted(calls, "/api/alerts/push/state")).toEqual([{ endpoint: ENDPOINT }]);
    expect(browser.unsubscribed()).toBe(1);
    await waitFor(() => expect(JSON.parse(window.localStorage.getItem(ALERTS_PUSHED_KEY)!)).toEqual({ endpoint: RENEWED, at: NOW }));
    // It is pushed here again, and the panel says what became of the alert Autopilot sent the new subscription.
    await settle();
    await press("Alerts on");
    await waitFor(() => expect(panel()!.textContent).toContain("The last alert went out just now, and the browser's push service took it."));
    // Asked about under its new address, and subscribed no more than once.
    expect(posted(calls, "/api/alerts/push/state")).toEqual([{ endpoint: ENDPOINT }, { endpoint: RENEWED }]);
    expect(browser.unsubscribed()).toBe(1);
  });

  it("leaves the subscription be when an older Autopilot cannot say whether it pushes here", async () => {
    const browser = pushedBefore();
    const calls = pushRoutes({ "POST /api/alerts/push/state": { status: 404 } });
    const { rerender } = await shownPushed(browser);
    expect(posted(calls, "/api/alerts/push/state")).toHaveLength(1);
    expect(browser.unsubscribed()).toBe(0);
    expect(JSON.parse(window.localStorage.getItem(ALERTS_PUSHED_KEY)!)).toMatchObject({ endpoint: ENDPOINT });
    // And the page makes no alert of its own: as far as it can tell, they are pushed.
    rerender(<Frame asks={[ask()]} />);
    await settle();
    expect(FakeNotification.made).toEqual([]);
  });

  it("makes the alert itself for an ask whose push did not go out, and when Autopilot no longer pushes here", async () => {
    const browser = pushedBefore();
    const first = ask();
    const second = ask({ id: "session:bbbbbbbbbbbb:ask-2", ticketKey: "ENG-43" });
    const third = ask({ id: "ENG-44:cccccccccccc", ticketKey: "ENG-44", page: "feature" });
    const refused = (id: string) => ({ status: 200, body: { listed: true, last: { id, at: AT, ok: false, status: 0 } } });
    const calls = pushRoutes({
      "POST /api/alerts/push/state": [
        // The visit.
        { status: 200, body: { listed: true, last: null } },
        // The first ask: the last alert that did not go out was another one. Nothing is known of this one's.
        refused("session:zzzzzzzzzzzz:ask-0"),
        // The second: its own did not go out.
        refused(second.id),
        // The third: Autopilot has forgotten the browser.
        { status: 200, body: { listed: false, last: null } },
      ],
      "POST /api/alerts/push": { status: 200, body: { ok: true, first: FIRST_TAKEN } },
    });
    const { rerender } = await shownPushed(browser);
    rerender(<Frame asks={[first]} />);
    await settle();
    expect(FakeNotification.made).toEqual([]);

    rerender(<Frame asks={[first, second]} />);
    await settle();
    expect(FakeNotification.made.map((made) => made.options.tag)).toEqual([second.id]);

    rerender(<Frame asks={[first, second, third]} />);
    await settle();
    expect(FakeNotification.made.map((made) => made.options.tag)).toEqual([second.id, third.id]);
    // And the browser subscribes anew, so that the next one is pushed.
    await waitFor(() => expect(posted(calls, "/api/alerts/push")).toEqual([{ endpoint: RENEWED, keys: KEYS }]));
    expect(browser.unsubscribed()).toBe(1);
    // Each ask is asked about once.
    rerender(<Frame asks={[first, second, third]} />);
    await settle();
    expect(FakeNotification.made).toHaveLength(2);
  });

  describe("for each ask, by what Autopilot says of its own push", () => {
    const first = ask();
    const second = ask({ id: "session:bbbbbbbbbbbb:ask-2", ticketKey: "ENG-43" });
    const sent = (id: string, ok: boolean) => ({ id, at: AT, ok, status: ok ? 201 : 500 });
    const answer = (...results: ReturnType<typeof sent>[]) => ({
      status: 200,
      body: { listed: true, last: results.at(-1) ?? null, results },
    });
    const VISIT = { status: 200, body: { listed: true, last: null } };
    /** The page's wait before it asks again about an ask Autopilot knows no push for: run now. */
    const waited = (timers: { mock: { calls: unknown[][] } }) => {
      const later = timers.mock.calls.filter(([, ms]) => ms === RESULT_WAIT_MS).at(-1)?.[0] as (() => void) | undefined;
      expect(later).toBeTypeOf("function");
      return act(async () => {
        later!();
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
    };

    it("alerts of itself for the first of two asks seen at once when its push failed, and not for the second, whose push went out", async () => {
      const browser = pushedBefore();
      const calls = pushRoutes({ "POST /api/alerts/push/state": [VISIT, answer(sent(first.id, false), sent(second.id, true))] });
      const { rerender } = await shownPushed(browser);
      rerender(<Frame asks={[first, second]} />);
      await settle();
      // Both are asked about in one call.
      expect(posted(calls, "/api/alerts/push/state")).toEqual([{ endpoint: ENDPOINT }, { endpoint: ENDPOINT, ids: [first.id, second.id] }]);
      expect(FakeNotification.made.map((made) => made.options.tag)).toEqual([first.id]);
    });

    it("asks again a few seconds on about an ask Autopilot knows no push for, and alerts then, once", async () => {
      const browser = pushedBefore();
      const timers = vi.spyOn(window, "setTimeout");
      const calls = pushRoutes({ "POST /api/alerts/push/state": [VISIT, answer(), answer()] });
      const { rerender } = await shownPushed(browser);
      rerender(<Frame asks={[first]} />);
      await settle();
      // The push may still be going out: nothing yet.
      expect(FakeNotification.made).toEqual([]);
      await waited(timers);
      expect(posted(calls, "/api/alerts/push/state")).toHaveLength(3);
      expect(FakeNotification.made.map((made) => made.options.tag)).toEqual([first.id]);
      // Seen again on the next look: not again.
      rerender(<Frame asks={[first]} />);
      await settle();
      expect(FakeNotification.made).toHaveLength(1);
      expect(posted(calls, "/api/alerts/push/state")).toHaveLength(3);
    });

    it("makes no second alert for an ask that was pushed: its push went out on the second look, or the service worker showed it", async () => {
      const browser = pushedBefore();
      const timers = vi.spyOn(window, "setTimeout");
      pushRoutes({ "POST /api/alerts/push/state": [VISIT, answer(), answer(sent(first.id, true)), answer(sent("other", true)), answer()] });
      const { rerender } = await shownPushed(browser);
      rerender(<Frame asks={[first]} />);
      await settle();
      await waited(timers);
      expect(FakeNotification.made).toEqual([]);
      // The second ask: Autopilot knows nothing of its push yet, and the service worker shows it meanwhile.
      rerender(<Frame asks={[first, second]} />);
      await settle();
      act(() => browser.shown(second.id));
      await waited(timers);
      expect(FakeNotification.made).toEqual([]);
    });

    it("does not alert again, on a reload, for asks that were there before", async () => {
      const browser = pushedBefore();
      const calls = pushRoutes({ "POST /api/alerts/push/state": [VISIT, answer(sent(first.id, false), sent(second.id, false))] });
      const { rerender } = await shownPushed(browser, [first, second]);
      rerender(<Frame asks={[first, second]} />);
      await settle();
      expect(FakeNotification.made).toEqual([]);
      expect(posted(calls, "/api/alerts/push/state")).toEqual([{ endpoint: ENDPOINT }]);
    });
  });

  it("stops them when they are turned off, and tells Autopilot", async () => {
    const browser = pushBrowser();
    signedIn();
    const calls = pushRoutes();
    await shownPushed(browser);
    await press("Alerts on");
    await waitFor(() => expect(panel()!.textContent).toContain("this computer"));
    await settle();
    await press("Turn off alerts");
    await waitFor(() => expect(posted(calls, "/api/alerts/push/off")).toEqual([{ endpoint: ENDPOINT }]));
    expect(browser.subscribed()).toBeNull();
    expect(window.localStorage.getItem(ALERTS_PUSHED_KEY)).toBeNull();
    expect(bell().textContent).toBe("Alerts off");
    // Off, nothing is checked and nothing subscribed when the panel opens again.
    await press("Alerts off");
    await press("Alerts off");
    await settle();
    expect(browser.subscribed()).toBeNull();
  });

  it("falls back to the page's own alerts, while Autopilot is open in a tab, when the browser cannot subscribe", async () => {
    pushBrowser(true);
    signedIn();
    const calls = pushRoutes();
    const { rerender } = render(<Frame asks={[]} />);
    await waitFor(() => expect(calls.some((call) => call.url.endsWith("/api/alerts/push"))).toBe(true));
    await settle();
    await press("Alerts on");
    await waitFor(() =>
      expect(panel()!.textContent).toContain("A browser alert comes when Claude asks, while Autopilot is open in a tab."),
    );
    expect(posted(calls, "/api/alerts/push")).toEqual([]);
    rerender(<Frame asks={[ask()]} />);
    expect(FakeNotification.made).toHaveLength(1);
  });

  it("opens the page a pushed alert names when it is clicked: the ticket's", async () => {
    const browser = pushBrowser();
    signedIn();
    pushRoutes();
    render(<Frame asks={[]} />);
    act(() => browser.clicked("/features/ENG-42"));
    expect(window.location.pathname).toBe("/features/ENG-42");
    // Only Autopilot's own pages.
    act(() => browser.clicked("//example.com/"));
    expect(window.location.pathname).toBe("/features/ENG-42");
  });
});

describe("seeing whether alerts reach the computer", () => {
  afterEach(() => {
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  });

  it("says what became of the last alert, read on the visit and again each time the panel opens", async () => {
    const browser = pushedBefore();
    const five = new Date(NOW - 5 * 60_000).toISOString();
    const about = (ok: boolean, status: number) => ({
      status: 200,
      body: { listed: true, last: { id: "session:aaaaaaaaaaaa:ask-1", at: five, ok, status } },
    });
    const calls = pushRoutes({
      "POST /api/alerts/push/state": [{ status: 200, body: { listed: true, last: null } }, about(true, 201), about(false, 403), about(false, 0)],
    });
    await shownPushed(browser);
    expect(posted(calls, "/api/alerts/push/state")).toEqual([{ endpoint: ENDPOINT }]);
    await press("Alerts on");
    await waitFor(() =>
      expect(panel()!.textContent).toContain("The last alert went out 5 min ago, and the browser's push service took it."),
    );
    expect(posted(calls, "/api/alerts/push/state")).toHaveLength(2);
    // Read again each time it opens.
    await settle();
    await press("Alerts on");
    await press("Alerts on");
    await waitFor(() =>
      expect(panel()!.textContent).toContain("The last alert, 5 min ago, did not go out: the browser's push service answered 403."),
    );
    await settle();
    await press("Alerts on");
    await press("Alerts on");
    await waitFor(() =>
      expect(panel()!.textContent).toContain(
        "The last alert, 5 min ago, did not go out: the browser's push service could not be reached.",
      ),
    );
  });

  it("has Autopilot push a test alert, and says each step it can see: it went out, the browser got it", async () => {
    onComputer("MacIntel");
    const browser = pushedBefore();
    const calls = pushRoutes({
      "POST /api/alerts/push/test": tested(),
      // The visit, the panel opened, and the panel opened again after the test.
      "POST /api/alerts/push/state": [{ status: 200, body: { listed: true, last: null } }, tested(null), tested()],
    });
    await shownPushed(browser, [ask()]);
    await press("Alerts on");
    await settle();
    expect(said()).toBe("");
    expect(panel()!.textContent).not.toContain("The last alert");
    await press("Send a test alert");
    await waitFor(() => expect(said()).toBe("The test alert went out. Waiting for this browser to get it."));
    expect(posted(calls, "/api/alerts/push/test")).toEqual([{ endpoint: ENDPOINT }]);
    // The line about the last alert gives way: the test says what became of it.
    expect(panel()!.textContent).not.toContain("The last alert");
    // An alert for something Claude asks, shown meanwhile, is not the test.
    act(() => browser.shown("session:aaaaaaaaaaaa:ask-1"));
    expect(said()).toBe("The test alert went out. Waiting for this browser to get it.");
    // The service worker shows the test, and says so: the browser has it. What is left is the computer.
    act(() => browser.shown(TEST_ID));
    expect(said()).toBe(`This browser got the test alert and passed it to the computer. It should be on screen now.${MAC_HELP}`);
    // Autopilot's push is the test: the page makes no alert of its own.
    expect(FakeNotification.made).toEqual([]);

    // Opened again later, the test's result is gone, and the panel says what became of the last alert.
    await press("Alerts on");
    await press("Alerts on");
    await settle();
    expect(said()).toBe("");
    expect(panel()!.textContent).toContain("The last alert went out just now, and the browser's push service took it.");
  });

  it("knows the browser got a test alert that came before Autopilot's answer", async () => {
    const browser = pushedBefore();
    const answer = held();
    pushRoutes({ "POST /api/alerts/push/test": answer.reply });
    await shownPushed(browser);
    await press("Alerts on");
    await settle();
    await press("Send a test alert");
    expect(screen.getByRole("button", { name: "Sending" })).toHaveProperty("disabled", true);
    // The push is quicker than the answer that says it went out.
    act(() => browser.shown(TEST_ID));
    await act(async () => answer.give(tested()));
    await waitFor(() => expect(said()).toContain("This browser got the test alert and passed it to the computer."));
  });

  it("says when the browser has not got a test alert that went out, and takes that back when it comes", async () => {
    onComputer("MacIntel");
    const browser = pushedBefore();
    const timers = vi.spyOn(window, "setTimeout");
    pushRoutes({ "POST /api/alerts/push/test": tested() });
    await shownPushed(browser);
    await press("Alerts on");
    await settle();
    await press("Send a test alert");
    await waitFor(() => expect(said()).toBe("The test alert went out. Waiting for this browser to get it."));
    // Ten seconds on, the service worker has said nothing.
    const late = timers.mock.calls.find(([, ms]) => ms === GOT_WAIT_MS)?.[0] as (() => void) | undefined;
    expect(late).toBeTypeOf("function");
    act(() => late!());
    // The computer has had no say yet: nothing is said of its settings.
    expect(said()).toBe(
      "The test alert went out, but this browser has not got it. It may be cut off from its push service: check the network or VPN, load Autopilot again, and send another.",
    );
    act(() => browser.shown(TEST_ID));
    expect(said()).toBe(`This browser got the test alert and passed it to the computer. It should be on screen now.${MAC_HELP}`);
  });

  it("says so when the push service did not take the test, or Autopilot could not be asked", async () => {
    const browser = pushedBefore();
    pushRoutes({
      "POST /api/alerts/push/test": [
        tested({ id: TEST_ID, at: AT, ok: false, status: 403 }),
        tested({ id: TEST_ID, at: AT, ok: false, status: 0 }),
        { status: 502, body: { error: "upstream", connector: "AWS" } },
      ],
    });
    await shownPushed(browser);
    await press("Alerts on");
    await settle();
    await press("Send a test alert");
    await waitFor(() =>
      expect(said()).toBe("The browser's push service did not take the alert (it answered 403). Turn alerts off and on again."),
    );
    await press("Send a test alert");
    await waitFor(() => expect(said()).toBe("The browser's push service could not be reached. Try again in a minute."));
    await press("Send a test alert");
    await waitFor(() => expect(said()).toBe("The test alert could not be sent. Try again."));
    // It is still pushed here: one test that did not go out changes nothing.
    expect(JSON.parse(window.localStorage.getItem(ALERTS_PUSHED_KEY)!)).toMatchObject({ endpoint: ENDPOINT });
  });

  it("subscribes the browser anew when Autopilot does not push to it, and takes its first alert as the test", async () => {
    const browser = pushedBefore();
    const calls = pushRoutes({
      // Its push service said it was gone, and Autopilot forgot it, after this visit began.
      "POST /api/alerts/push/test": { status: 200, body: { listed: false, last: null } },
      "POST /api/alerts/push": { status: 200, body: { ok: true, first: FIRST_TAKEN } },
    });
    await shownPushed(browser);
    await press("Alerts on");
    await settle();
    await press("Send a test alert");
    await waitFor(() => expect(said()).toBe("The test alert went out. Waiting for this browser to get it."));
    // The old subscription is given up, a new one made, and Autopilot told where it is.
    expect(browser.unsubscribed()).toBe(1);
    expect(browser.subscribed()?.endpoint).toBe(RENEWED);
    expect(posted(calls, "/api/alerts/push")).toEqual([{ endpoint: RENEWED, keys: KEYS }]);
    expect(JSON.parse(window.localStorage.getItem(ALERTS_PUSHED_KEY)!)).toEqual({ endpoint: RENEWED, at: NOW });
    // One test, not two: the alert Autopilot sends a browser new to it is the test.
    expect(posted(calls, "/api/alerts/push/test")).toEqual([{ endpoint: ENDPOINT }]);
    act(() => browser.shown("autopilot:alerts-on"));
    expect(said()).toContain("This browser got the test alert and passed it to the computer.");
  });

  it("says so when Autopilot still does not push to it, and the page makes its own alerts again if it cannot subscribe", async () => {
    const browser = pushedBefore();
    pushRoutes({
      "POST /api/alerts/push/test": { status: 200, body: { listed: false, last: null } },
      "POST /api/alerts/push": { status: 502, body: { error: "upstream", connector: "AWS" } },
    });
    const { rerender } = await shownPushed(browser);
    await press("Alerts on");
    await settle();
    await press("Send a test alert");
    await waitFor(() =>
      expect(said()).toBe(
        "Autopilot could not push to this browser. Alerts now come only while Autopilot is open in a tab. Turn them off and on to try again.",
      ),
    );
    expect(window.localStorage.getItem(ALERTS_PUSHED_KEY)).toBeNull();
    rerender(<Frame asks={[ask()]} />);
    expect(FakeNotification.made).toHaveLength(1);
  });
});

describe("the offer of alerts under the top bar", () => {
  /** The whole frame, as every signed-in page has it. */
  const Shell = () => (
    <AppShell
      session={{ login: "octo-cat", name: null, avatarUrl: null, role: "admin" } as never}
      path="/"
      current="home"
      shell={null}
      onSignOut={() => {}}
    >
      <p>The page</p>
    </AppShell>
  );
  const offer = () => screen.queryByRole("region", { name: "Alerts" });

  it("offers them while the browser has never been asked, naming what alerts", () => {
    FakeNotification.permission = "default";
    render(<Shell />);
    expect(offer()!.textContent).toContain("Get a browser alert when Claude asks, while Autopilot is open in a tab.");
    cleanup();
    // A browser Autopilot can push to is told of all three.
    pushBrowser();
    render(<Shell />);
    expect(offer()!.textContent).toContain(
      "Get an alert on this computer when Claude asks, when a run stops or does not start, when a ticket is ready to merge, and when a scan finds something critical, with Autopilot open or not.",
    );
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  });

  it("goes on Not now, kept in this browser: the top bar's button still turns them on", async () => {
    FakeNotification.permission = "default";
    render(<Shell />);
    await press("Not now");
    expect(offer()).toBeNull();
    expect(window.localStorage.getItem(ALERTS_LATER_KEY)).toBe("1");
    cleanup();
    render(<Shell />);
    expect(offer()).toBeNull();
    expect(bell().textContent).toBe("Alerts off");
  });

  it("asks the browser on Turn on alerts, goes, and opens the panel where the first alert's steps show", async () => {
    FakeNotification.permission = "default";
    render(<Shell />);
    await press("Turn on alerts");
    expect(FakeNotification.requestPermission).toHaveBeenCalledTimes(1);
    expect(offer()).toBeNull();
    expect(bell().textContent).toBe("Alerts on");
    expect(panel()!.textContent).toContain("This tab made a test alert. It should be on screen now.");
  });

  it("stays when the browser's question was left unanswered, and is not offered once the browser answered or they were turned off", async () => {
    FakeNotification.permission = "default";
    FakeNotification.requestPermission.mockImplementationOnce(async () => "default");
    render(<Shell />);
    await press("Turn on alerts");
    expect(offer()).not.toBeNull();
    cleanup();
    for (const permission of ["granted", "denied"] as const) {
      FakeNotification.permission = permission;
      render(<Shell />);
      expect(offer()).toBeNull();
      cleanup();
    }
    FakeNotification.permission = "default";
    window.localStorage.setItem(ALERTS_OFF_KEY, "1");
    render(<Shell />);
    expect(offer()).toBeNull();
  });
});
