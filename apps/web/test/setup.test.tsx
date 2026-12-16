// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SetupProgress } from "@autopilot/core/screens";
import { App } from "../src/App";
import { arrive, browser } from "../src/api/client";
import type { ConnectorField, ConnectorFieldKey, ConnectorsConfigData } from "../src/api/types";
import { HANDOFF, SECRET, SESSION, TOKEN, ago, awaySigningIn, resetBrowser, serve, signedIn } from "./support";
import type { Route } from "./support";

/**
 * First-run setup, in the browser: the sign-in screen of a new install sends it on to /setup, the
 * code comes first, and the list is ticked as the server says each step is done. GitHub and the
 * server are stand-ins; the code and every value are made up.
 */

const CODE = "7K4M9QWX2RTB";
const CODE_KEY = "autopilot.setup-code";

const NOTHING: SetupProgress = { address: null, github: null, admin: null, linear: false, claude: false, codex: false, done: false };
const APP = { name: "Autopilot k3x9q2", owner: "example-org", installUrl: "https://example.com/github/apps/autopilot-k3x9q2/installations/new", repositories: 2 };
const MADE: SetupProgress = { ...NOTHING, address: "https://autopilot.example.com", github: APP };
const SIGNED: SetupProgress = { ...MADE, admin: SESSION.login };

function field(key: ConnectorFieldKey, state: ConnectorField["state"] = "not-set"): ConnectorField {
  return { key, state, value: null, last4: null, changedBy: null, changedAt: null, checked: null, proof: null, outsideAt: null, canPutBack: false, canSave: true };
}

const CONFIG: ConnectorsConfigData = {
  fields: (["linear-api-key", "linear-webhook-secret", "linear-team", "github-app", "github-client-secret", "claude-token", "codex-key", "openai-admin-key"] as const).map((key) =>
    field(key, key.startsWith("github") ? "set" : "not-set"),
  ),
  webhook: null,
  test: null,
  history: [],
  aws: { region: null, cluster: null, taskDefinition: null, readonlyRole: null, bucket: null },
  generatedAt: ago(0),
};

const OPEN: Route = { status: 200, body: { setup: "open" } };

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

function open(address: string, routes: Record<string, Route>) {
  window.history.replaceState(null, "", address);
  const calls = serve({ "GET /api/setup": OPEN, "GET /api/session": { status: 200, body: SESSION }, ...routes });
  render(<App arrival={arrive()} />);
  return calls;
}

const sent = (calls: { method: string; url: string; body: string | null }[], url: string) =>
  calls.filter((call) => call.url === url).map((call) => JSON.parse(call.body ?? "null") as Record<string, unknown>);

const step = (name: string) => screen.getByRole("listitem", { name: new RegExp(`^${name}`) });

