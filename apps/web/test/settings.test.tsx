// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { arrive } from "../src/api/client";
import type { ConnectorsData, McpServer, RunAutoData, RunsAtOnceData, ToolsData } from "../src/api/types";
import { SettingsPage } from "../src/screens/settings/SettingsPage";
import { addPending, stillPending, withPending, PENDING_MS } from "../src/screens/settings/pending";
import { problemWith, requestOf } from "../src/screens/settings/ToolForm";
import { DAY, HOUR, MINUTE, SESSION, homeData, resetBrowser, serve, shellData, signedIn } from "./support";
import type { Reply } from "./support";

const TOKEN = "sntryu_made_up_0123456789abcdef";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

function server(over: Partial<McpServer> = {}): McpServer {
  return {
    id: "tracker",
    name: "Issue tracker",
    url: "https://example.com/mcp/tracker",
    repos: [],
    access: "read",
    hasToken: true,
    test: {
      state: "passed",
      runId: "0f1e2d3c4b5a",
      at: ago(2 * DAY),
      detail: "Connected headless. 2 of 3 tools are marked read-only: Claude may use those.",
      tools: { total: 3, allowed: ["search_issues", "get_issue"] },
    },
    inRuns: true,
    runs: 4,
    changedBy: "sample-admin",
    changedAt: ago(3 * DAY),
    ...over,
  };
}

function tools(over: Partial<ToolsData> = {}): ToolsData {
  return {
    servers: [server()],
    suggested: [
      {
        key: "figma",
        name: "Figma",
        url: "https://example.com/mcp/figma",
        purpose: "designs for UI tickets",
        repos: ["mobile", "web"],
        waiting: 3,
      },
    ],
    repos: [
      { key: "backend", name: "example-backend" },
      { key: "mobile", name: "example-mobile" },
      { key: "web", name: "example-web" },
    ],
    canSave: true,
    canKeepTokens: true,
    max: 20,
    generatedAt: ago(0),
    ...over,
  };
}

function connectors(over: Partial<ConnectorsData> = {}): ConnectorsData {
  return {
    connectors: [
      { key: "linear", state: "connected", detail: "Team ENG · webhook on" },
      { key: "github", state: "attention", detail: "App sample · not installed on example-web" },
      { key: "aws", state: "unknown", detail: "ECS could not be reached" },
      {
        key: "claude",
        state: "connected",
        detail: "Subscription token · last worked on ENG-901",
        seenAt: ago(40 * MINUTE),
        secretChangedAt: ago(12 * DAY),
      },
      { key: "codex", state: "attention", detail: "API key · did not run on ENG-901: no key", secretChangedAt: null },
    ],
    generatedAt: ago(0),
    ...over,
  };
}

function openSettings(routes: Record<string, Reply | Reply[]>, address = "/settings") {
  signedIn();
  window.history.replaceState(null, "", address);
  const calls = serve(routes);
  const view = render(<SettingsPage params={{}} />);
  return { calls, view };
}

const posted = (calls: ReturnType<typeof serve>, url: string) =>
  calls.filter((call) => call.method === "POST" && call.url === url).map((call) => JSON.parse(call.body ?? "null"));

function card(name: string): HTMLElement {
  const heading = screen.getByRole("heading", { level: 3, name });
  const item = heading.closest("li");
  if (item === null) throw new Error(`no card for ${name}`);
  return item;
}

const form = () => screen.getByRole("region", { name: /^(Add an MCP server|Edit .+)$/ });
const field = (name: string) => within(form()).getByLabelText(name) as HTMLInputElement;

describe("Settings", () => {
  it("opens on Agent tools, keeps the tab in the address, and is a screen of the app", async () => {
    signedIn();
    window.history.replaceState(null, "", "/settings");
    serve({
      "GET /api/session": { status: 200, body: SESSION },
      "GET /api/home": { status: 200, body: homeData() },
      "GET /api/shell": { status: 200, body: shellData() },
      "GET /api/settings/tools": { status: 200, body: tools() },
      "GET /api/settings/connectors": { status: 200, body: connectors() },
    });
    render(<App arrival={arrive()} />);
    expect(await screen.findByRole("heading", { level: 1, name: "Settings" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Agent tools" }).getAttribute("aria-selected")).toBe("true");
    expect(await screen.findByRole("heading", { level: 3, name: "Issue tracker" })).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "Connectors" }));
    expect(window.location.search).toBe("?tab=connectors");
    expect(await screen.findByRole("heading", { level: 3, name: "Linear" })).toBeTruthy();
    expect(document.title).toBe("Settings · Autopilot");
  });

  it("opens the tab the address names", async () => {
    openSettings({ "GET /api/settings/connectors": { status: 200, body: connectors() } }, "/settings?tab=connectors");
    expect(screen.getByRole("tab", { name: "Connectors" }).getAttribute("aria-selected")).toBe("true");
    expect(await screen.findByRole("heading", { level: 3, name: "Codex" })).toBeTruthy();
  });
});

