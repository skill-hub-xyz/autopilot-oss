// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { GITHUB_DISCONNECT_PATH } from "@autopilot/core/screens";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { browser } from "../src/api/client";
import { ResourceProvider } from "../src/api/resource";
import { SignedInProvider } from "../src/api/signed-in";
import type { AccountData, PersonGitHub, Session, TeamPerson } from "../src/api/types";
import { SettingsPage } from "../src/screens/settings/SettingsPage";
import { isPersonGitHub } from "../src/screens/settings/team-api";
import { HOUR, MINUTE, resetBrowser, serve, signedIn } from "./support";
import type { Reply } from "./support";

/**
 * Settings, Your account: "Autopilot acts as you on GitHub". Connected, it says as whom, since
 * when, and when GitHub last answered as them, and offers Disconnect; not connected, one line and
 * Sign in again, which is the normal sign-in.
 */

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  cleanup();
  resetBrowser();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const ME: TeamPerson = { id: 2, login: "sample-dev", name: "Sample Dev", avatarUrl: null, role: "member", setAtInstall: false, linear: null, lastSignedInAt: ago(HOUR) };
const MEMBER: Session = { login: "sample-dev", name: "Sample Dev", avatarUrl: null, role: "member" };

const CONNECTED: PersonGitHub = { state: "connected", login: "sample-dev", since: ago(3 * HOUR), check: { at: ago(4 * MINUTE), ok: true }, canKeep: "yes" };
const OFF: PersonGitHub = { state: "not-connected", login: null, since: null, check: null, canKeep: "yes" };

const account = (github: PersonGitHub | undefined): AccountData => ({
  me: ME,
  org: "example-org",
  admins: [{ login: "sample-approver", name: "Sample Approver" }],
  ...(github === undefined ? {} : { github }),
  generatedAt: ago(0),
});

function open(routes: Record<string, Reply | Reply[]>) {
  signedIn();
  window.history.replaceState(null, "", "/settings");
  const calls = serve(routes);
  render(
    <ResourceProvider>
      <SignedInProvider value={MEMBER}>
        <SettingsPage params={{}} />
      </SignedInProvider>
    </ResourceProvider>,
  );
  return calls;
}

describe("the card", () => {
  it("says as whom Autopilot acts, since when, and what that means, and Disconnect drops it", async () => {
    const calls = open({
      "GET /api/settings/account": [
        { status: 200, body: account(CONNECTED) },
        { status: 200, body: account(OFF) },
      ],
      [`POST ${GITHUB_DISCONNECT_PATH}`]: { status: 200, body: { said: "Disconnected. Autopilot no longer acts as you on GitHub. Sign in again to connect it." } },
    });
    expect(await screen.findByRole("heading", { name: "Autopilot acts as you on GitHub" })).toBeTruthy();
    expect(screen.getByText(/As sample-dev/).textContent).toBe("As sample-dev · connected 3 h ago");
    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByText("Reviews, merges and pull requests you make here are yours on GitHub.")).toBeTruthy();
    expect(screen.getByText("GitHub answered as you 4 min ago.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await screen.findByText("Disconnected. Autopilot no longer acts as you on GitHub. Sign in again to connect it.");
    expect(calls.filter((call) => call.method === "POST" && call.url === GITHUB_DISCONNECT_PATH).map((call) => JSON.parse(call.body ?? "null"))).toEqual([{}]);
    // The page is read again, and now says it is not connected.
    expect(await screen.findByText("Not connected. Sign in again so that what you do here is yours on GitHub.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull();
  });

  it("offers the normal sign-in when it is not connected", async () => {
    const posted = vi.spyOn(browser, "post").mockImplementation(() => {});
    open({ "GET /api/settings/account": { status: 200, body: account(OFF) } });
    fireEvent.click(await screen.findByRole("button", { name: "Sign in again" }));
    await waitFor(() => expect(posted).toHaveBeenCalledTimes(1));
    expect(posted.mock.calls[0]![0]).toBe("/auth/start");
  });

  it("says so when GitHub no longer takes what Autopilot held", async () => {
    open({ "GET /api/settings/account": { status: 200, body: account({ ...CONNECTED, state: "sign-in-again" }) } });
    expect(await screen.findByText("GitHub no longer takes the permission Autopilot held for sample-dev. Sign in again to connect it.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeTruthy();
  });

  it("offers no sign-in where the install cannot keep it", async () => {
    open({ "GET /api/settings/account": { status: 200, body: account({ ...OFF, canKeep: "no-permission" }) } });
    expect(await screen.findByText(/This install cannot keep it yet: its AWS permissions lack it\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign in again" })).toBeNull();
  });

  it("is left out for a server from before it", async () => {
    open({ "GET /api/settings/account": { status: 200, body: account(undefined) } });
    expect(await screen.findByRole("heading", { name: "Your account" })).toBeTruthy();
    expect(screen.getByText("Member")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Autopilot acts as you on GitHub" })).toBeNull();
  });

  it("takes only the shape the server sends", () => {
    expect(isPersonGitHub(CONNECTED)).toBe(true);
    expect(isPersonGitHub(OFF)).toBe(true);
    expect(isPersonGitHub({ ...CONNECTED, state: "maybe" })).toBe(false);
    expect(isPersonGitHub({ ...CONNECTED, check: { at: 1 } })).toBe(false);
  });
});

describe("the sample's card", () => {
  const sample = async (scenario: string | null) => {
    vi.stubEnv("VITE_SAMPLE_DATA", "1");
    vi.resetModules();
    window.history.replaceState(null, "", scenario === null ? "/" : `/?sample=${scenario}`);
    const { answer } = await import("../src/sample/server");
    return async (method: string, address: string) => (await answer(method, address, method === "POST" ? {} : undefined)) as { status: number; body: AccountData };
  };

  it("is connected, and Disconnect makes it not connected until the next sign-in", async () => {
    const ask = await sample(null);
    expect((await ask("GET", "/api/settings/account")).body.github).toMatchObject({ state: "connected", login: "sample-approver" });
    expect((await ask("POST", GITHUB_DISCONNECT_PATH)).status).toBe(200);
    expect((await ask("GET", "/api/settings/account")).body.github).toMatchObject({ state: "not-connected", login: null });
    await ask("POST", "/auth/session");
    expect((await ask("GET", "/api/settings/account")).body.github).toMatchObject({ state: "connected" });
  });

  it("shows every state the server has, each of the server's shape", async () => {
    for (const [scenario, state] of [
      [null, "connected"],
      ["github-off", "not-connected"],
      ["github-again", "sign-in-again"],
      ["member", "connected"],
    ] as const) {
      const github = (await (await sample(scenario))("GET", "/api/settings/account")).body.github;
      expect(isPersonGitHub(github)).toBe(true);
      expect(github?.state).toBe(state);
    }
  });
});
