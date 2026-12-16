// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOKEN_WELCOME_DISMISS_PATH } from "@autopilot/core/screens";
import { SignedInProvider } from "../src/api/signed-in";
import type { HomeScreen, OwnClaudeToken, Session, TokenWelcome } from "../src/api/types";
import { Home } from "../src/screens/home/Home";
import type { HomeState } from "../src/screens/home/useHome";
import { HeldCard } from "../src/screens/held";
import { DAY, HOUR, NOW, ago, homeData, resetBrowser, serve, signedIn } from "./support";

/**
 * Home's welcome for a person whose tickets run on their own Claude plan and who has no token
 * yet (Team, step 3): the card with the steps and the field, the line once it is saved, and the
 * quiet line once dismissed. Every token here is made up.
 */

afterEach(() => {
  cleanup();
  resetBrowser();
  vi.unstubAllGlobals();
});

const MEMBER: Session = { login: "mobile-dev", name: "Mobile Dev", avatarUrl: null, role: "member" };
const ADMIN: Session = { login: "sample-lead", name: "Lead Sample", avatarUrl: null, role: "admin" };
const MADE_UP = "sk-ant-oat01-madeUpWelcomeToken0000000000000000000000000000Ab12";

const NOT_SET: OwnClaudeToken = { state: "not-set", last4: null, changedAt: null, kind: null, proof: null, test: null, without: "waits", canSave: "yes" };
const SAVED: OwnClaudeToken = { ...NOT_SET, state: "set", last4: "Ab12", changedAt: new Date(NOW - HOUR).toISOString(), kind: "subscription", proof: "unproven" };

const SAID_SAVED = "Saved. Your runs use it from now on, and any waiting for it start within a minute. Test it to prove it.";

function homeWith(token: TokenWelcome | undefined, session: Session = MEMBER) {
  signedIn();
  const data: HomeScreen = { ...homeData(), ...(token === undefined ? {} : { token }) };
  const home: HomeState = { data, at: NOW, loading: false, error: null, reload: () => {} };
  return render(
    <SignedInProvider value={session}>
      <Home home={home} now={NOW} />
    </SignedInProvider>,
  );
}

const posted = (calls: ReturnType<typeof serve>, url: string) =>
  calls.filter((call) => call.method === "POST" && call.url === url).map((call) => JSON.parse(call.body ?? "null"));

const card = () => screen.getByRole("region", { name: "Add your Claude token" });