describe("Connectors", () => {
  it("shows each connection as it was checked, and when the worker's secret last changed", async () => {
    openSettings({ "GET /api/settings/connectors": { status: 200, body: connectors() } }, "/settings?tab=connectors");
    await screen.findByRole("heading", { level: 3, name: "Linear" });
    expect(card("Linear").textContent).toContain("Connected");
    expect(card("Linear").textContent).toContain("Team ENG · webhook on");
    expect(card("Linear").textContent).toContain("Tickets, readiness, Send, comments");
    expect(card("GitHub").textContent).toContain("Needs attention");
    expect(card("AWS").textContent).toContain("Unknown");
    expect(card("Claude").textContent).toContain("Subscription token · last worked on ENG-901 · 40 min ago");
    expect(card("Claude").textContent).toContain("Worker secret last changed 12 d ago");
    expect(card("Claude").textContent).not.toMatch(/expire/i);
    expect(card("Codex").textContent).toContain("Worker secret last changed: unknown");
    expect(screen.getByText("Data just now")).toBeTruthy();
  });

  it("says when they could not be checked, and keeps the last answer when a refresh fails", async () => {
    openSettings(
      {
        "GET /api/settings/connectors": [
          { status: 200, body: connectors() },
          { status: 500, body: { error: "the connectors could not be checked" } },
        ],
      },
      "/settings?tab=connectors",
    );
    await screen.findByRole("heading", { level: 3, name: "Linear" });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect((await screen.findByRole("alert")).textContent).toContain("The request failed. The server answered with an error (500).");
    expect(card("Linear")).toBeTruthy();
    expect(screen.getByText(/could not refresh/)).toBeTruthy();
    cleanup();

    openSettings({ "GET /api/settings/connectors": "unreachable" }, "/settings?tab=connectors");
    expect((await screen.findByRole("alert")).textContent).toContain(
      "The connectors could not be checked. The server could not be reached.",
    );
  });
});

