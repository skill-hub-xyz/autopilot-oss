// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepositoriesData, RepoTarget } from "../src/api/types";
import { SettingsPage } from "../src/screens/settings/SettingsPage";
import { DAY, resetBrowser, serve, signedIn } from "./support";
import type { Reply } from "./support";

/** Settings, Repositories: the repositories Autopilot works on, entered here rather than in code. */

const URL = "/api/settings/repositories";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

const API: RepoTarget = {
  prefix: "[API]",
  owner: "acme",
  name: "api",
  key: "api",
  kind: "backend",
  what: "the API and the services behind the apps",
  tests: { runner: "go", flags: "-p 2", minutes: 15, database: { migrations: "db/migrations" } },
  protected: ["deploy/**", "Dockerfile"],
};

const SITE: RepoTarget = {
  prefix: null,
  owner: "acme",
  name: "site",
  key: "site",
  kind: "web",
  what: "the website",
  tests: { runner: "jest", command: "CI=true npm test", install: "npm ci", minutes: 8 },
  protected: [],
};

function data(over: Partial<RepositoriesData> = {}): RepositoriesData {
  return {
    repositories: [API, SITE],
    changedBy: "octo-cat",
    changedAt: ago(2 * DAY),
    seeded: false,
    revision: "2026-12-12T10:00:00.000Z|octo-cat",
    canSave: true,
    generatedAt: ago(0),
    ...over,
  };
}

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

function open(routes: Record<string, Reply | Reply[]>) {
  signedIn();
  window.history.replaceState(null, "", "/settings?tab=repositories");
  const calls = serve(routes);
  render(<SettingsPage params={{}} />);
  return calls;
}

const saved = (calls: ReturnType<typeof serve>) =>
  calls.filter((call) => call.method === "PUT" && call.url === URL).map((call) => JSON.parse(call.body ?? "null"));

function card(name: string): HTMLElement {
  const item = screen.getByRole("heading", { level: 3, name }).closest("li");
  if (item === null) throw new Error(`no card for ${name}`);
  return item;
}

const form = () => screen.getByRole("region", { name: /^(Add|Change) repository$/ });
const type = (label: string, value: string) =>
  fireEvent.change(within(form()).getByLabelText(label), { target: { value } });

describe("Settings, Repositories", () => {
  it("shows each repository as Autopilot works on it, and who last changed the list", async () => {
    open({ [`GET ${URL}`]: { status: 200, body: data() } });
    const api = await screen.findByRole("heading", { level: 3, name: "acme/api" });
    expect(screen.getByRole("tab", { name: "Repositories" }).getAttribute("aria-selected")).toBe("true");
    const first = card("acme/api");
    expect(first.textContent).toContain("Backend · shown as Api · titles start with [API]");
    expect(first.textContent).toContain("Tests: go test -p 2 · up to 15 minutes · with Postgres");
    expect(first.textContent).toContain("2 protected paths a run never changes");
    expect(within(first).getByText("deploy/**")).toBeTruthy();
    expect(api).toBeTruthy();
    const second = card("acme/site");
    expect(second.textContent).toContain("Web app · shown as Site · no title prefix");
    expect(second.textContent).toContain("No protected paths of its own");
    expect(screen.getByText(/^Last changed by octo-cat/)).toBeTruthy();
  });

  it("says when the list was set from the install's own, before anyone changed it", async () => {
    open({ [`GET ${URL}`]: { status: 200, body: data({ seeded: true, changedBy: null, changedAt: null }) } });
    expect(await screen.findByText(/^Set from this install's own list/)).toBeTruthy();
  });

  it("starts a new install with none, and one way to add the first", async () => {
    const calls = open({
      [`GET ${URL}`]: { status: 200, body: data({ repositories: [], changedBy: null, changedAt: null, revision: null }) },
      [`PUT ${URL}`]: { status: 200, body: data({ repositories: [API], revision: "r2" }) },
    });
    expect(await screen.findByText("No repositories yet")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Add repository" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Add repository" }));
    type("Repository", "acme/api");
    type("Short name", "api");
    fireEvent.click(within(form()).getByRole("radio", { name: /Backend/ }));
    type("Title prefix, if any", "[API]");
    type("In a few words", "the API and the services behind the apps");
    fireEvent.click(within(form()).getByRole("radio", { name: "Go" }));
    type("go test flags", "-p 2");
    type("Minutes it may take", "15");
    type("Postgres migrations, if its tests need a database", "db/migrations");
    type("Protected paths", "deploy/**\n\nDockerfile\n");
    fireEvent.click(within(form()).getByRole("button", { name: "Add" }));
    await screen.findByRole("heading", { level: 3, name: "acme/api" });
    expect(saved(calls)).toEqual([{ repositories: [API], revision: null }]);
  });

  it("says what is wrong before it sends anything", async () => {
    const calls = open({ [`GET ${URL}`]: { status: 200, body: data({ repositories: [] }) } });
    fireEvent.click(await screen.findByRole("button", { name: "Add repository" }));
    type("Repository", "acme");
    type("Short name", "api");
    type("In a few words", "the API");
    fireEvent.click(within(form()).getByRole("button", { name: "Add" }));
    expect(within(form()).getByRole("alert").textContent).toMatch(/owner\/name/);
    expect(saved(calls)).toEqual([]);
  });

  it("shows the server's sentence when the list changed since the page read it, and reads theirs", async () => {
    const stale = "Someone changed the repositories since this page read them. The page shows theirs now: make the change again.";
    const calls = open({
      [`GET ${URL}`]: { status: 200, body: data() },
      [`PUT ${URL}`]: { status: 409, body: { error: stale } },
    });
    await screen.findByRole("heading", { level: 3, name: "acme/api" });
    fireEvent.click(within(card("acme/site")).getByRole("button", { name: "Edit" }));
    type("In a few words", "the website and its blog");
    fireEvent.click(within(form()).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(within(form()).getByRole("alert").textContent).toBe(stale));
    await waitFor(() => expect(calls.filter((call) => call.method === "GET" && call.url === URL)).toHaveLength(2));
  });

  it("removes a repository only once the person says so, and keeps the rest", async () => {
    const calls = open({
      [`GET ${URL}`]: { status: 200, body: data() },
      [`PUT ${URL}`]: { status: 200, body: data({ repositories: [API], revision: "r3" }) },
    });
    await screen.findByRole("heading", { level: 3, name: "acme/site" });
    fireEvent.click(within(card("acme/site")).getByRole("button", { name: "Remove" }));
    const ask = screen.getByRole("group", { name: "Remove acme/site" });
    expect(ask.textContent).toContain("Its pull requests stay on GitHub.");
    expect(saved(calls)).toEqual([]);
    fireEvent.click(within(ask).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByRole("heading", { level: 3, name: "acme/site" })).toBeNull());
    expect(saved(calls)).toEqual([{ repositories: [API], revision: data().revision }]);
  });

  it("lets only an admin change the list", async () => {
    open({ [`GET ${URL}`]: { status: 200, body: data({ canSave: false }) } });
    await screen.findByRole("heading", { level: 3, name: "acme/api" });
    expect(screen.queryByRole("button", { name: "Add repository" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });
});
