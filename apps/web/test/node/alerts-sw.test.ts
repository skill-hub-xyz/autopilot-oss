/**
 * The service worker that shows pushed alerts, run as a browser runs it: the file itself, with
 * a stand-in for what a service worker is given.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../public/alerts-sw.js"),
  "utf8",
);

const ORIGIN = "https://autopilot.test";

interface Client {
  url: string;
  said: unknown[];
  focused: number;
  postMessage: (data: unknown) => void;
  focus: () => Promise<void>;
}

const client = (url: string): Client => {
  const made: Client = {
    url,
    said: [],
    focused: 0,
    postMessage: (data) => made.said.push(data),
    focus: async () => {
      made.focused++;
    },
  };
  return made;
};

/** The worker, started, with what it did kept in order. */
function worker(windows: Client[] = [], change: { showFails?: boolean; noClients?: boolean } = {}) {
  const did: string[] = [];
  const shown: { title: string; options: Record<string, unknown> }[] = [];
  const opened: string[] = [];
  const listeners = new Map<string, (event: unknown) => void>();
  const self = {
    location: { origin: ORIGIN },
    skipWaiting: () => did.push("skipWaiting"),
    addEventListener: (type: string, listener: (event: unknown) => void) => listeners.set(type, listener),
    registration: {
      showNotification: async (title: string, options: Record<string, unknown>) => {
        if (change.showFails) throw new TypeError("No notification permission has been granted for this origin.");
        // A browser takes a moment: nothing may be told before it is done.
        await new Promise((resolve) => setTimeout(resolve, 1));
        shown.push({ title, options });
        did.push(`shown ${String(options.tag)}`);
      },
    },
    clients: {
      claim: async () => {
        did.push("claim");
      },
      matchAll: async (options: unknown) => {
        did.push(`matchAll ${JSON.stringify(options)}`);
        if (change.noClients) throw new Error("the clients cannot be listed");
        return windows;
      },
      openWindow: async (url: string) => {
        opened.push(url);
      },
    },
  };
  vm.runInNewContext(source, { self, URL });
  /** Gives the worker an event, and waits for all it asked the browser to wait for. */
  const give = async (type: string, event: Record<string, unknown> = {}): Promise<void> => {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)?.({ ...event, waitUntil: (promise: Promise<unknown>) => waits.push(promise) });
    await Promise.all(waits);
  };
  /** A push with this in it, as the browser hands it over once it is decrypted. */
  const push = (payload: unknown) =>
    give("push", {
      data:
        payload === undefined
          ? null
          : {
              json: () => {
                if (typeof payload === "string") throw new SyntaxError("not JSON");
                return payload;
              },
            },
    });
  return { did, shown, opened, give, push, listeners };
}

const ALERT = { v: 1, id: "session:aaaaaaaaaaaa:ask-1", title: "Claude asks on ENG-42", body: "Which name?", path: "/features/ENG-42" };

describe("the service worker, run", () => {
  it("takes over at once, so that a new version shows the next push", async () => {
    const run = worker();
    await run.give("install");
    await run.give("activate");
    expect(run.did).toEqual(["skipWaiting", "claim"]);
  });

  it("shows what is pushed, under the ask's id, and keeps the page to open", async () => {
    const run = worker();
    await run.push(ALERT);
    expect(run.shown).toEqual([
      {
        title: "Claude asks on ENG-42",
        options: { body: "Which name?", tag: ALERT.id, icon: "/favicon.ico", data: { path: "/features/ENG-42" } },
      },
    ]);
  });

  it("tells Autopilot's open pages which alert it showed, once the browser has taken it", async () => {
    const tab = client(`${ORIGIN}/features/ENG-7`);
    const other = client(`${ORIGIN}/`);
    const elsewhere = client("https://example.com/");
    const run = worker([tab, other, elsewhere]);
    await run.push({ ...ALERT, id: "autopilot:test:1765400000000", title: "Autopilot test alert" });
    const told = [{ kind: "autopilot-shown", id: "autopilot:test:1765400000000" }];
    expect(tab.said).toEqual(told);
    expect(other.said).toEqual(told);
    expect(elsewhere.said).toEqual([]);
    // Shown first: a page is told only of an alert the browser took. Pages are found whether
    // this worker runs them yet or not.
    expect(run.did).toEqual(["shown autopilot:test:1765400000000", 'matchAll {"type":"window","includeUncontrolled":true}']);
  });

  it("shows the alert all the same when no page can be told", async () => {
    const run = worker([], { noClients: true });
    await expect(run.push(ALERT)).resolves.toBeUndefined();
    expect(run.shown).toHaveLength(1);
  });

  it("tells no page of an alert the browser did not take", async () => {
    const tab = client(`${ORIGIN}/`);
    const run = worker([tab], { showFails: true });
    await expect(run.push(ALERT)).rejects.toThrow("No notification permission");
    expect(tab.said).toEqual([]);
  });

  it("shows something for a push it cannot read, and opens only Autopilot's own pages", async () => {
    const run = worker();
    await run.push(undefined);
    await run.push("not json");
    await run.push({ v: 2, id: "x", title: "From a later Autopilot" });
    await run.push({ ...ALERT, id: "ENG-9:bbbbbbbbbbbb", body: 7, path: "//example.com/" });
    const fallback = { body: "Claude may be waiting for you.", tag: "autopilot", icon: "/favicon.ico", data: { path: "/" } };
    expect(run.shown).toEqual([
      { title: "Autopilot", options: fallback },
      { title: "Autopilot", options: fallback },
      { title: "Autopilot", options: fallback },
      { title: "Claude asks on ENG-42", options: { body: "", tag: "ENG-9:bbbbbbbbbbbb", icon: "/favicon.ico", data: { path: "/" } } },
    ]);
  });

  it("brings an open page forward on the alert's page when it is clicked, and opens one when none is", async () => {
    const tab = client(`${ORIGIN}/`);
    const open = worker([tab]);
    let closed = 0;
    const clicked = { notification: { close: () => closed++, data: { path: "/features/ENG-42" } } };
    await open.give("notificationclick", clicked);
    expect(closed).toBe(1);
    expect(tab.said).toEqual([{ kind: "autopilot-open", path: "/features/ENG-42" }]);
    expect(tab.focused).toBe(1);
    expect(open.opened).toEqual([]);

    const none = worker([]);
    await none.give("notificationclick", clicked);
    expect(none.opened).toEqual(["/features/ENG-42"]);
  });
});