describe("Agent tools", () => {
  it("shows each server: where it may be used, its access, and its last test", async () => {
    openSettings({
      "GET /api/settings/tools": {
        status: 200,
        body: tools({
          servers: [
            server(),
            server({
              id: "docs",
              name: "Docs search",
              repos: ["web"],
              hasToken: false,
              inRuns: false,
              runs: 0,
              test: {
                state: "failed",
                runId: "a1b2c3d4e5f6",
                at: ago(20 * MINUTE),
                detail: "The server asks for a sign-in (401). A worker has no browser to sign in with: give it a token.",
              },
            }),
            server({ id: "new", name: "Brand new", access: "write", test: null, inRuns: false, runs: null }),
          ],
        }),
      },
    });
    await screen.findByRole("heading", { level: 3, name: "Issue tracker" });
    const tracker = card("Issue tracker");
    expect(tracker.textContent).toContain("Working headless");
    expect(tracker.textContent).toContain("Remote MCP server · example.com · token kept");
    expect(tracker.textContent).toContain("All repos");
    expect(tracker.textContent).toContain("Read-only");
    expect(tracker.textContent).toContain("Tested in a worker task 2 d ago · used in 4 runs");
    expect(tracker.textContent).toContain("Claude may use 2 of 3 tools: the ones marked read-only");
    expect(within(tracker).getByText("search_issues")).toBeTruthy();

    const docs = card("Docs search");
    expect(docs.textContent).toContain("Test failed");
    expect(docs.textContent).toContain("Web");
    expect(docs.textContent).toContain("no token");
    expect(docs.textContent).toContain("give it a token. · tested 20 min ago");

    const fresh = card("Brand new");
    expect(fresh.textContent).toContain("Not tested");
    expect(fresh.textContent).toContain("Read and write");
    expect(within(fresh).getByRole("button", { name: "Test" })).toBeTruthy();

    const figma = card("Figma");
    expect(figma.textContent).toContain("Not connected");
    expect(figma.textContent).toContain("3 open tickets link a design there.");
    expect(figma.textContent).toContain("Mobile");
  });

  it("adds a server, keeps no token on the page, and starts its test in a worker", async () => {
    const saved = server({ id: "sentry", name: "Sentry", url: "https://example.com/mcp/sentry", repos: ["mobile", "web"], test: null, inRuns: false, runs: null, changedAt: ago(0) });
    const { calls, view } = openSettings({
      "GET /api/settings/tools": { status: 200, body: tools() },
      "POST /api/settings/tools": { status: 200, body: { server: saved } },
      "POST /api/settings/tools/sentry/test": { status: 200, body: { runId: "abcdefabcdef" } },
    });
    await screen.findByRole("heading", { level: 3, name: "Issue tracker" });
    fireEvent.change(field("Name"), { target: { value: "Sentry" } });
    fireEvent.change(field("Server URL"), { target: { value: "https://example.com/mcp/sentry" } });
    fireEvent.click(within(form()).getByLabelText(/^Backend/));
    fireEvent.change(field("Token"), { target: { value: TOKEN } });
    fireEvent.click(within(form()).getByRole("button", { name: "Save and test in a worker" }));

    expect((await screen.findByRole("status")).textContent).toBe("Sentry is saved. A worker is testing it now.");
    expect(posted(calls, "/api/settings/tools")).toEqual([
      { name: "Sentry", url: "https://example.com/mcp/sentry", repos: ["mobile", "web"], access: "read", token: TOKEN },
    ]);
    expect(posted(calls, "/api/settings/tools/sentry/test")).toEqual([{}]);
    expect(card("Sentry").textContent).toContain("Testing in a worker");
    expect(field("Name").value).toBe("");
    expect(field("Token").value).toBe("");
    expect(view.container.innerHTML).not.toContain(TOKEN);
  });

  it("says what is missing before it asks the server", async () => {
    const { calls } = openSettings({ "GET /api/settings/tools": { status: 200, body: tools() } });
    await screen.findByRole("heading", { level: 3, name: "Issue tracker" });
    const submit = () => fireEvent.click(within(form()).getByRole("button", { name: "Save and test in a worker" }));
    submit();
    expect(within(form()).getByRole("alert").textContent).toBe("Give the server a name.");
    fireEvent.change(field("Name"), { target: { value: "Sentry" } });
    fireEvent.change(field("Server URL"), { target: { value: "http://example.com/mcp" } });
    submit();
    expect(within(form()).getByRole("alert").textContent).toContain("must start with https://");
    expect(posted(calls, "/api/settings/tools")).toEqual([]);

    expect(problemWith({ name: "A", url: "https://example.com/mcp", repos: [], access: "read", token: "", dropToken: false })).toBe(
      "Choose at least one repository.",
    );
    expect(
      problemWith({ name: "A", url: "https://example.com/mcp", repos: ["web"], access: "read", token: "Bearer x", dropToken: false }),
    ).toContain("without the word Bearer");
  });

  it("asks for every repository by asking for none, and sends a token only when one is given", () => {
    const keys = ["backend", "mobile", "web"] as const;
    const draft = { name: " Sentry ", url: " https://example.com/mcp ", repos: ["web", "backend", "mobile"] as ("backend" | "mobile" | "web")[], access: "write" as const, token: "", dropToken: false };
    expect(requestOf(draft, null, keys)).toEqual({ name: "Sentry", url: "https://example.com/mcp", repos: [], access: "write" });
    expect(requestOf({ ...draft, repos: ["web", "backend"] }, server(), keys)).toEqual({
      id: "tracker",
      name: "Sentry",
      url: "https://example.com/mcp",
      repos: ["backend", "web"],
      access: "write",
    });
    expect(requestOf({ ...draft, dropToken: true, token: "x" }, server(), keys)).toMatchObject({ dropToken: true });
    expect(requestOf({ ...draft, dropToken: true, token: "x" }, server(), keys)).not.toHaveProperty("token");
  });

  it("puts the server's refusal in the person's words", async () => {
    openSettings({
      "GET /api/settings/tools": { status: 200, body: tools() },
      "POST /api/settings/tools": [
        { status: 400, body: { error: "the token must be at least 8 characters" } },
        { status: 409, body: { error: "the token does not fit" } },
        { status: 409, body: { error: "another change to the MCP servers is being saved: try again" } },
        { status: 409, body: { error: "the last change to the tokens cannot be read yet: try again in a moment" } },
        { status: 502, body: { error: "upstream", connector: "AWS" } },
      ],
    });
    await screen.findByRole("heading", { level: 3, name: "Issue tracker" });
    fireEvent.change(field("Name"), { target: { value: "Sentry" } });
    fireEvent.change(field("Server URL"), { target: { value: "https://example.com/mcp/sentry" } });
    fireEvent.change(field("Token"), { target: { value: TOKEN } });
    const submit = () => fireEvent.click(within(form()).getByRole("button", { name: "Save and test in a worker" }));
    submit();
    expect((await within(form()).findByRole("alert")).textContent).toBe("The token must be at least 8 characters long.");
    submit();
    await waitFor(() =>
      expect(within(form()).getByRole("alert").textContent).toBe(
        "The token does not fit beside the others. Remove a server you no longer use.",
      ),
    );
    // A save that failed keeps what was typed, so it can be sent again.
    expect(field("Token").value).toBe(TOKEN);
    submit();
    await waitFor(() =>
      expect(within(form()).getByRole("alert").textContent).toBe(
        "Another change to the MCP servers is being saved. Try again in a moment.",
      ),
    );
    submit();
    await waitFor(() =>
      expect(within(form()).getByRole("alert").textContent).toBe(
        "AWS has not caught up with the last change to the tokens yet. Try again in a moment.",
      ),
    );
    submit();
    await waitFor(() => expect(within(form()).getByRole("alert").textContent).toBe("AWS could not be reached."));
  });

  it("says when whether a token is kept is unknown, and can still forget it", async () => {
    openSettings({
      "GET /api/settings/tools": { status: 200, body: tools({ servers: [server({ hasToken: null })] }) },
    });
    await screen.findByRole("heading", { level: 3, name: "Issue tracker" });
    expect(card("Issue tracker").textContent).toContain(
      "Remote MCP server · example.com · token unknown: the secret could not be read",
    );
    fireEvent.click(within(card("Issue tracker")).getByRole("button", { name: "Edit" }));
    expect(field("Token").placeholder).toBe("Leave empty to keep any kept token");
    expect(form().textContent).toContain("Whether a token is kept is unknown: the secret could not be read.");
    expect(within(form()).getByLabelText("Forget any kept token")).toBeTruthy();
  });

  it("tests a server again, and says why a test did not start", async () => {
    const { calls } = openSettings({
      "GET /api/settings/tools": { status: 200, body: tools() },
      "POST /api/settings/tools/tracker/test": [
        { status: 409, body: { error: "every agent slot is in use" } },
        { status: 200, body: { runId: "abcdefabcdef" } },
      ],
    });
    await screen.findByRole("heading", { level: 3, name: "Issue tracker" });
    fireEvent.click(within(card("Issue tracker")).getByRole("button", { name: "Test again" }));
    expect((await within(card("Issue tracker")).findByRole("alert")).textContent).toBe(
      "The test did not start. Every agent slot is in use. Test again when a run ends.",
    );
    fireEvent.click(within(card("Issue tracker")).getByRole("button", { name: "Test again" }));
    await waitFor(() => expect(card("Issue tracker").textContent).toContain("Testing in a worker"));
    expect(within(card("Issue tracker")).getByRole("button", { name: "Testing" }).hasAttribute("disabled")).toBe(true);
    expect(posted(calls, "/api/settings/tools/tracker/test")).toHaveLength(2);
  });

  it("removes a server only once it is confirmed", async () => {
    const { calls } = openSettings({
      "GET /api/settings/tools": [{ status: 200, body: tools() }, { status: 200, body: tools({ servers: [] }) }],
      "POST /api/settings/tools/tracker/remove": { status: 200, body: { removed: "tracker" } },
    });
    await screen.findByRole("heading", { level: 3, name: "Issue tracker" });
    fireEvent.click(within(card("Issue tracker")).getByRole("button", { name: "Remove" }));
    const asking = within(card("Issue tracker")).getByRole("group", { name: "Remove Issue tracker" });
    expect(asking.textContent).toContain("Remove Issue tracker? Runs stop getting it, and its token is deleted.");
    expect(posted(calls, "/api/settings/tools/tracker/remove")).toEqual([]);
    fireEvent.click(within(asking).getByRole("button", { name: "Keep it" }));
    fireEvent.click(within(card("Issue tracker")).getByRole("button", { name: "Remove" }));
    fireEvent.click(within(card("Issue tracker")).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("heading", { level: 3, name: "Issue tracker" })).toBeNull());
    expect(posted(calls, "/api/settings/tools/tracker/remove")).toEqual([{}]);
  });

  it("changes a server without showing its token, and can forget the token", async () => {
    const { calls } = openSettings({
      "GET /api/settings/tools": { status: 200, body: tools() },
      "POST /api/settings/tools": { status: 200, body: { server: server({ name: "Tracker", changedAt: ago(0) }) } },
      "POST /api/settings/tools/tracker/test": { status: 200, body: { runId: "abcdefabcdef" } },
    });
    await screen.findByRole("heading", { level: 3, name: "Issue tracker" });
    fireEvent.click(within(card("Issue tracker")).getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("heading", { level: 2, name: "Edit Issue tracker" })).toBeTruthy();
    expect(card("Issue tracker").hasAttribute("data-editing")).toBe(true);
    expect(field("Name").value).toBe("Issue tracker");
    expect(field("Server URL").value).toBe("https://example.com/mcp/tracker");
    expect(field("Token").value).toBe("");
    expect(field("Token").placeholder).toBe("Kept. Leave empty to keep it");
    expect((within(form()).getByLabelText(/^Backend/) as HTMLInputElement).checked).toBe(true);

    fireEvent.change(field("Server URL"), { target: { value: "https://elsewhere.example.com/mcp" } });
    expect(form().textContent).toContain("A new host does not get the kept token");
    fireEvent.change(field("Server URL"), { target: { value: "https://example.com/mcp/tracker" } });
    fireEvent.click(within(form()).getByLabelText("Forget the kept token"));
    expect(field("Token").disabled).toBe(true);
    fireEvent.change(field("Name"), { target: { value: "Tracker" } });
    fireEvent.click(within(form()).getByRole("button", { name: "Save and test in a worker" }));
    await screen.findByRole("status");
    expect(posted(calls, "/api/settings/tools")).toEqual([
      { id: "tracker", name: "Tracker", url: "https://example.com/mcp/tracker", repos: [], access: "read", dropToken: true },
    ]);
    expect(screen.getByRole("heading", { level: 2, name: "Add an MCP server" })).toBeTruthy();
  });

  it("starts Figma from the suggestion, with the cursor in the token", async () => {
    openSettings({ "GET /api/settings/tools": { status: 200, body: tools() } });
    await screen.findByRole("heading", { level: 3, name: "Figma" });
    fireEvent.click(within(card("Figma")).getByRole("button", { name: "Connect" }));
    expect(field("Name").value).toBe("Figma");
    expect(field("Server URL").value).toBe("https://example.com/mcp/figma");
    expect((within(form()).getByLabelText(/^Backend/) as HTMLInputElement).checked).toBe(false);
    expect((within(form()).getByLabelText(/^Mobile/) as HTMLInputElement).checked).toBe(true);
    expect(document.activeElement).toBe(field("Token"));
  });

  it("connects Figma through its API, with a personal access token", async () => {
    const suggestion = { ...tools().suggested[0]!, url: "https://api.figma.com/" };
    openSettings({ "GET /api/settings/tools": { status: 200, body: tools({ suggested: [suggestion] }) } });
    await screen.findByRole("heading", { level: 3, name: "Figma" });
    expect(card("Figma").textContent).toContain("Figma API · designs for UI tickets");
    expect(card("Issue tracker").textContent).toContain("Remote MCP server · example.com");
    fireEvent.click(within(card("Figma")).getByRole("button", { name: "Connect" }));
    expect(field("Server URL").value).toBe("https://api.figma.com/");
    expect(form().textContent).toContain("A Figma personal access token with File content read-only. Make one in Figma under Settings, Security.");
    cleanup();

    const figma = server({ id: "figma", name: "Figma", url: "https://api.figma.com/" });
    openSettings({ "GET /api/settings/tools": { status: 200, body: tools({ servers: [figma], suggested: [] }) } });
    await screen.findByRole("heading", { level: 3, name: "Figma" });
    expect(card("Figma").textContent).toContain("Figma API · api.figma.com");
  });

  it("says what cannot be done yet without a bucket or a secret", async () => {
    openSettings({ "GET /api/settings/tools": { status: 200, body: tools({ canSave: false, canKeepTokens: false }) } });
    await screen.findByRole("heading", { level: 3, name: "Issue tracker" });
    expect(screen.getByText("MCP servers cannot be saved yet: Autopilot has no bucket to keep them in.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add MCP server" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save and test in a worker" })).toBeNull();
    cleanup();

    openSettings({ "GET /api/settings/tools": { status: 200, body: tools({ canKeepTokens: false }) } });
    await screen.findByRole("heading", { level: 3, name: "Issue tracker" });
    expect(field("Token").disabled).toBe(true);
    expect(form().textContent).toContain("Tokens cannot be kept yet");
  });

  it("names AWS when the servers cannot be read", async () => {
    openSettings({ "GET /api/settings/tools": { status: 502, body: { error: "upstream", connector: "AWS" } } });
    expect((await screen.findByRole("alert")).textContent).toContain("The MCP servers could not be read. AWS could not be reached.");
  });

  it("asks again every few seconds while a worker is testing, and not otherwise", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const running = server({ test: { state: "running", runId: "abcdefabcdef", at: ago(0), detail: "" } });
    const { calls } = openSettings({
      "GET /api/settings/tools": [
        { status: 200, body: tools({ servers: [running] }) },
        { status: 200, body: tools() },
      ],
    });
    const asked = () => calls.filter((call) => call.url === "/api/settings/tools").length;
    await act(async () => {});
    expect(card("Issue tracker").textContent).toContain("Testing in a worker");
    await act(async () => vi.advanceTimersByTime(5_000));
    expect(asked()).toBe(2);
    expect(card("Issue tracker").textContent).toContain("Working headless");
    await act(async () => vi.advanceTimersByTime(30_000));
    expect(asked()).toBe(2);
  });
});