describe("Home's welcome for a person's own Claude token", () => {
  it("says why and gives the two steps at the top of Home, with the token's own field", () => {
    homeWith({ show: "card", token: NOT_SET });
    const region = card();
    expect(within(region).getByText("Your tickets run on your own Claude plan, so none of them starts until Autopilot has your token.")).toBeTruthy();
    const steps = within(region).getAllByRole("listitem").map((one) => one.textContent);
    expect(steps).toEqual([
      "On your own computer, with Claude Code installed, run claude setup-token and sign in with your Claude plan. It prints a token that starts with sk-ant-oat and lasts a year. Or use an API key from the Claude Console: it starts with sk-ant-api and is paid by the token.",
      "Paste it below and press Save, then Test: a worker asks Claude for one word with it.",
    ]);
    expect((within(region).getByLabelText("Your Claude token") as HTMLInputElement).type).toBe("password");
    expect(within(region).getByRole("button", { name: "Dismiss" })).toBeTruthy();
    // It comes before everything else Home shows.
    expect(region.parentElement?.firstElementChild).toBe(region);
  });

  it("is nothing for anyone the server sends none, and for an answer that is not one", () => {
    homeWith(undefined);
    expect(screen.queryByRole("region", { name: "Add your Claude token" })).toBeNull();
    cleanup();
    homeWith({ show: "card", token: { ...NOT_SET, state: "maybe" } } as unknown as TokenWelcome);
    expect(screen.queryByRole("region", { name: "Add your Claude token" })).toBeNull();
  });

  it("saves through the card: the value goes in the request's body alone, and leaves the page", async () => {
    const calls = serve({ "POST /api/settings/account/claude-token": { status: 200, body: { said: SAID_SAVED } } });
    homeWith({ show: "card", token: NOT_SET });
    const field = within(card()).getByLabelText("Your Claude token") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "not a token" } });
    fireEvent.click(within(card()).getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/That is not a Claude token: it starts with sk-ant-\./)).toBeTruthy();
    expect(posted(calls, "/api/settings/account/claude-token")).toEqual([]);
    fireEvent.change(field, { target: { value: ` ${MADE_UP} ` } });
    fireEvent.click(within(card()).getByRole("button", { name: "Save" }));
    expect(await screen.findByText(SAID_SAVED)).toBeTruthy();
    expect(posted(calls, "/api/settings/account/claude-token")).toEqual([{ value: MADE_UP }]);
    expect(field.value).toBe("");
    expect(document.body.innerHTML).not.toContain(MADE_UP);
  });

  it("is one line once it is saved, with its proof, Test and Dismiss, until the day is over", async () => {
    const calls = serve({ "POST /api/settings/account/claude-token/test": { status: 200, body: { runId: "a1b2c3d4e5f6" } } });
    const { rerender } = homeWith({ show: "saved", token: SAVED });
    const line = screen.getByRole("group", { name: "Your Claude token" });
    expect(line.textContent).toContain("Your token is set · ends with ••••Ab12");
    expect(within(line).getByText("Saved, not yet proven")).toBeTruthy();
    expect(document.querySelector('input[type="password"]')).toBeNull();
    fireEvent.click(within(line).getByRole("button", { name: "Test" }));
    expect(await screen.findByText("A worker is asking Claude for one word with your token.")).toBeTruthy();
    expect(posted(calls, "/api/settings/account/claude-token/test")).toEqual([{}]);
    // Saved yesterday: gone by itself, whatever the server still says.
    const yesterday: TokenWelcome = { show: "saved", token: { ...SAVED, changedAt: new Date(NOW - DAY).toISOString() } };
    rerender(
      <SignedInProvider value={MEMBER}>
        <Home home={{ data: { ...homeData(), token: yesterday }, at: NOW, loading: false, error: null, reload: () => {} }} now={NOW} />
      </SignedInProvider>,
    );
    expect(screen.queryByRole("group", { name: "Your Claude token" })).toBeNull();
  });

  it("dismisses for the person: one call, theirs alone, and says why when it fails", async () => {
    const calls = serve({ [`POST ${TOKEN_WELCOME_DISMISS_PATH}`]: [{ status: 502, body: { error: "upstream", connector: "AWS" } }, { status: 200, body: { ok: true } }] });
    homeWith({ show: "card", token: NOT_SET });
    fireEvent.click(within(card()).getByRole("button", { name: "Dismiss" }));
    expect(await within(card()).findByRole("alert")).toBeTruthy();
    fireEvent.click(within(card()).getByRole("button", { name: "Dismiss" }));
    await vi.waitFor(() => expect(posted(calls, TOKEN_WELCOME_DISMISS_PATH)).toEqual([{}, {}]));
  });

  it("keeps one quiet line once dismissed while there is none, leading to Settings, Your account", () => {
    homeWith({ show: "line", token: NOT_SET });
    expect(screen.queryByRole("region", { name: "Add your Claude token" })).toBeNull();
    const note = screen.getByRole("note");
    expect(note.textContent).toBe("Your tickets run on your own Claude plan, so none of them starts until you add your Claude token. Add it in Settings, Your account");
    expect(within(note).getByRole("link", { name: "Add it in Settings, Your account" }).getAttribute("href")).toBe("/settings#claude-token");
    cleanup();
    // An admin's own account is a tab of their Settings.
    homeWith({ show: "line", token: NOT_SET }, ADMIN);
    expect(screen.getByRole("link", { name: "Add it in Settings, Your account" }).getAttribute("href")).toBe("/settings?tab=account#claude-token");
  });
});

describe("the ticket that waits for a Claude token", () => {
  it("leads its own person to the same steps, in Settings, Your account", () => {
    render(
      <SignedInProvider value={MEMBER}>
        <HeldCard held={{ since: ago(HOUR), blockers: [], circle: null, turn: "token", token: { login: "mobile-dev" } }} ticketKey="ENG-936" starting={false} />
      </SignedInProvider>,
    );
    expect(screen.getByRole("link", { name: "Add your Claude token" }).getAttribute("href")).toBe("/settings#claude-token");
  });
});
