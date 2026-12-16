// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError, apiGet, apiPost, getShell, sendTicket, setPaused } from "../src/api/client";
import { ResourceProvider, useResource } from "../src/api/resource";
import { Card } from "../src/components/Card";
import { CodeBlock } from "../src/components/CodeBlock";
import { DataAge, ageText } from "../src/components/DataAge";
import { Meter } from "../src/components/Meter";
import { PhaseBar } from "../src/components/PhaseBar";
import { Tabs } from "../src/components/Tabs";
import { matchRoute, pathTo } from "../src/lib/router";
import { PATHS, ROUTES, routeFor } from "../src/routes";
import { NOW, resetBrowser, serve, shellData, signedIn } from "./support";

/**
 * What every screen shares: the data hook, the client's calls, the shared parts and the
 * route table. The screens' own tests are in files of their own.
 */

afterEach(() => {
  cleanup();
  resetBrowser();
});

const isList = (body: unknown): body is string[] => Array.isArray(body);

describe("a screen's calls", () => {
  it("reads an answer of the right outline, with the token as a bearer header", async () => {
    signedIn();
    const calls = serve({ "GET /api/things": { status: 200, body: ["a", "b"] } });
    expect(await apiGet("/api/things", isList)).toEqual(["a", "b"]);
    expect(calls[0]?.authorization).toMatch(/^Bearer /);
  });

  it("says what failed in words: the service that was down, the screen's own refusal, the rest", async () => {
    signedIn();
    serve({
      "GET /api/down": { status: 502, body: { error: "upstream", connector: "GitHub" } },
      "GET /api/odd": { status: 200, body: { not: "a list" } },
      "GET /api/gone": { status: 404, body: { error: "no such ticket" } },
      "POST /api/act": { status: 409, body: { error: "the thing is busy" } },
      "POST /api/paused": { status: 409, body: { error: "Autopilot is paused" } },
      "POST /api/proto": { status: 409, body: { error: "constructor" } },
    });
    await expect(apiGet("/api/down", isList)).rejects.toThrow("GitHub could not be reached.");
    await expect(apiGet("/api/odd", isList)).rejects.toThrow("The server's answer could not be read.");
    const gone = { "no such ticket": "Linear has no such ticket." };
    await expect(apiGet("/api/gone", isList, undefined, gone)).rejects.toThrow("Linear has no such ticket.");
    await expect(apiGet("/api/gone", isList)).rejects.toThrow("The server answered with an error (404).");
    await expect(apiPost("/api/act", {}, isList, { "the thing is busy": "It is busy." })).rejects.toThrow(
      "It is busy.",
    );
    await expect(apiPost("/api/act", {}, isList)).rejects.toThrow("The server answered with an error (409).");
    await expect(apiPost("/api/paused", {}, isList)).rejects.toThrow("Autopilot is paused.");
    // A word that every object has is no refusal the screen knows.
    await expect(apiPost("/api/proto", {}, isList)).rejects.toThrow("(409)");
  });

  it("says what a service did when the server tells it: a refusal or a slow answer is not an outage", async () => {
    signedIn();
    serve({
      "GET /api/refused": { status: 502, body: { error: "upstream", connector: "GitHub", answered: 403 } },
      "GET /api/unsigned": { status: 502, body: { error: "upstream", connector: "Linear", answered: 401 } },
      "GET /api/failed": { status: 502, body: { error: "upstream", connector: "GitHub", answered: 503 } },
      "GET /api/slow": { status: 502, body: { error: "upstream", connector: "GitHub", timedOut: true } },
      "GET /api/odd": { status: 502, body: { error: "upstream", connector: "GitHub", answered: "403", timedOut: "yes" } },
    });
    await expect(apiGet("/api/refused", isList)).rejects.toThrow("GitHub refused the request (403).");
    await expect(apiGet("/api/unsigned", isList)).rejects.toThrow("Linear refused the request (401).");
    await expect(apiGet("/api/failed", isList)).rejects.toThrow("GitHub answered with an error (503).");
    await expect(apiGet("/api/slow", isList)).rejects.toThrow("GitHub did not answer in time.");
    // What is not a status or a plain yes says nothing: the service could not be reached.
    await expect(apiGet("/api/odd", isList)).rejects.toThrow("GitHub could not be reached.");
    await expect(apiGet("/api/refused", isList)).rejects.toMatchObject({ status: 502 });
  });

  it("sends a POST's body as JSON", async () => {
    signedIn();
    const calls = serve({ "POST /api/pause": { status: 200, body: { paused: true } } });
    expect(await setPaused(true)).toEqual({ paused: true });
    expect(calls[0]?.body).toBe(JSON.stringify({ paused: true }));
  });

  it("says why Autopilot cannot be paused, and why a ticket cannot be sent while it is", async () => {
    signedIn();
    serve({
      "POST /api/pause": { status: 409, body: { error: "Autopilot has no bucket to keep the setting in yet" } },
      "POST /api/send": [
        { status: 409, body: { error: "Autopilot is paused" } },
        { status: 409, body: { error: "busy", running: 3, limit: 3 } },
        { status: 409, body: { error: "the ticket cannot start", reason: "Infrastructure work" } },
        { status: 409, body: { error: "another send of the ticket is under way" } },
      ],
    });
    await expect(setPaused(true)).rejects.toThrow(/cannot be paused yet/);
    await expect(sendTicket("ENG-1")).rejects.toThrow("Autopilot is paused. Resume it to start new work.");
    // Every agent slot taken: the server says so before it labels anything.
    await expect(sendTicket("ENG-1")).rejects.toThrow("Every agent slot is in use. Send it when a run ends.");
    // Not a ticket a session takes, whatever the sheet showed when it opened.
    await expect(sendTicket("ENG-1")).rejects.toThrow(/^Autopilot does not start this ticket/);
    // Another send of the ticket is still putting the label on: not sent yet on its word.
    await expect(sendTicket("ENG-1")).rejects.toThrow("Someone is sending this ticket right now. Try again in a moment.");
  });

  it("reads the frame's data, and refuses an answer of another outline", async () => {
    signedIn();
    serve({ "GET /api/shell": [{ status: 200, body: shellData() }, { status: 200, body: { paused: "no" } }] });
    expect(await getShell()).toEqual(shellData());
    await expect(getShell()).rejects.toBeInstanceOf(ApiError);
  });
});