const AUTO = "/api/settings/run-auto";
const OFF = { on: false, changedBy: null, changedAt: null };
const switches = (over: Partial<RunAutoData> = {}): RunAutoData => ({
  approvePlans: OFF,
  takeRecommended: OFF,
  autoMerge: OFF,
  canSave: true,
  generatedAt: ago(0),
  ...over,
});

describe("Runs", () => {
  const RUNS = "/api/settings/runs-at-once";
  const runs = (over: Partial<RunsAtOnceData> = {}): RunsAtOnceData => ({
    limit: null,
    changedBy: null,
    changedAt: null,
    canSave: true,
    generatedAt: ago(0),
    ...over,
  });
  const count = () => screen.getByRole("spinbutton", { name: "Most runs at once" }) as HTMLInputElement;
  const saveButton = () => screen.getByRole("button", { name: /^(Save|Saving)$/ });
  async function openRuns(routes: Record<string, Reply | Reply[]>) {
    const opened = openSettings({ [`GET ${AUTO}`]: { status: 200, body: switches() }, ...routes }, "/settings?tab=runs");
    await screen.findByRole("heading", { level: 2, name: "Runs at once" });
    return opened;
  }

  it("opens from the address, with no limit until a person sets one", async () => {
    await openRuns({ [`GET ${RUNS}`]: { status: 200, body: runs() } });
    expect(screen.getByRole("tab", { name: "Runs" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("radio", { name: /No limit/ })).toHaveProperty("checked", true);
    expect(count().disabled).toBe(true);
    // Nothing to save until something changes.
    expect(saveButton()).toHaveProperty("disabled", true);
    expect(screen.getByText(/^Nobody has changed it, so there is no limit\./)).toBeTruthy();
  });

  it("shows the limit as kept, and who set it when", async () => {
    await openRuns({ [`GET ${RUNS}`]: { status: 200, body: runs({ limit: 4, changedBy: "sample-admin", changedAt: ago(2 * HOUR) }) } });
    expect(screen.getByRole("radio", { name: "A limit" })).toHaveProperty("checked", true);
    expect(count().value).toBe("4");
    expect(screen.getByText(/^Last changed by sample-admin 2 h ago\./)).toBeTruthy();
  });

  it("sets a limit, and lifts it again", async () => {
    const { calls } = await openRuns({
      [`GET ${RUNS}`]: { status: 200, body: runs() },
      [`POST ${RUNS}`]: [
        { status: 200, body: runs({ limit: 3, changedBy: "sample-admin", changedAt: ago(0) }) },
        { status: 200, body: runs({ limit: null, changedBy: "sample-admin", changedAt: ago(0) }) },
      ],
    });
    fireEvent.click(screen.getByRole("radio", { name: "A limit" }));
    fireEvent.change(count(), { target: { value: "3" } });
    fireEvent.click(saveButton());
    expect((await screen.findByRole("status")).textContent).toBe("Saved. From the next start, at most 3 runs go at once.");
    expect(posted(calls, RUNS)).toEqual([{ limit: 3 }]);
    expect(count().value).toBe("3");
    expect(screen.getByText(/^Last changed by sample-admin just now\./)).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: /No limit/ }));
    // The change is not saved yet, so what was saved is no longer said.
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(saveButton());
    expect((await screen.findByRole("status")).textContent).toBe(
      "Saved. From the next start, nothing limits how many runs go at once.",
    );
    expect(posted(calls, RUNS)).toEqual([{ limit: 3 }, { limit: null }]);
    expect(count().disabled).toBe(true);
  });

  it("says what is wrong with the number before it asks the server", async () => {
    const { calls } = await openRuns({ [`GET ${RUNS}`]: { status: 200, body: runs() } });
    fireEvent.click(screen.getByRole("radio", { name: "A limit" }));
    for (const value of ["", "0", "101", "2.5"]) {
      fireEvent.change(count(), { target: { value } });
      fireEvent.click(saveButton());
      expect(screen.getByRole("alert").textContent, value).toBe("Say a whole number from 1 to 100, or choose No limit.");
    }
    expect(posted(calls, RUNS)).toEqual([]);
  });

  it("puts the server's refusal in the person's words", async () => {
    const replies: [Reply, string][] = [
      [{ status: 502, body: { error: "upstream", connector: "AWS" } }, "AWS could not be reached."],
      [
        { status: 409, body: { error: "Autopilot has no bucket to keep the setting in yet" } },
        "Runs at once cannot be saved yet: Autopilot has no bucket to keep it in.",
      ],
    ];
    for (const [reply, words] of replies) {
      await openRuns({ [`GET ${RUNS}`]: { status: 200, body: runs() }, [`POST ${RUNS}`]: reply });
      fireEvent.click(screen.getByRole("radio", { name: "A limit" }));
      fireEvent.change(count(), { target: { value: "2" } });
      fireEvent.click(saveButton());
      expect((await screen.findByRole("alert")).textContent).toBe(words);
      cleanup();
    }
  });

  it("says it cannot be saved without a bucket, and that nothing limits the runs then", async () => {
    await openRuns({ [`GET ${RUNS}`]: { status: 200, body: runs({ canSave: false }) } });
    expect(screen.getByRole("alert").textContent).toBe(
      "Runs at once cannot be saved yet: Autopilot has no bucket to keep it in. Nothing limits the runs.",
    );
    expect(screen.getByRole("group", { name: "How many runs may go at once" })).toHaveProperty("disabled", true);
    expect(saveButton()).toHaveProperty("disabled", true);
  });

  it("names AWS when the setting cannot be read", async () => {
    openSettings(
      { [`GET ${RUNS}`]: { status: 502, body: { error: "upstream", connector: "AWS" } }, [`GET ${AUTO}`]: { status: 200, body: switches() } },
      "/settings?tab=runs",
    );
    expect((await screen.findByRole("alert")).textContent).toContain(
      "How many runs may go at once could not be read. AWS could not be reached.",
    );
  });
});

