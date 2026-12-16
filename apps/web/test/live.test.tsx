// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WAIT_EVERY_MS,
  WAIT_FIRST_MS,
  WAIT_FOR_MS,
  WAIT_LATE_EVERY_MS,
  WAIT_SETTLE_MS,
  useActions,
  useUpdating,
  useWaits,
  type Actions,
  type Wait,
  type WaitSpec,
} from "../src/api/actions";
import { ApiError, apiPost } from "../src/api/client";
import {
  RETRY_AFTER_MS,
  ResourceCache,
  ResourceProvider,
  mayPassLater,
  useResource,
  useResourceCache,
  type Resource,
} from "../src/api/resource";
import type { FeatureDetail, HeldWord, HomeScreen, InFlightRun, RunSummary, TicketRuns } from "../src/api/types";
import { DataAge } from "../src/components/DataAge";
import { LateWaits, Waiting } from "../src/components/Waiting";
import { navigate } from "../src/lib/router";
import { Home } from "../src/screens/home/Home";
import { NeedsYou } from "../src/screens/home/NeedsYou";
import type { HomeState } from "../src/screens/home/useHome";
import { SendLink } from "../src/screens/send/SendControl";
import { runShows, runStarts } from "../src/screens/waits";
import { NewVersion, VERSION_EVERY_MS, VERSION_GAP_MS } from "../src/shell/NewVersion";
import { NOW, gate, homeData, resetBrowser, serve, signedIn } from "./support";

/**
 * Pages that keep themselves up to date: when a region reads again, what an action does to
 * the regions on screen, the wait for a change that lands later, and the word that a newer
 * build is out. The server here answers with a number that goes up when something changes.
 */

const sec = (ms: number) => (ms - NOW) / 1000;

/** A server whose answer is how often it changed. Every ask is noted, by when it was made. */
function server() {
  const asks: number[] = [];
  let version = 0;
  return {
    asks,
    change: () => {
      version += 1;
    },
    load: async () => {
      asks.push(Date.now());
      return version;
    },
  };
}

function Region({
  name,
  load,
  refreshMs,
  freshMs,
  seen,
}: {
  name: string;
  load: () => Promise<number>;
  refreshMs?: number;
  freshMs?: number;
  seen?: (got: Resource<number>) => void;
}) {
  const got = useResource(name, load, { refreshMs, freshMs });
  seen?.(got);
  return (
    <p data-testid={name}>
      {got.error !== null ? `failed: ${got.error}` : String(got.data)}
      {got.error !== null && <button onClick={got.reload}>Retry</button>}
    </p>
  );
}

/** Hands the test the cache of the signed-in app, and the way to start and end waits. */
function Hands({ take }: { take: (cache: ResourceCache, actions: Actions) => void }) {
  const cache = useResourceCache();
  const actions = useActions();
  if (cache !== null) take(cache, actions);
  return null;
}

function Waits({ seen }: { seen: (waits: readonly Wait[]) => void }) {
  seen(useWaits());
  return null;
}

const shown = (name: string) => screen.getByTestId(name).textContent;

const settle = async () => {
  for (let i = 0; i < 8; i++) await act(async () => {});
};
/** Lets time pass a second at a time, so a request under way never merges with the next. */
const pass = async (ms: number) => {
  for (let left = ms; left > 0; left -= 1_000) {
    await act(async () => {
      vi.advanceTimersByTime(Math.min(1_000, left));
    });
    await settle();
  }
};

