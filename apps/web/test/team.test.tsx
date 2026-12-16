// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { arrive, getSession, onNoAccess, setPaused } from "../src/api/client";
import { SignedInProvider } from "../src/api/signed-in";
import type { AccountData, HeldWord, LinearPerson, Session, TeamData, TeamPerson } from "../src/api/types";
import { noAccessWords } from "../src/screens/NoAccess";
import { HeldCard } from "../src/screens/held";
import { SettingsPage } from "../src/screens/settings/SettingsPage";
import { HOUR, MINUTE, SESSION, homeData, resetBrowser, serve, shellData, signedIn } from "./support";
import type { Reply } from "./support";

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

const linear = (id: string, name: string, email: string | null = null): LinearPerson => ({ id, name, email, avatarUrl: null });
const LINEAR = [linear("lin-a", "Sample Approver", "a@example.com"), linear("lin-d", "Sample Dev", "d@example.com"), linear("lin-w", "Web Dev")];

function person(over: Partial<TeamPerson> & Pick<TeamPerson, "id" | "login">): TeamPerson {
  return { name: null, avatarUrl: null, role: "member", setAtInstall: false, linear: null, lastSignedInAt: null, ...over };
}

const ADMIN = person({
  id: 1,
  login: "sample-approver",
  name: "Sample Approver",
  role: "admin",
  setAtInstall: true,
  linear: { account: LINEAR[0]!, how: "email", by: null, at: ago(HOUR), confidence: "sure", basis: "verified-email" },
  lastSignedInAt: ago(2 * MINUTE),
});
const DEV = person({
  id: 2,
  login: "sample-dev",
  name: "Sample Dev",
  linear: { account: LINEAR[1]!, how: "admin", by: "sample-approver", at: ago(HOUR) },
  lastSignedInAt: ago(3 * HOUR),
});
const WEB = person({
  id: 3,
  login: "web-dev",
  unlinked: { why: "no-match", by: null, dropped: { account: LINEAR[2]!, was: "pick", at: ago(MINUTE) } },
  lastSignedInAt: ago(26 * HOUR),
});
const NEW = person({ id: 4, login: "qa-tester", unlinked: { why: "no-match", by: null, dropped: null } });
const LEAD = person({
  id: 5,
  login: "sample-lead",
  name: "Lead Sample",
  linear: { account: linear("lin-l", "Sample Lead"), how: "name", by: null, at: ago(HOUR), confidence: "likely", basis: "name" },
  lastSignedInAt: ago(HOUR),
});

function team(over: Partial<TeamData> = {}): TeamData {
  return {
    org: "example-org",
    rolesUrl: "https://example.com/github/orgs/example-org/people",
    members: { state: "granted" },
    people: [ADMIN, DEV, LEAD, NEW, WEB],
    readAt: ago(MINUTE),
    linear: { team: "ENG", people: LINEAR },
    generatedAt: ago(0),
    ...over,
  };
}

function account(over: Partial<AccountData> = {}): AccountData {
  return {
    me: DEV,
    org: "example-org",
    admins: [{ login: "sample-approver", name: "Sample Approver" }, { login: "sample-lead", name: null }],
    generatedAt: ago(0),
    ...over,
  };
}

const MEMBER: Session = { login: "sample-dev", name: "Sample Dev", avatarUrl: null, role: "member" };

function openSettings(routes: Record<string, Reply | Reply[]>, address: string, session: Session = SESSION) {
  signedIn();
  window.history.replaceState(null, "", address);
  const calls = serve(routes);
  render(
    <SignedInProvider value={session}>
      <SettingsPage params={{}} />
    </SignedInProvider>,
  );
  return calls;
}

const posted = (calls: ReturnType<typeof serve>, url: string) =>
  calls.filter((call) => call.method === "POST" && call.url === url).map((call) => JSON.parse(call.body ?? "null"));

const row = (name: string) => {
  const item = screen.getAllByRole("listitem").find((one) => one.textContent?.includes(name));
  if (item === undefined) throw new Error(`no row for ${name}`);
  return item;
};