describe("Runs, answered by Autopilot", () => {
  const RUNS = "/api/settings/runs-at-once";
  const runs: RunsAtOnceData = { limit: null, changedBy: null, changedAt: null, canSave: true, generatedAt: ago(0) };
  const approve = () => screen.getByRole("switch", { name: /^Approve plans automatically/ }) as HTMLInputElement;
  const recommended = () => screen.getByRole("switch", { name: /^Take Claude's recommended answers/ }) as HTMLInputElement;
  const merges = () => screen.getByRole("switch", { name: /^Merge automatically/ }) as HTMLInputElement;
  async function openSwitches(auto: Reply | Reply[], post?: Reply | Reply[]) {
    const opened = openSettings(
      { [`GET ${RUNS}`]: { status: 200, body: runs }, [`GET ${AUTO}`]: auto, ...(post ? { [`POST ${AUTO}`]: post } : {}) },
      "/settings?tab=runs",
    );
    await screen.findByRole("heading", { level: 2, name: "Automatic" });
    return opened;
  }

  it("shows the three switches off by default, each with what it does", async () => {
    await openSwitches({ status: 200, body: switches() });
    expect(approve().checked).toBe(false);
    expect(recommended().checked).toBe(false);
    expect(merges().checked).toBe(false);
    expect(approve().disabled).toBe(false);
    expect(screen.getAllByText("Off by default")).toHaveLength(3);
    expect(screen.getByText(/^A plan is approved as soon as Codex has reviewed it, without waiting for a person\. Codex's last notes go to Claude with the approval\. A plan Codex could not review still waits for you\.$/)).toBeTruthy();
    expect(screen.getByText(/^When Claude asks a question and recommends an answer, Autopilot takes that answer without waiting\. A question with no recommendation still waits for you\.$/)).toBeTruthy();
    expect(
      screen.getByText(
        /^A ticket's pull requests are merged once Codex has approved the code, every check has passed and GitHub's merge rules are met, in the name of the person the run is for\. Only pull requests Codex approves from now on: one already waiting stays for a person\. A failed check, changes Codex asked for, a conflict or a review GitHub still needs wait for you\.$/,
      ),
    ).toBeTruthy();
    expect(screen.queryByText("Merging a pull request always stays with a person.")).toBeNull();
  });

  it("shows Merge automatically off where an older API leaves it out", async () => {
    const { autoMerge: _left, ...older } = switches();
    await openSwitches({ status: 200, body: older });
    expect(merges().checked).toBe(false);
  });

  it("saves Merge automatically the moment it is turned, and says from when", async () => {
    const on = { on: true, changedBy: "sample-admin", changedAt: ago(0) };
    const { calls } = await openSwitches({ status: 200, body: switches() }, [
      { status: 200, body: switches({ autoMerge: on }) },
      { status: 200, body: switches({ autoMerge: { ...on, on: false } }) },
    ]);
    fireEvent.click(merges());
    expect((await screen.findByRole("status")).textContent).toBe("Saved. A pull request Codex approves from now on is merged within a minute once it is ready by every count.");
    expect(posted(calls, AUTO)).toEqual([{ autoMerge: true }]);
    expect(merges().checked).toBe(true);
    expect(approve().checked).toBe(false);
    fireEvent.click(merges());
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Saved. From the next minute, nothing more is merged without a person."));
    expect(posted(calls, AUTO)).toEqual([{ autoMerge: true }, { autoMerge: false }]);
  });

  it("shows a switch as kept, and who turned it when", async () => {
    await openSwitches({
      status: 200,
      body: switches({ takeRecommended: { on: true, changedBy: "sample-admin", changedAt: ago(2 * HOUR) } }),
    });
    expect(recommended().checked).toBe(true);
    expect(approve().checked).toBe(false);
    expect(screen.getByText(/Last changed by sample-admin 2 h ago\.$/)).toBeTruthy();
  });

  it("saves a switch the moment it is turned, one switch at a time", async () => {
    const on = { on: true, changedBy: "sample-admin", changedAt: ago(0) };
    const { calls } = await openSwitches({ status: 200, body: switches() }, [
      { status: 200, body: switches({ approvePlans: on }) },
      { status: 200, body: switches({ approvePlans: { ...on, on: false } }) },
    ]);
    fireEvent.click(approve());
    expect((await screen.findByRole("status")).textContent).toBe(
      "Saved. From the next plan of every run, a plan Codex has reviewed is approved without waiting.",
    );
    expect(posted(calls, AUTO)).toEqual([{ approvePlans: true }]);
    expect(approve().checked).toBe(true);
    expect(recommended().checked).toBe(false);

    fireEvent.click(approve());
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Saved. From the next plan of every run, each plan waits for a person's OK."));
    expect(posted(calls, AUTO)).toEqual([{ approvePlans: true }, { approvePlans: false }]);
    expect(approve().checked).toBe(false);
  });

  it("puts a refusal in the person's words, and leaves the switch as it was", async () => {
    await openSwitches({ status: 200, body: switches() }, { status: 502, body: { error: "upstream", connector: "AWS" } });
    fireEvent.click(recommended());
    expect((await screen.findByRole("alert")).textContent).toBe("AWS could not be reached.");
    expect(recommended().checked).toBe(false);
  });

  it("cannot be turned without a bucket, and then every plan, question and merge waits for a person", async () => {
    await openSwitches({ status: 200, body: switches({ canSave: false }) });
    expect(approve().disabled).toBe(true);
    expect(recommended().disabled).toBe(true);
    expect(merges().disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toBe(
      "The switches cannot be saved yet: Autopilot has no bucket to keep them in. Every plan, question and merge waits for a person.",
    );
  });

  it("names AWS when the switches cannot be read, and says nothing changes for a run", async () => {
    await openSwitches({ status: 502, body: { error: "upstream", connector: "AWS" } });
    expect((await screen.findByText(/^The switches could not be read\./)).textContent).toContain("AWS could not be reached.");
    expect(screen.queryByRole("switch")).toBeNull();
  });
});

describe("what was just done to a server", () => {
  const base = [server()];

  it("is shown over the list until the list shows it too", () => {
    const saved = server({ name: "Renamed", changedAt: new Date(Date.now() + 1000).toISOString() });
    let changes = addPending([], { kind: "saved", server: saved, at: Date.now() });
    expect(withPending(base, changes).map((one) => one.name)).toEqual(["Renamed"]);
    // A list read before the save does not undo it on screen.
    expect(stillPending(changes, base, Date.now())).toHaveLength(1);
    expect(stillPending(changes, [saved], Date.now())).toEqual([]);
    // Nor is it kept for ever.
    expect(stillPending(changes, base, Date.now() + PENDING_MS)).toEqual([]);

    changes = addPending(changes, { kind: "removed", id: "tracker", at: Date.now() });
    expect(changes.map((one) => one.kind)).toEqual(["removed"]);
    expect(withPending(base, changes)).toEqual([]);
  });

  it("shows a test running until the list knows that test", () => {
    const changes = addPending([], { kind: "testing", id: "tracker", runId: "abcdefabcdef", at: Date.now() - HOUR });
    expect(withPending(base, changes)[0]?.test?.state).toBe("running");
    const known = server({ test: { state: "failed", runId: "abcdefabcdef", at: ago(0), detail: "No." } });
    expect(stillPending(changes, [known], Date.now() - HOUR)).toEqual([]);
  });
});