describe("a new install", () => {
  it("opens on setup, not on sign-in, and asks for the code first", async () => {
    const calls = open("/", {});
    await screen.findByRole("heading", { name: "Set up Autopilot" });
    expect(window.location.pathname).toBe("/setup");
    expect(screen.getByLabelText(/Setup code/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Sign in/ })).toBeNull();
    // Asked without a session: there is none yet.
    expect(calls.filter((call) => call.url === "/api/setup").every((call) => call.authorization === null)).toBe(true);
  });

  it("leaves an install that is set up on its sign-in screen, and sends /setup on to Home", async () => {
    open("/", { "GET /api/setup": { status: 200, body: { setup: "closed" } } });
    await screen.findByRole("button", { name: "Sign in with GitHub" });
    expect(window.location.pathname).toBe("/");
    cleanup();
    window.localStorage.setItem(CODE_KEY, CODE);
    open("/setup", { "GET /api/setup": { status: 200, body: { setup: "closed" } } });
    await screen.findByRole("button", { name: "Sign in with GitHub" });
    expect(window.location.pathname).toBe("/");
    expect(window.localStorage.getItem(CODE_KEY)).toBeNull();
  });

  it("treats a server from before setup as set up", async () => {
    open("/setup", { "GET /api/setup": { status: 404 } });
    await screen.findByRole("button", { name: "Sign in with GitHub" });
    expect(window.location.pathname).toBe("/");
  });

  it("turns a wrong code away, and keeps the right one however it was typed", async () => {
    const calls = open("/setup", {
      "POST /api/setup/state": (call) =>
        JSON.parse(call.body ?? "{}").code === CODE ? { status: 200, body: NOTHING } : { status: 403, body: { error: "wrong code" } },
    });
    const input = await screen.findByLabelText(/Setup code/);
    fireEvent.change(input, { target: { value: "too short" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect((await screen.findByRole("alert")).textContent).toContain("12 letters and digits");
    fireEvent.change(input, { target: { value: "AAAA-BBBB-CCCC" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("That is not the setup code"));
    expect(window.localStorage.getItem(CODE_KEY)).toBeNull();
    fireEvent.change(input, { target: { value: "7k4m 9qwx 2rtb" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByRole("button", { name: "Create the GitHub App" });
    expect(window.localStorage.getItem(CODE_KEY)).toBe(CODE);
    expect(sent(calls, "/api/setup/state").map((body) => body.code)).toEqual(["AAAABBBBCCCC", CODE]);
  });
});

describe("the checklist", () => {
  it("fills the address in from the page, and sends GitHub the manifest the server made", async () => {
    window.localStorage.setItem(CODE_KEY, CODE);
    const posted = vi.spyOn(browser, "post").mockImplementation(() => {});
    const form = { action: "https://github.com/organizations/example-org/settings/apps/new?state=s1", manifest: '{"name":"Autopilot abc234"}' };
    const calls = open("/setup", { "POST /api/setup/state": { status: 200, body: NOTHING }, "POST /api/setup/github/start": { status: 200, body: form } });
    await screen.findByRole("button", { name: "Create the GitHub App" });
    expect(within(step("Address")).getByRole("textbox")).toHaveProperty("value", window.location.origin);
    expect(step("Address").getAttribute("data-state")).toBe("done");
    expect(step("GitHub App").getAttribute("data-state")).toBe("next");
    for (const later of ["Sign in", "Linear", "Claude", "Codex", "Finish"]) expect(step(later).getAttribute("data-state")).toBe("waiting");
    fireEvent.change(screen.getByPlaceholderText("example-org"), { target: { value: " example-org " } });
    fireEvent.click(screen.getByRole("button", { name: "Create the GitHub App" }));
    await waitFor(() => expect(posted).toHaveBeenCalledTimes(1));
    expect(posted.mock.calls[0]).toEqual([form.action, { manifest: form.manifest }]);
    expect(sent(calls, "/api/setup/github/start")).toEqual([{ code: CODE, address: window.location.origin, org: "example-org", api: null }]);
  });

  it("asks who owns the App, an organization by default, and holds Create until its name is given", async () => {
    window.localStorage.setItem(CODE_KEY, CODE);
    const posted = vi.spyOn(browser, "post").mockImplementation(() => {});
    const calls = open("/setup", { "POST /api/setup/state": { status: 200, body: NOTHING } });
    const create = await screen.findByRole("button", { name: "Create the GitHub App" });
    const owner = within(step("GitHub App")).getByRole("group", { name: "Who owns the App" });
    expect(within(owner).getByRole("radio", { name: "An organization" })).toHaveProperty("checked", true);
    expect(within(owner).getByRole("radio", { name: "My own account" })).toHaveProperty("checked", false);
    const name = within(owner).getByRole("textbox", { name: "Organization name" });
    expect(name).toHaveProperty("required", true);
    expect(create).toHaveProperty("disabled", true);
    fireEvent.change(name, { target: { value: "   " } });
    expect(create).toHaveProperty("disabled", true);
    fireEvent.click(create);
    fireEvent.change(name, { target: { value: "example-org" } });
    expect(create).toHaveProperty("disabled", false);
    fireEvent.change(name, { target: { value: "" } });
    expect(create).toHaveProperty("disabled", true);
    expect(sent(calls, "/api/setup/github/start")).toEqual([]);
    expect(posted).not.toHaveBeenCalled();
  });

  it("makes the App under the person's own account when that is chosen, saying what it means", async () => {
    window.localStorage.setItem(CODE_KEY, CODE);
    const posted = vi.spyOn(browser, "post").mockImplementation(() => {});
    const form = { action: "https://github.com/settings/apps/new?state=s2", manifest: '{"name":"Autopilot abc234"}' };
    const calls = open("/setup", { "POST /api/setup/state": { status: 200, body: NOTHING }, "POST /api/setup/github/start": { status: 200, body: form } });
    const create = await screen.findByRole("button", { name: "Create the GitHub App" });
    const owner = within(step("GitHub App")).getByRole("group", { name: "Who owns the App" });
    // A name typed before the choice changed is not sent.
    fireEvent.change(within(owner).getByRole("textbox", { name: "Organization name" }), { target: { value: "example-org" } });
    const mine = within(owner).getByRole("radio", { name: "My own account" });
    fireEvent.click(mine);
    expect(mine).toHaveProperty("checked", true);
    expect(within(owner).getByRole("textbox", { name: "Organization name" })).toHaveProperty("disabled", true);
    expect(mine.getAttribute("aria-describedby")).toBeTruthy();
    expect(document.getElementById(mine.getAttribute("aria-describedby")!)?.textContent).toBe(
      "The App can then be installed only on your own repositories, not on an organization's.",
    );
    expect(create).toHaveProperty("disabled", false);
    fireEvent.click(create);
    await waitFor(() => expect(posted).toHaveBeenCalledTimes(1));
    expect(sent(calls, "/api/setup/github/start")).toEqual([{ code: CODE, address: window.location.origin, org: null, api: null }]);
  });

  it("says a person's App reaches only that person's repositories, and says nothing of an organization's", async () => {
    window.localStorage.setItem(CODE_KEY, CODE);
    const personal: SetupProgress = { ...MADE, github: { ...APP, owner: "sample-person", organization: false } };
    open("/setup", { "POST /api/setup/state": { status: 200, body: personal } });
    await screen.findByText("Autopilot k3x9q2, under sample-person");
    expect(within(step("GitHub App")).getByText(/^sample-person is a personal account/).textContent).toBe(
      "sample-person is a personal account, so the App can be installed only on its repositories. To use an organization's, start setup again with the organization chosen.",
    );
    cleanup();
    for (const organization of [true, undefined]) {
      open("/setup", { "POST /api/setup/state": { status: 200, body: { ...MADE, github: { ...APP, organization } } } });
      await screen.findByText("Autopilot k3x9q2, under example-org");
      expect(step("GitHub App").textContent).not.toContain("personal account");
      cleanup();
    }
  });

  it("holds GitHub back until the address is one", async () => {
    window.localStorage.setItem(CODE_KEY, CODE);
    open("/setup", { "POST /api/setup/state": { status: 200, body: NOTHING } });
    const address = within(await screen.findByRole("listitem", { name: /^Address/ })).getByRole("textbox");
    fireEvent.change(address, { target: { value: "autopilot.example.com/app" } });
    expect(step("Address").getAttribute("data-state")).toBe("next");
    expect(step("GitHub App").getAttribute("data-state")).toBe("waiting");
    expect(screen.queryByRole("button", { name: "Create the GitHub App" })).toBeNull();
  });

  it("trades what GitHub came back with, once, and takes it out of the address", async () => {
    window.localStorage.setItem(CODE_KEY, CODE);
    const calls = open("/setup/github?code=from-github-1&state=s1", {
      "POST /api/setup/state": { status: 200, body: NOTHING },
      "POST /api/setup/github/finish": { status: 200, body: MADE },
    });
    await screen.findByText("Autopilot k3x9q2, under example-org");
    expect(`${window.location.pathname}${window.location.search}`).toBe("/setup");
    expect(sent(calls, "/api/setup/github/finish")).toEqual([{ code: CODE, githubCode: "from-github-1", state: "s1" }]);
    expect(screen.getByText("Installed on 2 repositories.")).toBeTruthy();
    expect(screen.getByRole("link", { name: /Install the App on your repositories/ }).getAttribute("href")).toBe(APP.installUrl);
    expect(step("Sign in").getAttribute("data-state")).toBe("next");
    expect(screen.getByRole("button", { name: "Sign in with GitHub" })).toBeTruthy();
  });

  it("says why GitHub's answer was not taken", async () => {
    window.localStorage.setItem(CODE_KEY, CODE);
    open("/setup/github?code=from-github-2&state=old", {
      "POST /api/setup/state": { status: 200, body: NOTHING },
      "POST /api/setup/github/finish": { status: 409, body: { error: "github no longer has it" } },
    });
    expect((await screen.findByRole("alert")).textContent).toContain("GitHub no longer has that App's details");
    expect(window.location.pathname).toBe("/setup");
  });

  it("sends the code along when signing in, which makes the person the first admin", async () => {
    window.localStorage.setItem(CODE_KEY, CODE);
    awaySigningIn();
    const calls = open(`/setup#handoff=${HANDOFF}`, {
      "POST /auth/session": { status: 200, body: { token: TOKEN, session: SESSION } },
      // Read once the session is open, as the server has recorded who holds the code by then.
      "POST /api/setup/state": (call) => (call.storedToken === TOKEN ? { status: 200, body: SIGNED } : { status: 200, body: MADE }),
      "GET /api/settings/connectors/config": { status: 200, body: CONFIG },
    });
    await screen.findByText(`Signed in as ${SESSION.login}, the first admin`);
    expect(sent(calls, "/auth/session")).toEqual([{ handoff: HANDOFF, secret: SECRET, setup: CODE }]);
    expect(window.location.pathname).toBe("/setup");
    // Linear is next, with Settings' own form; the optional fields stay in Settings.
    expect(step("Linear").getAttribute("data-state")).toBe("next");
    const linear = await within(step("Linear")).findByRole("region");
    expect(within(linear).getByRole("group", { name: "API key" })).toBeTruthy();
    const team = within(linear).getByRole("group", { name: "Team" });
    expect(within(team).getByRole("button", { name: "Choose" })).toBeTruthy();
    // Linear's webhook is optional, as polling covers an install without it: Settings has its secret.
    expect(within(linear).queryByRole("group", { name: "Webhook signing secret" })).toBeNull();
    expect(screen.queryByText(/OpenAI admin key/)).toBeNull();
    expect(linear.textContent).toContain("Values are kept encrypted and never shown again.");
    expect(document.body.textContent).not.toMatch(/AWS|Secrets Manager/);
  });

  it("sends no setup code with a sign-in when none is kept", async () => {
    awaySigningIn();
    const calls = open(`/#handoff=${HANDOFF}`, {
      "GET /api/setup": { status: 200, body: { setup: "closed" } },
      "POST /auth/session": { status: 200, body: { token: TOKEN, session: SESSION } },
    });
    await waitFor(() => expect(sent(calls, "/auth/session")).toHaveLength(1));
    expect(sent(calls, "/auth/session")[0]).toEqual({ handoff: HANDOFF, secret: SECRET });
  });

  it("finishes with the session, forgets the code, and goes to Home", async () => {
    window.localStorage.setItem(CODE_KEY, CODE);
    signedIn();
    const ready: SetupProgress = { ...SIGNED, linear: true, claude: true };
    const calls = open("/setup", {
      "POST /api/setup/state": { status: 200, body: ready },
      "POST /api/setup/finish": { status: 200, body: { ...ready, done: true } },
      "GET /api/settings/connectors/config": { status: 200, body: CONFIG },
    });
    const finish = await screen.findByRole("button", { name: "Finish setup" });
    // Codex is optional: Finish is open without it.
    expect(step("Codex").getAttribute("data-state")).toBe("next");
    fireEvent.click(finish);
    await screen.findByRole("heading", { name: "Autopilot is set up" });
    const finished = calls.find((call) => call.url === "/api/setup/finish")!;
    expect(finished.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(finished.body ?? "{}")).toEqual({ code: CODE });
    expect(window.localStorage.getItem(CODE_KEY)).toBeNull();
    expect(step("Codex").getAttribute("data-state")).toBe("waiting");
    fireEvent.click(screen.getByRole("link", { name: "Go to Home" }));
    expect(window.location.pathname).toBe("/");
  });

  it("goes back to the code when the server no longer knows it", async () => {
    window.localStorage.setItem(CODE_KEY, CODE);
    open("/setup", { "POST /api/setup/state": { status: 403, body: { error: "wrong code" } } });
    expect((await screen.findByRole("alert")).textContent).toContain("That is not the setup code");
    expect(screen.getByLabelText(/Setup code/)).toBeTruthy();
    expect(window.localStorage.getItem(CODE_KEY)).toBeNull();
  });
});