describe("Settings, Team", () => {
  it("lists everyone with their role from GitHub, their Linear account, how it was linked, and their last sign-in", async () => {
    openSettings({ "GET /api/settings/team": { status: 200, body: team() } }, "/settings?tab=team");
    expect(screen.getByRole("tab", { name: "Team" }).getAttribute("aria-selected")).toBe("true");
    await screen.findByText("5 people · 1 admin");
    expect(screen.getByText(/Everyone in example-org on GitHub can sign in\./)).toBeTruthy();
    const roles = screen.getByRole("link", { name: /Change roles in GitHub/ });
    expect(roles.getAttribute("href")).toBe("https://example.com/github/orgs/example-org/people");

    expect(row("sample-approver").textContent).toContain("You");
    expect(row("sample-approver").textContent).toContain("Admin");
    expect(row("sample-approver").textContent).toContain("Set at install");
    expect(row("sample-approver").textContent).toContain("a@example.com · Matched by email");
    expect(row("sample-approver").textContent).toContain("2 min ago");
    expect(row("sample-dev").textContent).toContain("Member");
    expect(row("sample-dev").textContent).toContain("Set by you");
    expect(row("sample-lead").textContent).toContain("Sample Lead");
    expect(row("sample-lead").textContent).toContain("Matched by name");
    expect(row("qa-tester").textContent).toContain("Not linked");
    expect(row("qa-tester").textContent).toContain("No match yet: not signed in");
    expect(row("qa-tester").textContent).toContain("Never");
    expect(row("web-dev").textContent).toContain("Their own pick, Web Dev, did not match");
    // Who has no Linear account comes first.
    expect(screen.getAllByRole("listitem").map((one) => one.querySelector(".person-row__name")?.textContent)).toEqual([
      "qa-tester",
      "web-dev",
      "Sample ApproverYou",
      "Sample Dev",
      "Lead Sample",
    ]);
    expect(screen.queryByRole("region", { name: "Who can sign in" })).toBeNull();
    expect(screen.queryByText(/cannot read people's verified emails/)).toBeNull();
    // Roles are GitHub's: nothing here changes one.
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("changes a person's Linear account, and offers none that is someone else's", async () => {
    const calls = openSettings(
      {
        "GET /api/settings/team": { status: 200, body: team() },
        "POST /api/people/3/linear": { status: 200, body: { ok: true, person: { ...WEB, linear: { account: LINEAR[2], how: "admin", by: "sample-approver", at: ago(0) } } } },
      },
      "/settings?tab=team",
    );
    await screen.findByText("5 people · 1 admin");
    fireEvent.click(within(row("web-dev")).getByRole("button", { name: "Change web-dev's Linear account" }));
    const choice = within(row("web-dev")).getByRole("combobox", { name: "Linear account for web-dev" }) as HTMLSelectElement;
    const taken = [...choice.options].filter((option) => option.disabled).map((option) => option.textContent);
    expect(taken).toEqual(["Sample Approver · a@example.com · linked to sample-approver", "Sample Dev · d@example.com · linked to sample-dev"]);
    // Nobody's choice is an admin's yet: nothing to give back to the matching.
    expect([...choice.options].map((option) => option.value).slice(0, 2)).toEqual(["", "lin-a"]);
    const save = within(row("web-dev")).getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.change(choice, { target: { value: "lin-w" } });
    fireEvent.click(save);
    await within(row("web-dev")).findByText("Saved.");
    expect(posted(calls, "/api/people/3/linear")).toEqual([{ linear: "lin-w" }]);
  });

  it("gives an admin's choice back to the matching", async () => {
    const calls = openSettings(
      {
        "GET /api/settings/team": { status: 200, body: team() },
        "POST /api/people/2/linear": { status: 200, body: { ok: true, person: { ...DEV, linear: null, unlinked: { why: "no-match", by: null, dropped: null } } } },
      },
      "/settings?tab=team",
    );
    await screen.findByText("5 people · 1 admin");
    fireEvent.click(within(row("sample-dev")).getByRole("button", { name: "Change sample-dev's Linear account" }));
    const choice = within(row("sample-dev")).getByRole("combobox") as HTMLSelectElement;
    expect(choice.options[0]?.textContent).toBe("Let Autopilot match");
    fireEvent.change(choice, { target: { value: choice.options[0]!.value } });
    fireEvent.click(within(row("sample-dev")).getByRole("button", { name: "Save" }));
    await within(row("sample-dev")).findByText("Saved.");
    expect(posted(calls, "/api/people/2/linear")).toEqual([{ match: true }]);
  });

  it("says once when Autopilot cannot read people's verified emails, and where that is changed", async () => {
    openSettings(
      { "GET /api/settings/team": { status: 200, body: team({ emails: { state: "not-asked", url: "https://example.com/github/apps/autopilot/permissions" } }) } },
      "/settings?tab=team",
    );
    const line = await screen.findByText(/Linear accounts are matched by name and public email only/);
    expect(line.textContent).toContain("set Email addresses to Read-only");
    expect(within(line).getByRole("link").getAttribute("href")).toBe("https://example.com/github/apps/autopilot/permissions");
  });

  it("takes a link off with Not linked, and says a refusal in plain words", async () => {
    const calls = openSettings(
      {
        "GET /api/settings/team": { status: 200, body: team() },
        "POST /api/people/2/linear": { status: 409, body: { error: "no such Linear account" } },
      },
      "/settings?tab=team",
    );
    await screen.findByText("5 people · 1 admin");
    fireEvent.click(within(row("sample-dev")).getByRole("button", { name: "Change sample-dev's Linear account" }));
    fireEvent.change(within(row("sample-dev")).getByRole("combobox"), { target: { value: "" } });
    fireEvent.click(within(row("sample-dev")).getByRole("button", { name: "Save" }));
    expect((await within(row("sample-dev")).findByRole("alert")).textContent).toBe(
      "That Linear account is no longer in the Linear team. Refresh and pick again.",
    );
    expect(posted(calls, "/api/people/2/linear")).toEqual([{ linear: null }]);
    fireEvent.click(within(row("sample-dev")).getByRole("button", { name: "Cancel" }));
    expect(row("sample-dev").textContent).toContain("Sample Dev");
  });

  it("says what to press in GitHub while Autopilot cannot see the organization's members", async () => {
    openSettings(
      {
        "GET /api/settings/team": [
          { status: 200, body: team({ members: { state: "not-approved", url: "https://example.com/github/installations/1" }, people: [ADMIN], readAt: null }) },
          { status: 200, body: team({ members: { state: "not-asked", url: "https://example.com/github/apps/autopilot/permissions" }, people: [ADMIN], readAt: null }) },
        ],
      },
      "/settings?tab=team",
    );
    const line = await screen.findByRole("region", { name: "Who can sign in" });
    expect(line.textContent).toContain("Only the accounts set at install can sign in until example-org lets Autopilot's GitHub App see its members.");
    expect(line.textContent).toContain("press Review request, then Accept new permissions");
    expect(within(line).getByRole("link").getAttribute("href")).toBe("https://example.com/github/installations/1");
    expect(screen.getByText(/can sign in once Autopilot can see its members/)).toBeTruthy();
    expect(screen.queryByText(/Read from example-org/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText(/does not ask to see example-org's members/);
    expect(within(screen.getByRole("region", { name: "Who can sign in" })).getByRole("link").textContent).toContain("Open the App's permissions in GitHub");
  });

  it("offers no change while Linear cannot be read", async () => {
    openSettings({ "GET /api/settings/team": { status: 200, body: team({ linear: { team: "ENG", people: null } }) } }, "/settings?tab=team");
    await screen.findByText(/Linear could not be read just now/);
    expect(screen.queryByRole("button", { name: /Linear account$/ })).toBeNull();
  });

  it("says Team is not there yet on a server older than the page", async () => {
    openSettings({ "GET /api/settings/team": { status: 404, body: { error: "not found" } } }, "/settings?tab=team");
    expect(await screen.findByText("Team is not there yet")).toBeTruthy();
  });
});

describe("Settings for a member", () => {
  it("shows their own account and the skills to read, and who to ask about the rest; their Linear account is not theirs to change", async () => {
    const calls = openSettings({ "GET /api/settings/account": { status: 200, body: account() } }, "/settings?tab=connectors", MEMBER);
    expect(await screen.findByRole("heading", { name: "Your account" })).toBeTruthy();
    // Their account, and the skills to read: none of the organization's settings.
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Your account", "Skills"]);
    expect(screen.queryByRole("heading", { name: "Linear" })).toBeNull();
    expect(screen.getByText(/set for all of example-org by an admin: ask sample-approver or sample-lead\./)).toBeTruthy();
    expect(screen.getByText("Member")).toBeTruthy();
    expect(screen.getByText("d@example.com · Set by sample-approver")).toBeTruthy();
    expect(calls.some((call) => call.url.startsWith("/api/settings/connectors"))).toBe(false);
    expect(screen.getByText(/Only an admin can change it\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Linear account/ })).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("says plainly while their Linear account is not linked, and who links it", async () => {
    openSettings({ "GET /api/settings/account": { status: 200, body: account({ me: person({ id: 3, login: "web-dev" }) }) } }, "/settings", MEMBER);
    expect(await screen.findByText("Not linked")).toBeTruthy();
    expect(screen.getByText(/An admin can link it in Settings, Team\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Linear account/ })).toBeNull();
  });
});

describe("a person's own Claude token", () => {
  const MADE_UP = "sk-ant-oat01-madeUpWebToken000000000000000000000000000000Ab12";
  const notSet = { state: "not-set", last4: null, changedAt: null, kind: null, proof: null, test: null, without: "waits", canSave: "yes" } as const;
  const set = { ...notSet, state: "set", last4: "Ab12", changedAt: ago(3 * HOUR), kind: "subscription", proof: "proven", test: { state: "passed", at: ago(2 * HOUR), detail: null } } as const;

  it("is added in their account: the value goes in the request's body alone, and leaves the page", async () => {
    const calls = openSettings(
      {
        "GET /api/settings/account": [{ status: 200, body: account({ claude: notSet }) }, { status: 200, body: account({ claude: { ...set, proof: "unproven", test: null } }) }],
        "POST /api/settings/account/claude-token": { status: 200, body: { said: "Saved. Your runs use it from now on, and any waiting for it start within a minute. Test it to prove it." } },
      },
      "/settings",
      MEMBER,
    );
    expect(await screen.findByText("Not set")).toBeTruthy();
    expect(screen.getByText(/so they wait until you add your token/)).toBeTruthy();
    // The same two steps as Home's welcome, where a ticket that waits for it leads.
    expect(screen.getAllByRole("listitem").some((one) => one.textContent?.includes("run claude setup-token and sign in with your Claude plan"))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Add your Claude token" }));
    const field = screen.getByLabelText("Your Claude token") as HTMLInputElement;
    expect(field.type).toBe("password");
    fireEvent.change(field, { target: { value: "not a token" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(posted(calls, "/api/settings/account/claude-token")).toEqual([]);
    fireEvent.change(field, { target: { value: MADE_UP } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText(/^Saved\. Your runs use it from now on/);
    expect(posted(calls, "/api/settings/account/claude-token")).toEqual([{ value: MADE_UP }]);
    expect(calls.filter((call) => call.url.includes(MADE_UP))).toEqual([]);
    expect(screen.queryByLabelText("Your Claude token")).toBeNull();
    expect(document.body.innerHTML).not.toContain(MADE_UP);
  });

  it("says how it stands, without its value, and offers Replace, Test and Remove", async () => {
    const calls = openSettings(
      {
        "GET /api/settings/account": { status: 200, body: account({ claude: set }) },
        "POST /api/settings/account/claude-token/test": { status: 200, body: { runId: "a1b2c3d4e5f6" } },
      },
      "/settings",
      MEMBER,
    );
    expect(await screen.findByText("Set · ends with ••••Ab12 · changed 3 h ago")).toBeTruthy();
    expect(screen.getByText("Proven in a worker")).toBeTruthy();
    expect(screen.getByText("Your runs use it: it signs in with a Claude plan.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Test" }));
    await screen.findByText("A worker is asking Claude for one word with your token.");
    expect(posted(calls, "/api/settings/account/claude-token/test")).toEqual([{}]);
    expect(screen.getByRole("button", { name: "Replace" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove" })).toBeTruthy();
  });

  it("says plainly when the install cannot keep personal tokens, and offers nothing to save", async () => {
    openSettings({ "GET /api/settings/account": { status: 200, body: account({ claude: { ...notSet, without: "shared", canSave: "no-permission" } }) } }, "/settings", MEMBER);
    expect(await screen.findByText(/This install cannot keep personal tokens yet: its AWS permissions lack it\./)).toBeTruthy();
    expect(screen.getByText("Your runs use the shared token in Settings, Connectors.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Add your Claude token" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("is a tab of an admin's Settings, Your account", async () => {
    openSettings({ "GET /api/settings/account": { status: 200, body: account({ me: ADMIN, claude: { ...notSet, without: "shared" } }) } }, "/settings?tab=account");
    expect(await screen.findByText(/Your own account in Autopilot/)).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Your account" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText(/Your runs use the shared token in Settings, Connectors, which is yours\./)).toBeTruthy();
    // Their runs never wait for it: no steps.
    expect(document.body.textContent).not.toContain("run claude setup-token");
  });
});

describe("a ticket that waits for a Claude token", () => {
  const word: HeldWord = { since: ago(HOUR), blockers: [], circle: null, turn: "token", token: { login: "sample-dev" } };

  it("asks its own person to add their token, and offers no Start anyway", () => {
    render(
      <SignedInProvider value={MEMBER}>
        <HeldCard held={word} ticketKey="ENG-936" onStart={() => undefined} starting={false} />
      </SignedInProvider>,
    );
    expect(screen.getByRole("heading", { name: "Needs a Claude token" })).toBeTruthy();
    expect(screen.getByText("It waits for your own Claude token, and starts by itself once you add it.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add your Claude token" }).getAttribute("href")).toBe("/settings#claude-token");
    expect(screen.queryByRole("button", { name: "Start anyway" })).toBeNull();
  });

  it("tells anyone else whose token it waits for", () => {
    render(
      <SignedInProvider value={SESSION}>
        <HeldCard held={word} ticketKey="ENG-936" onStart={() => undefined} starting={false} />
      </SignedInProvider>,
    );
    expect(screen.getByText(/it waits for sample-dev to add theirs in Settings, Your account, then starts by itself\./)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Add your Claude token" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Start anyway" })).toBeNull();
  });
});

describe("signing in", () => {
  it("goes straight into the app: nobody is asked which Linear account is theirs", async () => {
    signedIn();
    const calls = serve({
      "GET /api/session": { status: 200, body: { ...MEMBER, login: "qa-tester", name: null } },
      "GET /api/home": { status: 200, body: homeData() },
      "GET /api/shell": { status: 200, body: shellData({ role: "member" }) },
    });
    render(<App arrival={arrive()} />);
    expect(await screen.findByRole("navigation", {}, { timeout: 5_000 })).toBeTruthy();
    expect(screen.queryByText("Which Linear account is yours?")).toBeNull();
    expect(calls.some((call) => call.url.startsWith("/api/settings/account"))).toBe(false);
  });
});

describe("what only an admin may do", () => {
  it("reads 'admins only' as a refusal of that one call, never as No access", async () => {
    signedIn();
    serve({ "POST /api/pause": { status: 403, body: { error: "admins only" } } });
    const refused = vi.fn();
    const stop = onNoAccess(refused);
    await expect(setPaused(true)).rejects.toThrow("Only an admin can change this.");
    stop();
    expect(refused).not.toHaveBeenCalled();
  });

  it("shows a member whether Autopilot is paused, without the switch", async () => {
    signedIn();
    serve({
      "GET /api/session": { status: 200, body: MEMBER },
      "GET /api/home": { status: 200, body: homeData() },
      "GET /api/shell": { status: 200, body: shellData({ role: "member" }) },
    });
    render(<App arrival={arrive()} />);
    expect(await screen.findByText("Autopilot running", {}, { timeout: 5_000 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
  });

  it("follows the role the frame's data gives, without signing in again", async () => {
    window.history.replaceState(null, "", "/settings");
    signedIn();
    serve({
      "GET /api/session": { status: 200, body: SESSION },
      "GET /api/shell": { status: 200, body: shellData({ role: "member" }) },
      "GET /api/settings/account": { status: 200, body: account() },
    });
    render(<App arrival={arrive()} />);
    expect(await screen.findByRole("heading", { name: "Your account" }, { timeout: 5_000 })).toBeTruthy();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Your account", "Skills"]);
    window.history.replaceState(null, "", "/");
  });
});

describe("No access", () => {
  it("says why an account may not come in, and who to ask", () => {
    expect(noAccessWords({ login: "sample-guest", org: "example-org", why: "not-member" })).toBe(
      "You are signed in as sample-guest, but this account is not a member of example-org on GitHub, and Autopilot lets in only its members. Ask an owner of example-org to add you, then sign in again.",
    );
    expect(noAccessWords({ login: "sample-guest", org: "example-org", why: "install-only" })).toContain(
      "only the accounts set at install can sign in. Ask an owner of example-org to approve Autopilot's new permission in GitHub",
    );
    expect(noAccessWords({ login: "sample-guest", org: "example-org", why: "unread" })).toBe(
      "You are signed in as sample-guest. Autopilot cannot read who is in example-org from GitHub right now, so only the accounts set at install can sign in. Try again in a few minutes.",
    );
    // A server from before the team gives no reason.
    expect(noAccessWords({ login: null })).toBe(
      "You are signed in, but this account is not on Autopilot's list. Ask an admin to add it, or sign out and use another account.",
    );
  });

  it("is the page a refused session shows, with the organization the server names", async () => {
    signedIn();
    serve({ "GET /api/session": { status: 403, body: { error: "no access", login: "sample-guest", org: "example-org", why: "not-member" } } });
    render(<App arrival={arrive()} />);
    expect(await screen.findByRole("heading", { name: "No access" })).toBeTruthy();
    await waitFor(() => expect(screen.getByText(/not a member of example-org on GitHub/)).toBeTruthy());
    expect(screen.getByRole("button", { name: "Sign out" })).toBeTruthy();
  });
});

describe("the session, as the client reads it", () => {
  it("keeps the role and why an account was refused, and nothing else", async () => {
    signedIn();
    serve({
      "GET /api/session": [
        { status: 200, body: { ...MEMBER, askLinear: true } },
        { status: 200, body: { ...MEMBER, askLinear: "yes" } },
        { status: 403, body: { error: "no access", login: "sample-guest", org: "example-org", why: "install-only" } },
        { status: 403, body: { error: "no access", login: "sample-guest", org: "<b>org</b>", why: "because" } },
      ],
    });
    // A server from before still saying the one-time question: there is none.
    expect(await getSession()).toEqual({ kind: "signed_in", session: MEMBER });
    expect(await getSession()).toEqual({ kind: "signed_in", session: MEMBER });
    expect(await getSession()).toEqual({ kind: "no_access", login: "sample-guest", org: "example-org", why: "install-only" });
    expect(await getSession()).toEqual({ kind: "no_access", login: "sample-guest" });
  });
});

describe("each person's numbers, for an admin (Team, step 4)", () => {
  const NUMBERS: NonNullable<TeamData["numbers"]> = {
    "1": {
      plan: "shared",
      kind: "subscription",
      week: { share: 0.42, resetsAt: Date.now() + 2 * HOUR, resetSince: false },
      month: { claude: null, codex: null },
      openTickets: 5,
      runsWeek: 7,
    },
    "2": {
      plan: "person",
      kind: "api_key",
      week: null,
      month: { claude: { costUsd: 4.25, missing: 0 }, codex: { costUsd: 1.5, missing: 1 } },
      openTickets: 2,
      runsWeek: 3,
    },
    "3": { plan: "none", kind: null, week: null, month: { claude: null, codex: null }, openTickets: null, runsWeek: 0 },
  };

  it("shows the plan this week, the money this month, open tickets and runs this week", async () => {
    openSettings({ "GET /api/settings/team": { status: 200, body: team({ numbers: NUMBERS }) } }, "/settings?tab=team");
    await screen.findByText("5 people · 1 admin");
    expect(screen.getAllByText("Plan this week").length).toBeGreaterThan(1);
    const cell = (login: string, label: string) =>
      within(row(login)).getByText(label, { selector: ".person-row__label" }).parentElement!.textContent!.replace(label, "");
    expect(cell("sample-approver", "Plan this week")).toMatch(/^42% usedShared · resets /);
    expect(cell("sample-approver", "Cost this month")).toBe("On the shared token");
    expect(cell("sample-approver", "Open tickets")).toBe("5");
    expect(cell("sample-approver", "Runs this week")).toBe("7");
    // Their own API key: its money this month, and their runs' Codex share.
    expect(cell("sample-dev", "Plan this week")).toBe("API keyTheir own");
    expect(cell("sample-dev", "Cost this month")).toBe("$4.25Codex at least $1.50");
    expect(cell("web-dev", "Plan this week")).toBe("No token of their own");
    expect(cell("web-dev", "Open tickets")).toBe("–");
    // Nobody's numbers were read for this one: said, not guessed.
    expect(cell("qa-tester", "Plan this week")).toBe("Not read");
  });

  it("has no such columns when the server sent none", async () => {
    openSettings({ "GET /api/settings/team": { status: 200, body: team() } }, "/settings?tab=team");
    await screen.findByText("5 people · 1 admin");
    expect(screen.queryByText("Plan this week")).toBeNull();
  });
});