describe("a region's data", () => {
  const wrapper = ({ children }: { children: ReactNode }) => <ResourceProvider>{children}</ResourceProvider>;

  it("says how old it is, and keeps the last answer when a refresh fails", async () => {
    let count = 0;
    const load = vi.fn(async () => {
      count += 1;
      if (count === 2) throw new ApiError("Linear could not be reached.");
      return count;
    });
    const { result } = renderHook(() => useResource("/api/count", load), { wrapper });
    expect(result.current).toMatchObject({ data: null, at: null, loading: true, error: null });
    await waitFor(() => expect(result.current.data).toBe(1));
    expect(result.current.at).toEqual(expect.any(Number));
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.error).toBe("Linear could not be reached."));
    expect(result.current).toMatchObject({ data: 1, loading: false });
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.data).toBe(3));
    expect(result.current.error).toBeNull();
  });

  it("shares one request between two regions, and shows a fresh answer again without asking", async () => {
    const load = vi.fn(async () => "answer");
    function Two({ show }: { show: boolean }) {
      const a = useResource("/api/same", load);
      const b = useResource("/api/same", load);
      return (
        <p>
          {a.data}/{b.data}
          {show && <Late load={load} />}
        </p>
      );
    }
    function Late({ load: late }: { load: () => Promise<string> }) {
      const c = useResource("/api/same", late);
      return <span data-testid="late">{c.loading ? "loading" : c.data}</span>;
    }
    const view = render(
      <ResourceProvider>
        <Two show={false} />
      </ResourceProvider>,
    );
    expect(await screen.findByText("answer/answer")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
    view.rerender(
      <ResourceProvider>
        <Two show />
      </ResourceProvider>,
    );
    expect(screen.getByTestId("late").textContent).toBe("answer");
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("asks again on its own while the page is looked at, and reads nothing for no key", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(NOW);
    const load = vi.fn(async () => Date.now());
    const { result } = renderHook(() => useResource("/api/clock", load, { refreshMs: 20_000 }), { wrapper });
    await vi.waitFor(() => expect(result.current.data).toBe(NOW));
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));

    const none = vi.fn(async () => 1);
    const idle = renderHook(() => useResource(null, none), { wrapper });
    expect(idle.result.current).toMatchObject({ data: null, loading: false });
    act(() => idle.result.current.reload());
    expect(idle.result.current.loading).toBe(false);
    expect(none).not.toHaveBeenCalled();
  });
});