let hidden = false;
/** The tab goes into the background, or comes back: the browser says so. */
async function tab(to: "hidden" | "visible") {
  hidden = to === "hidden";
  await act(async () => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  hidden = false;
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (hidden ? "hidden" : "visible"));
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

describe("when a region reads", () => {
  it("asks again every refresh, to the second", async () => {
    for (const refreshMs of [60_000, 30_000, 15_000]) {
      const s = server();
      const view = render(
        <ResourceProvider>
          <Region name="/api/x" load={s.load} refreshMs={refreshMs} />
        </ResourceProvider>,
      );
      await settle();
      await pass(3 * refreshMs + 5_000);
      const every = refreshMs / 1000;
      expect(s.asks.map(sec)).toEqual([0, every, 2 * every, 3 * every]);
      view.unmount();
      vi.setSystemTime(NOW);
    }
  });

  it("draws what it kept when it is shown again, and asks again at once", async () => {
    const s = server();
    const paints: (number | null)[] = [];
    const home = <Region name="/api/home" load={s.load} refreshMs={60_000} seen={(got) => paints.push(got.data)} />;
    const view = render(<ResourceProvider>{home}</ResourceProvider>);
    await settle();
    await pass(3_000);
    // To another page at 3 seconds, where something changes at 8.
    view.rerender(<ResourceProvider>{null}</ResourceProvider>);
    await pass(5_000);
    s.change();
    await pass(4_000);
    // Back at 12 seconds: the kept answer is drawn first, and is never left standing.
    paints.length = 0;
    view.rerender(<ResourceProvider>{home}</ResourceProvider>);
    expect(paints[0]).toBe(0);
    await settle();
    expect(s.asks.map(sec)).toEqual([0, 12]);
    expect(shown("/api/home")).toBe("1");
  });

  it("shares an answer between regions shown in the same moment, and not past a change", async () => {
    const s = server();
    let cache!: ResourceCache;
    const one = <Region name="/api/x" load={s.load} refreshMs={60_000} />;
    const view = render(
      <ResourceProvider>
        <Hands take={(got) => (cache = got)} />
        {one}
      </ResourceProvider>,
    );
    await settle();
    await pass(1_000);
    // Another region with the same key, a second later: it shows the answer and asks nothing.
    view.rerender(
      <ResourceProvider>
        <Hands take={(got) => (cache = got)} />
        {one}
        <div data-testid="late">
          <Region name="/api/x" load={s.load} refreshMs={0} />
        </div>
      </ResourceProvider>,
    );
    await settle();
    expect(s.asks).toHaveLength(1);
    // Something changed: the region on screen asks, and one shown after it asks nothing more.
    s.change();
    await act(async () => cache.changed());
    await settle();
    expect(s.asks).toHaveLength(2);
    expect(screen.getAllByTestId("/api/x").map((region) => region.textContent)).toEqual(["1", "1"]);
  });

  it("asks at once for what is named old, on screen now or shown later", async () => {
    const s = server();
    const other = server();
    let cache!: ResourceCache;
    const hands = <Hands take={(got) => (cache = got)} />;
    const quiet = <Region name="/api/files" load={s.load} refreshMs={0} freshMs={Infinity} />;
    const view = render(
      <ResourceProvider>
        {hands}
        {quiet}
        <Region name="/api/home" load={other.load} refreshMs={60_000} />
      </ResourceProvider>,
    );
    await settle();
    await pass(5_000);
    // Even a region that reads once and for all asks when its own key is named.
    s.change();
    await act(async () => cache.markOld("/api/files"));
    await settle();
    expect(s.asks.map(sec)).toEqual([0, 5]);
    expect(shown("/api/files")).toBe("1");
    expect(other.asks).toHaveLength(1);

    // Named while it is off screen: asked for when it is shown.
    view.rerender(<ResourceProvider>{hands}</ResourceProvider>);
    s.change();
    await act(async () => cache.markOld((key) => key.startsWith("/api/f")));
    await pass(3_000);
    expect(s.asks).toHaveLength(2);
    view.rerender(
      <ResourceProvider>
        {hands}
        {quiet}
      </ResourceProvider>,
    );
    await settle();
    expect(s.asks.map(sec)).toEqual([0, 5, 8]);
    expect(shown("/api/files")).toBe("2");
    // A list of keys names each, and a key nobody keeps is no matter.
    await act(async () => cache.markOld(["/api/files", "/api/none"]));
    await settle();
    expect(s.asks).toHaveLength(4);
  });

  it("reads again when something changed, where it refreshes by itself", async () => {
    const timed = server();
    const once = server();
    const held = server();
    let cache!: ResourceCache;
    const hands = <Hands take={(got) => (cache = got)} />;
    const regions = (
      <>
        <Region name="/api/timed" load={timed.load} refreshMs={60_000} />
        <Region name="/api/once" load={once.load} refreshMs={0} />
        <Region name="/api/held" load={held.load} refreshMs={60_000} freshMs={10 * 60_000} />
      </>
    );
    const view = render(
      <ResourceProvider>
        {hands}
        {regions}
      </ResourceProvider>,
    );
    await settle();
    await pass(5_000);
    for (const each of [timed, once, held]) each.change();
    await act(async () => cache.changed());
    await settle();
    // The region with a timer asks. One that reads only when shown does not, and neither does
    // one whose answer holds for a time of its own.
    expect([timed.asks.length, once.asks.length, held.asks.length]).toEqual([2, 1, 1]);
    expect(shown("/api/timed")).toBe("1");
    // Shown again: what reads only when shown asks now, and what holds still holds.
    view.rerender(<ResourceProvider>{hands}</ResourceProvider>);
    view.rerender(
      <ResourceProvider>
        {hands}
        {regions}
      </ResourceProvider>,
    );
    await settle();
    expect([timed.asks.length, once.asks.length, held.asks.length]).toEqual([2, 2, 1]);
    expect(shown("/api/once")).toBe("1");
  });

  it("asks again for an answer that was on its way when something changed", async () => {
    const asks: ((value: number) => void)[] = [];
    const load = () => new Promise<number>((answer) => asks.push(answer));
    let cache!: ResourceCache;
    render(
      <ResourceProvider>
        <Hands take={(got) => (cache = got)} />
        <Region name="/api/x" load={load} refreshMs={60_000} />
      </ResourceProvider>,
    );
    await settle();
    expect(asks).toHaveLength(1);
    // The change comes while the first answer is on its way: that answer may be from before it.
    await act(async () => cache.changed());
    await settle();
    expect(asks).toHaveLength(1);
    await act(async () => asks[0]!(0));
    await settle();
    expect(asks).toHaveLength(2);
    await act(async () => asks[1]!(1));
    await settle();
    expect(shown("/api/x")).toBe("1");
    expect(asks).toHaveLength(2);
  });

  it("shows in every region what one of them put in, and asks for it when it is put in as old", async () => {
    const s = server();
    let cache!: ResourceCache;
    render(
      <ResourceProvider>
        <Hands take={(got) => (cache = got)} />
        <Region name="/api/shell" load={s.load} refreshMs={30_000} />
        <Region name="/api/shell" load={s.load} refreshMs={0} />
      </ResourceProvider>,
    );
    await settle();
    await act(async () => cache.put("/api/shell", 7));
    expect(screen.getAllByTestId("/api/shell").map((region) => region.textContent)).toEqual(["7", "7"]);
    expect(s.asks).toHaveLength(1);
    // The way a screen said "this is old" before there was a word for it.
    s.change();
    await act(async () => cache.put("/api/shell", 7, 0));
    await settle();
    expect(s.asks).toHaveLength(2);
    expect(screen.getAllByTestId("/api/shell").map((region) => region.textContent)).toEqual(["1", "1"]);
  });

  it("asks nothing in the background, and at once when the tab is looked at again", async () => {
    const s = server();
    let cache!: ResourceCache;
    render(
      <ResourceProvider>
        <Hands take={(got) => (cache = got)} />
        <Region name="/api/home" load={s.load} refreshMs={60_000} />
      </ResourceProvider>,
    );
    await settle();
    await pass(5_000);
    await tab("hidden");
    await pass(5 * 60_000);
    // Not even for a change it is told of.
    await act(async () => cache.changed());
    await settle();
    expect(s.asks.map(sec)).toEqual([0]);
    s.change();
    await tab("visible");
    expect(s.asks.map(sec)).toEqual([0, 305]);
    expect(shown("/api/home")).toBe("1");
  });

  it("reads again when the link of the page already shown is clicked", async () => {
    window.history.replaceState(null, "", "/development?tab=pulls");
    const s = server();
    render(
      <ResourceProvider>
        <Region name="/api/development/pulls" load={s.load} refreshMs={60_000} />
      </ResourceProvider>,
    );
    await settle();
    await pass(5_000);
    s.change();
    await act(async () => navigate("/development"));
    await settle();
    expect(s.asks.map(sec)).toEqual([0, 5]);
    expect(shown("/api/development/pulls")).toBe("1");
    // The address stays as it was: nothing was added to the way back.
    expect(window.location.pathname + window.location.search).toBe("/development?tab=pulls");
    // A link to another page moves there, and that page reads as any page shown does.
    await act(async () => navigate("/home"));
    await settle();
    expect(window.location.pathname).toBe("/home");
    expect(s.asks).toHaveLength(2);
  });

  it("reads again the moment the server answers an action, taken or refused", async () => {
    vi.useRealTimers();
    signedIn();
    serve({
      "POST /api/pause": { status: 200, body: { paused: true } },
      "POST /api/send": { status: 409, body: { error: "paused" } },
      "POST /api/alerts/subscribe": { status: 200, body: { ok: true } },
    });
    const s = server();
    render(
      <ResourceProvider>
        <Region name="/api/shell" load={s.load} refreshMs={30_000} />
      </ResourceProvider>,
    );
    await settle();
    const anything = (body: unknown): body is unknown => body !== undefined;
    s.change();
    await act(async () => {
      await apiPost("/api/pause", { paused: true }, anything);
    });
    await settle();
    expect(s.asks).toHaveLength(2);
    expect(shown("/api/shell")).toBe("1");
    // A refusal says the screen was out of date: it reads again too.
    await act(async () => {
      await apiPost("/api/send", { ticket: "ENG-1" }, anything).catch(() => {});
    });
    await settle();
    expect(s.asks).toHaveLength(3);
    // A browser signing up for alerts changes nothing a region shows.
    await act(async () => {
      await apiPost("/api/alerts/subscribe", {}, anything);
    });
    await settle();
    expect(s.asks).toHaveLength(3);
    // Nor is a call the page makes by itself, with nobody pressing, a reason to read again.
    await act(async () => {
      await apiPost("/api/pause", { paused: true }, anything, {}, undefined, true);
    });
    await settle();
    expect(s.asks).toHaveLength(3);
  });
});

describe("a read that failed", () => {
  function failing(cause: () => unknown) {
    const asks: number[] = [];
    let works = false;
    return {
      asks,
      mend: () => {
        works = true;
      },
      load: async () => {
        asks.push(Date.now());
        if (!works) throw cause();
        return 1;
      },
    };
  }

  it("is tried again by itself three times, each later, and then waits for Retry", async () => {
    const s = failing(() => new ApiError("The server failed.", 500));
    render(
      <ResourceProvider>
        <Region name="/api/features/ENG-1/files" load={s.load} refreshMs={0} freshMs={Infinity} />
      </ResourceProvider>,
    );
    await settle();
    expect(shown("/api/features/ENG-1/files")).toBe("failed: The server failed.Retry");
    await pass(60_000);
    const [first, second, third] = RETRY_AFTER_MS;
    expect(s.asks.map(sec)).toEqual([0, first, first + second, first + second + third].map((ms, i) => (i === 0 ? 0 : ms / 1000)));
    // The button is still there, and a press gets its own tries.
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await settle();
    expect(s.asks).toHaveLength(5);
    await pass(first);
    expect(s.asks).toHaveLength(6);
    // Once it works, it shows, and nothing more is asked.
    s.mend();
    await pass(second);
    expect(shown("/api/features/ENG-1/files")).toBe("1");
    const done = s.asks.length;
    await pass(60_000);
    expect(s.asks).toHaveLength(done);
  });

  it("is not tried again after a refusal: waiting changes none", async () => {
    for (const refusal of [
      new ApiError("You do not have access.", 403),
      new ApiError("Autopilot has no such ticket.", 404),
      new ApiError("The request was not understood.", 400),
      // The server passes on what a service it asked said: the client words it with the status.
      new ApiError("The code host refused the request (403).", 502),
      new ApiError("The code host answered with an error (404).", 502),
    ]) {
      const s = failing(() => refusal);
      const view = render(
        <ResourceProvider>
          <Region name="/api/x" load={s.load} refreshMs={0} />
        </ResourceProvider>,
      );
      await settle();
      await pass(30_000);
      expect(s.asks, refusal.message).toHaveLength(1);
      expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
      view.unmount();
    }
  });

  it("tells a failure that may pass from one that will not", () => {
    const passes = (cause: unknown) => mayPassLater(cause);
    expect(passes(new Error("the network dropped"))).toBe(true);
    expect(passes(new ApiError("The server could not be reached."))).toBe(true);
    expect(passes(new ApiError("The server failed.", 500))).toBe(true);
    expect(passes(new ApiError("Too many requests.", 429))).toBe(true);
    expect(passes(new ApiError("The request took too long.", 408))).toBe(true);
    expect(passes(new ApiError("The code host did not answer in time.", 502))).toBe(true);
    expect(passes(new ApiError("The code host could not be reached.", 502))).toBe(true);
    expect(passes(new ApiError("The code host answered with an error (503).", 502))).toBe(true);
    expect(passes(new ApiError("The code host refused the request (401).", 502))).toBe(false);
    expect(passes(new ApiError("No access.", 403))).toBe(false);
    expect(passes(new ApiError("No such ticket.", 404))).toBe(false);
  });

  it("waits with its next try while the tab is in the background", async () => {
    const s = failing(() => new ApiError("The server failed.", 500));
    render(
      <ResourceProvider>
        <Region name="/api/x" load={s.load} refreshMs={0} />
      </ResourceProvider>,
    );
    await settle();
    await tab("hidden");
    await pass(60_000);
    expect(s.asks).toHaveLength(1);
    s.mend();
    await tab("visible");
    expect(s.asks.map(sec)).toEqual([0, 60]);
    expect(shown("/api/x")).toBe("1");
  });
});

describe("the wait for a change that lands later", () => {
  /** A wait on ENG-1's run, told by the probe's answer. */
  const starting = (probe: ReturnType<typeof server>, over: Partial<WaitSpec<number>> = {}): WaitSpec<number> => ({
    about: "ENG-1",
    kind: "run",
    label: "Starting",
    lateWords: "Autopilot has not started the run after 3 minutes.",
    key: "/api/tickets/ENG-1/runs",
    load: probe.load,
    landed: (version) => version >= 1,
    ...over,
  });

  function stage(children: React.ReactNode = null) {
    const got: { cache?: ResourceCache; actions?: Actions; waits: readonly Wait[] } = { waits: [] };
    const view = render(
      <ResourceProvider>
        <Hands
          take={(cache, actions) => {
            got.cache = cache;
            got.actions = actions;
          }}
        />
        <Waits seen={(waits) => (got.waits = waits)} />
        {children}
      </ResourceProvider>,
    );
    return { got, view, wait: async (spec: WaitSpec<number>) => act(async () => got.actions!.wait(spec)) };
  }

  it("has everything on screen read at once, twice two seconds apart, then every five, until the change shows", async () => {
    const probe = server();
    const home = server();
    const { got, wait } = stage(<Region name="/api/home" load={home.load} refreshMs={60_000} />);
    await settle();
    await pass(10_000);
    await wait(starting(probe));
    await settle();
    expect(got.waits).toEqual([
      {
        about: "ENG-1",
        kind: "run",
        label: "Starting",
        tone: "primary",
        note: null,
        since: NOW + 10_000,
        late: false,
        lateWords: "Autopilot has not started the run after 3 minutes.",
      },
    ]);
    await pass(11_000);
    // Looked at when the action was taken, at 10 seconds, then 2, 4, 9 seconds after.
    expect(probe.asks.map(sec)).toEqual([10, 12, 14, 19]);
    expect(home.asks.map(sec)).toEqual([0, 10, 12, 14, 19]);
    // The change lands at 21 seconds: the next look, at 24, finds it, and the wait is over.
    probe.change();
    home.change();
    await pass(3_000);
    expect(probe.asks.map(sec)).toEqual([10, 12, 14, 19, 24]);
    expect(got.waits).toEqual([]);
    // The rest of the screen is read at that moment, and once more a moment later. The answer
    // that told is not asked for again.
    expect(home.asks.map(sec)).toEqual([0, 10, 12, 14, 19, 24, 24]);
    expect(shown("/api/home")).toBe("1");
    await pass(WAIT_SETTLE_MS);
    expect(home.asks.map(sec)).toEqual([0, 10, 12, 14, 19, 24, 24, 26]);
    await pass(30_000);
    expect(probe.asks).toHaveLength(5);
    expect(home.asks).toHaveLength(8);
  });

  it("ends on any answer that shows the change, whoever asked for it", async () => {
    const probe = server();
    const { got, wait } = stage(<Region name="/api/tickets/ENG-1/runs" load={probe.load} refreshMs={15_000} />);
    await settle();
    await wait(starting(probe));
    await settle();
    expect(got.waits).toHaveLength(1);
    // The page's own region and the wait share one request.
    expect(probe.asks.map(sec)).toEqual([0, 0]);
    probe.change();
    await act(async () => got.cache!.put("/api/tickets/ENG-1/runs", 1));
    expect(got.waits).toEqual([]);
  });

  it("is late after three minutes, says so, goes on looking twice a minute, and ends when the change shows after all", async () => {
    const probe = server();
    const { got, wait } = stage(
      <>
        <LateWaits about="ENG-1" />
        <div data-testid="state">
          <Waiting about="ENG-1">Blocked</Waiting>
        </div>
      </>,
    );
    await settle();
    await wait(starting(probe));
    await settle();
    expect(screen.getByTestId("state").textContent).toBe("Starting");
    expect(within(screen.getByTestId("state")).getByRole("status")).toBeTruthy();
    await pass(WAIT_FOR_MS - 1_000);
    expect(got.waits[0]!.late).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
    await pass(1_000);
    // Late: said plainly, and the state it had is back where it stood.
    expect(got.waits[0]!.late).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe("Autopilot has not started the run after 3 minutes.Dismiss");
    expect(screen.getByTestId("state").textContent).toBe("Blocked");
    const asked = probe.asks.length;
    // 2 s, 4 s, then every 5 s, and once more when the time was up.
    expect(asked).toBe(3 + (WAIT_FOR_MS - 4_000 - 1_000) / WAIT_EVERY_MS + 1);
    await pass(WAIT_LATE_EVERY_MS);
    expect(probe.asks).toHaveLength(asked + 1);
    probe.change();
    await pass(WAIT_LATE_EVERY_MS);
    expect(got.waits).toEqual([]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("is ended by Dismiss, and by nothing else on a screen that names every ticket", async () => {
    const probe = server();
    const { got, wait } = stage(<LateWaits />);
    await settle();
    await wait(starting(probe, { forMs: 10_000 }));
    await wait(starting(probe, { about: "ENG-2", kind: "merge", label: "Merged", lateWords: "Linear still lists the ticket as open.", forMs: 20_000 }));
    await pass(10_000);
    // Each line names its ticket where the screen shows more than one.
    expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toEqual([
      "ENG-1: Autopilot has not started the run after 3 minutes.Dismiss",
    ]);
    await pass(10_000);
    expect(screen.getAllByRole("alert")).toHaveLength(2);
    fireEvent.click(within(screen.getAllByRole("alert")[0]!).getByRole("button", { name: "Dismiss" }));
    expect(got.waits.map((each) => each.about)).toEqual(["ENG-2"]);
    const asked = probe.asks.length;
    await pass(WAIT_LATE_EVERY_MS);
    // Only the wait that is left still looks.
    expect(probe.asks).toHaveLength(asked + 1);
  });

  it("looks at nothing in the background, and at once when the tab is looked at again", async () => {
    const probe = server();
    const { got, wait } = stage();
    await settle();
    await wait(starting(probe));
    await settle();
    await tab("hidden");
    await pass(WAIT_FOR_MS + 60_000);
    expect(probe.asks.map(sec)).toEqual([0]);
    // Not late by the clock alone: the tab looks first.
    expect(got.waits[0]!.late).toBe(false);
    probe.change();
    await tab("visible");
    expect(probe.asks.map(sec)).toEqual([0, 240]);
    expect(got.waits).toEqual([]);
  });

  it("keeps one wait for each thing and kind: a new one takes the old one's place", async () => {
    const probe = server();
    const { got, wait } = stage();
    await settle();
    await wait(starting(probe));
    await pass(3_000);
    await wait(starting(probe, { label: "Starting again" }));
    await wait(starting(probe, { kind: "stop", label: "Stopping", tone: "neutral" }));
    await settle();
    expect(got.waits.map((each) => [each.kind, each.label, each.tone, sec(each.since)])).toEqual([
      ["run", "Starting again", "primary", 3],
      ["stop", "Stopping", "neutral", 3],
    ]);
    await act(async () => got.actions!.end("ENG-1", "run"));
    expect(got.waits.map((each) => each.kind)).toEqual(["stop"]);
  });

  it("says Updating in a region's age line while it lasts, and no longer once it is late", async () => {
    const probe = server();
    function Age({ about }: { about?: string }) {
      return <DataAge at={NOW} updating={useUpdating(about)} now={() => NOW} />;
    }
    const { wait } = stage(
      <>
        <p data-testid="its">
          <Age about="ENG-1" />
        </p>
        <p data-testid="other">
          <Age about="ENG-2" />
        </p>
        <p data-testid="any">
          <Age />
        </p>
      </>,
    );
    await settle();
    const ages = () => ["its", "other", "any"].map((id) => screen.getByTestId(id).textContent);
    expect(ages()).toEqual(["Data just now", "Data just now", "Data just now"]);
    await wait(starting(probe, { forMs: 10_000 }));
    await settle();
    expect(ages()).toEqual(["Updating", "Data just now", "Updating"]);
    await pass(10_000);
    expect(ages()).toEqual(["Data just now", "Data just now", "Data just now"]);
  });

  it("is not kept where there is no signed-in app to keep it", async () => {
    const probe = server();
    let actions!: Actions;
    let waits: readonly Wait[] = [];
    function Bare() {
      actions = useActions();
      waits = useWaits();
      return <Waiting about="ENG-1">Blocked</Waiting>;
    }
    const { container } = render(<Bare />);
    await act(async () => actions.wait(starting(probe)));
    await pass(5_000);
    expect(waits).toEqual([]);
    expect(probe.asks).toEqual([]);
    expect(container.textContent).toBe("Blocked");
  });

  it("stops looking when the person signs out", async () => {
    const probe = server();
    const { view, wait } = stage();
    await settle();
    await wait(starting(probe));
    await settle();
    view.unmount();
    await pass(30_000);
    expect(probe.asks).toHaveLength(1);
  });

  it("looks first, then every two seconds twice, then every five", () => {
    expect([...WAIT_FIRST_MS, WAIT_EVERY_MS]).toEqual([2_000, 2_000, 5_000]);
    expect(WAIT_FOR_MS).toBe(3 * 60_000);
  });
});

describe("what was acted on, on the screens that show it", () => {
  const RUN_ID = "a1b2c3d4e5f6";
  const FLIGHT: InFlightRun = {
    runId: RUN_ID,
    ticketKey: "ENG-912",
    ticketTitle: "Show a circle's cover picture",
    ticketUrl: "https://example.com/linear/ENG-912",
    repo: "mobile",
    kind: "code",
    part: null,
    startedAt: new Date(NOW - 6 * 60_000).toISOString(),
    phase: 3,
    doing: "Checking the types",
    command: "npx tsc --noEmit",
    filesChanged: 14,
  };
  const going = (state: RunSummary["state"]): TicketRuns => ({
    ticket: { key: "ENG-912", title: FLIGHT.ticketTitle, url: FLIGHT.ticketUrl },
    current: {
      runId: RUN_ID,
      kind: "run",
      ticketKey: "ENG-912",
      ticketTitle: FLIGHT.ticketTitle,
      ticketUrl: FLIGHT.ticketUrl,
      repo: "mobile",
      state,
      phase: 3,
      doing: "",
      command: null,
      filesChanged: 0,
      startedAt: FLIGHT.startedAt,
      endedAt: null,
      pullUrl: null,
    },
    earlier: [],
    generatedAt: new Date(NOW).toISOString(),
  });
  const over = (): TicketRuns => ({ ...going("running"), current: null });

  const home = (data: Partial<HomeScreen>): HomeState => ({
    data: { ...homeData(), ...data },
    at: NOW,
    loading: false,
    error: null,
    reload: () => {},
  });
  const inFlight = () => screen.getByRole("region", { name: "In flight" });

  it("reads Stopping where Stop stood on Home, until the run has ended", async () => {
    signedIn();
    const calls = serve({
      [`POST /api/runs/${RUN_ID}/stop`]: { status: 200, body: { ok: true } },
      "GET /api/tickets/ENG-912/runs": [
        { status: 200, body: going("running") },
        { status: 200, body: going("running") },
        { status: 200, body: over() },
      ],
    });
    const looks = () => calls.filter((call) => call.url === "/api/tickets/ENG-912/runs").length;
    render(
      <ResourceProvider>
        <Home home={home({ inFlight: [FLIGHT], canStop: true })} now={NOW} />
      </ResourceProvider>,
    );
    expect(screen.getByText("Data under a minute old")).toBeTruthy();
    fireEvent.click(within(inFlight()).getByRole("button", { name: "Stop, ENG-912" }));
    fireEvent.click(within(inFlight()).getByRole("button", { name: "Stop the run on ENG-912" }));
    await settle();
    // Taken: the row says Stopping in the button's place, and Home says it is updating.
    expect(within(inFlight()).queryByRole("button", { name: /Stop/ })).toBeNull();
    expect(within(inFlight()).getAllByRole("status").map((said) => said.textContent)).toEqual([
      "Stop sent. The run on ENG-912 is ending.Dismiss",
      "Stopping",
    ]);
    expect(screen.getByText("Updating")).toBeTruthy();
    expect(looks()).toBe(1);
    await pass(WAIT_FIRST_MS[0]);
    expect(looks()).toBe(2);
    // The run has ended: the wait is over.
    await pass(WAIT_FIRST_MS[1]);
    expect(looks()).toBe(3);
    expect(screen.queryByText("Updating")).toBeNull();
    expect(within(inFlight()).queryByText("Stopping")).toBeNull();
  });

  it("offers Stop again on Home, and says so, when the run is still going three minutes later", async () => {
    signedIn();
    serve({
      [`POST /api/runs/${RUN_ID}/stop`]: { status: 200, body: { ok: true } },
      "GET /api/tickets/ENG-912/runs": { status: 200, body: going("running") },
    });
    render(
      <ResourceProvider>
        <Home home={home({ inFlight: [FLIGHT], canStop: true })} now={NOW} />
      </ResourceProvider>,
    );
    fireEvent.click(within(inFlight()).getByRole("button", { name: "Stop, ENG-912" }));
    fireEvent.click(within(inFlight()).getByRole("button", { name: "Stop the run on ENG-912" }));
    await settle();
    await pass(WAIT_FOR_MS);
    expect(within(inFlight()).getByRole("alert").textContent).toBe(
      "ENG-912: The run is still going, 3 minutes after it was stopped.Dismiss",
    );
    expect(within(inFlight()).getByRole("button", { name: "Stop, ENG-912" })).toBeTruthy();
    expect(within(inFlight()).queryByText("Stopping")).toBeNull();
    expect(screen.queryByText("Updating")).toBeNull();
  });

  it("reads Starting on a ticket's Start button and on its card, and leads to the page that waits", async () => {
    const probe = server();
    let actions!: Actions;
    render(
      <ResourceProvider>
        <Hands take={(_cache, got) => (actions = got)} />
        <SendLink ticketKey="ENG-921" />
        <SendLink ticketKey="ENG-922" />
        <NeedsYou
          gates={[
            gate({ id: "g1", kind: "blocked", ticketKey: "ENG-921", detail: "Stopped at its time limit" }),
            gate({ id: "g2", kind: "blocked", ticketKey: "ENG-922", detail: "Stopped at its time limit" }),
          ]}
          now={NOW}
        />
      </ResourceProvider>,
    );
    const starts = () => screen.getAllByRole("link", { name: /^Send .* to Autopilot$|is starting/ }).map((link) => [link.textContent, link.getAttribute("href")]);
    expect(starts()).toEqual([
      ["Send to Autopilot", "/run/ENG-921?send=1"],
      ["Send to Autopilot", "/run/ENG-922?send=1"],
    ]);
    const cards = () => screen.getAllByRole("listitem").map((card) => within(card).queryByRole("status")?.textContent ?? within(card).getByText("Stopped").textContent);
    expect(cards()).toEqual(["Stopped", "Stopped"]);
    await act(async () =>
      actions.wait({
        about: "ENG-921",
        kind: "run",
        label: "Starting",
        lateWords: "Autopilot has not started the run after 3 minutes.",
        key: "/api/tickets/ENG-921/runs",
        load: probe.load,
        landed: (version: number) => version >= 1,
      }),
    );
    await settle();
    // Only the ticket that was sent says so.
    expect(starts()).toEqual([
      ["Starting", `/run/ENG-921?sent=${NOW}`],
      ["Send to Autopilot", "/run/ENG-922?send=1"],
    ]);
    expect(cards()).toEqual(["Starting", "Stopped"]);
    probe.change();
    await pass(WAIT_FIRST_MS[0]);
    expect(starts()[0]).toEqual(["Send to Autopilot", "/run/ENG-921?send=1"]);
    expect(cards()).toEqual(["Stopped", "Stopped"]);
  });
});

describe("the wait for a sent run, on a ticket that turns out to be held", () => {
  const HELD: HeldWord = {
    blockers: [{ key: "ENG-633", title: "Add the orders tables", url: "https://example.com/linear/ENG-633", waits: "merge" }],
    circle: null,
    turn: null,
    since: new Date(NOW).toISOString(),
  };
  const runs = (held?: HeldWord): TicketRuns => ({
    ticket: { key: "ENG-921", title: "Show a circle's cover picture", url: "https://example.com/linear/ENG-921" },
    current: null,
    earlier: [],
    ...(held ? { held } : {}),
    generatedAt: new Date(NOW).toISOString(),
  });

  it("is over once the ticket's runs, or its page, say it is held: no run is coming", () => {
    const started = runStarts("ENG-921", { known: [] });
    expect(started.landed(runs())).toBe(false);
    expect(started.landed(runs(HELD))).toBe(true);
    const shows = runShows("ENG-921", []);
    const detail = { status: "queued", runs: [] } as unknown as FeatureDetail;
    expect(shows.landed(detail)).toBe(false);
    expect(shows.landed({ ...detail, held: HELD })).toBe(true);
  });

  it("stops reading Starting on every screen once the hold shows, and never says the run is late", async () => {
    signedIn();
    const answers = [runs(), runs(HELD)];
    serve({ "GET /api/tickets/ENG-921/runs": answers.map((body) => ({ status: 200, body })) });
    let actions!: Actions;
    render(
      <ResourceProvider>
        <Hands take={(_cache, got) => (actions = got)} />
        <SendLink ticketKey="ENG-921" />
        <LateWaits about="ENG-921" />
      </ResourceProvider>,
    );
    const start = () => screen.getByRole("link", { name: /^Send .* to Autopilot$|is starting/ }).textContent;
    await act(async () => actions.wait(runStarts("ENG-921", { known: [] })));
    await settle();
    expect(start()).toBe("Starting");
    await pass(WAIT_FIRST_MS[0]);
    expect(start()).toBe("Send to Autopilot");
    await pass(WAIT_FOR_MS);
    expect(screen.queryByText(/has not started/)).toBeNull();
  });
});

describe("the word that a newer build is out", () => {
  function shownWith(served: () => string | null, build = "1a2b3c4") {
    const read = vi.fn(async () => served());
    const reload = vi.fn();
    const view = render(<NewVersion path="/home" build={build} read={read} reload={reload} />);
    const at = (path: string) => view.rerender(<NewVersion path={path} build={build} read={read} reload={reload} />);
    return { read, reload, at };
  }

  it("says nothing while the build served is the one that runs", async () => {
    const { read, reload } = shownWith(() => "1a2b3c4");
    await pass(VERSION_EVERY_MS);
    expect(read).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("status")).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  });

  it("offers a reload once another build is served, and never reloads by itself", async () => {
    let served = "1a2b3c4";
    const { read, reload } = shownWith(() => served);
    await pass(VERSION_EVERY_MS);
    served = "9f8e7d6";
    await pass(VERSION_EVERY_MS);
    expect(screen.getByRole("status").textContent).toBe(
      "A newer Autopilot is out. Reload to use it. Anything typed here and not sent is lost by a reload.Reload",
    );
    expect(reload).not.toHaveBeenCalled();
    // Once it is known, it is not asked again.
    const asked = read.mock.calls.length;
    await pass(3 * VERSION_EVERY_MS);
    expect(read).toHaveBeenCalledTimes(asked);
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("asks when the page changes and when the tab is looked at again, but not more than once a minute", async () => {
    const { read, at } = shownWith(() => "1a2b3c4");
    // A page that was only now loaded is the build that is served.
    await act(async () => at("/development"));
    await settle();
    expect(read).not.toHaveBeenCalled();
    await pass(VERSION_GAP_MS);
    await act(async () => at("/home"));
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => at("/development"));
    await tab("hidden");
    await pass(VERSION_GAP_MS + VERSION_EVERY_MS);
    // Nothing is asked in the background.
    expect(read).toHaveBeenCalledTimes(1);
    await tab("visible");
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("asks nothing for a build made by hand, and says nothing when the answer cannot be read", async () => {
    const hand = shownWith(() => "9f8e7d6", "dev");
    await pass(2 * VERSION_EVERY_MS);
    expect(hand.read).not.toHaveBeenCalled();
    cleanup();
    const unread = shownWith(() => null);
    await pass(2 * VERSION_EVERY_MS);
    expect(unread.read).toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
  });
});