describe("the shared parts", () => {
  it("says how old data is in words", () => {
    expect(ageText(2_000)).toBe("just now");
    expect(ageText(20_000)).toBe("20 s");
    expect(ageText(3 * 60_000)).toBe("3 min");
    expect(ageText(2 * 3_600_000)).toBe("2 h");
    expect(ageText(4 * 86_400_000)).toBe("4 d");
    render(<DataAge at={NOW - 20_000} now={() => NOW} failed />);
    expect(screen.getByText("Data 20 s old · could not refresh")).toBeTruthy();
    cleanup();
    render(<DataAge at={null} />);
    expect(screen.getByText("Loading")).toBeTruthy();
  });

  it("names the phase a run is in, in words as well as colour", () => {
    render(<PhaseBar phase={3} />);
    const bar = screen.getByRole("list", { name: "Run phases: Implement, 4 of 7" });
    const phases = [...bar.querySelectorAll("li")];
    expect(phases.map((phase) => phase.dataset.state)).toEqual([
      "done",
      "done",
      "done",
      "active",
      "todo",
      "todo",
      "todo",
    ]);
    expect(phases[3]?.getAttribute("aria-current")).toBe("step");
    cleanup();
    render(<PhaseBar phase={6} end="done" />);
    const ended = screen.getByRole("list");
    expect([...ended.querySelectorAll("li")].every((phase) => phase.dataset.state === "done")).toBe(true);
    cleanup();
    // A run stopped while it waited for the checks: CI did not finish, and nothing is under way.
    render(<PhaseBar phase={4} end="stopped" />);
    const stopped = screen.getByRole("list", { name: "Run phases: CI checks, 5 of 7, ended there" });
    const states = [...stopped.querySelectorAll("li")].map((phase) => phase.dataset.state);
    expect(states).toEqual(["done", "done", "done", "done", "stopped", "todo", "todo"]);
    expect(stopped.querySelector("[aria-current]")).toBeNull();
  });

  it("moves between tabs with the arrow keys", () => {
    const picked: string[] = [];
    function Picker() {
      return (
        <Tabs
          label="Development"
          idBase="dev"
          tabs={[
            { key: "features", label: "Features", count: 4 },
            { key: "pulls", label: "Pull requests" },
          ]}
          selected="features"
          onSelect={(key) => picked.push(key)}
        />
      );
    }
    render(<Picker />);
    const features = screen.getByRole("tab", { name: "Features, 4" });
    expect(features.getAttribute("aria-selected")).toBe("true");
    expect(features.getAttribute("aria-controls")).toBe("dev-panel-features");
    fireEvent.keyDown(features, { key: "ArrowRight" });
    fireEvent.keyDown(features, { key: "ArrowLeft" });
    fireEvent.click(screen.getByRole("tab", { name: "Pull requests" }));
    expect(picked).toEqual(["pulls", "pulls", "pulls"]);
  });

  it("shows a meter, a titled region and a command's output as text", () => {
    render(
      <Card title="In flight" end={<span>Data just now</span>}>
        <Meter label="Agent runs" used={1} total={2} />
        <CodeBlock code={"$ npm test\n<b>1 failed</b>"} bad label="Output" />
      </Card>,
    );
    expect(screen.getByRole("region", { name: "In flight" })).toBeTruthy();
    expect(screen.getByRole("meter", { name: "Agent runs" }).getAttribute("aria-valuetext")).toBe("1 of 2");
    // Output is text, never markup.
    expect(screen.getByLabelText("Output").textContent).toBe("$ npm test\n<b>1 failed</b>");
  });

  it("says how many are in use and draws no bar when nothing limits them", () => {
    render(<Meter label="Agent runs" used={3} total={null} />);
    expect(screen.queryByRole("meter")).toBeNull();
    expect(screen.getByText("Agent runs").closest(".meter")?.textContent).toBe("Agent runs3 · no limit");
  });
});

describe("the route table", () => {
  it("reads an address's named parts, decoded, and refuses what no key can be", () => {
    expect(matchRoute("/features/:key", "/features/ENG-310")).toEqual({ key: "ENG-310" });
    expect(matchRoute("/features/:key", "/features/ENG-310/")).toEqual({ key: "ENG-310" });
    expect(matchRoute("/features/:key", "/features/a%2Fb")).toBeNull();
    expect(matchRoute("/features/:key", "/features/..")).toBeNull();
    expect(matchRoute("/features/:key", "/features")).toBeNull();
    expect(matchRoute("/", "/")).toEqual({});
    expect(pathTo(PATHS.run, { ticket: "ENG-616" })).toBe("/run/ENG-616");
    expect(pathTo(PATHS.feature, { key: "a/b" })).toBe("/features/a%2Fb");
  });

  it("has the screens of the brief, each under its sidebar entry", () => {
    expect(ROUTES.map((route) => [route.path, route.under])).toEqual([
      ["/", "home"],
      ["/new", "new"],
      ["/run/:ticket", "development"],
      ["/development", "development"],
      ["/features/:key", "development"],
      ["/runners", "runners"],
      ["/runners/:id", "runners"],
      ["/releases", "releases"],
      ["/environments", "environments"],
      ["/insights", "insights"],
      ["/usage", "usage"],
      ["/security", "security"],
      ["/security/findings/:id", "security"],
      ["/settings", "settings"],
      ["/settings/skills/add", "settings"],
      ["/settings/skills/add/:look", "settings"],
      ["/settings/skills/imported/:name", "settings"],
      ["/settings/skills/imported/:name/newer", "settings"],
    ]);
    expect(Object.values(PATHS).sort()).toEqual(ROUTES.map((route) => route.path).sort());
    expect(routeFor("/")?.route.path).toBe("/");
    for (const route of ROUTES.filter((each) => !each.screen.ready)) {
      expect(routeFor(pathTo(route.path, { ticket: "ENG-1", key: "ENG-1", id: "gh-web-1" }))).toBeNull();
    }
  });
});

describe("the sample server", () => {
  it("answers the frame and hands every other call to the area whose route fits", async () => {
    const { answer } = await import("../src/sample/server");
    expect((await answer("GET", "/api/shell")).status).toBe(200);
    expect((await answer("GET", "/api/home")).status).toBe(200);
    expect((await answer("POST", "/api/pause", { paused: true })).body).toEqual({ paused: true });
    expect((await answer("GET", "/api/shell")).body).toMatchObject({ paused: true });
    await answer("POST", "/api/pause", { paused: false });
    expect((await answer("GET", "/api/nowhere?x=1")).status).toBe(404);
  });
});
