// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConnectorField, ConnectorFieldKey, ConnectorsConfigData, ConnectorsData } from "../src/api/types";
import { SettingsPage } from "../src/screens/settings/SettingsPage";
import { DAY, HOUR, MINUTE, held, resetBrowser, serve, signedIn } from "./support";
import type { Reply, Route } from "./support";

/**
 * Settings, Connectors: each value set or replaced on the page. A value typed here lives in the
 * form's state until the save answers and nowhere else; it is never shown again. Every value is
 * made at run time: none here is a real-looking credential.
 */

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const made = (prefix: string) =>
  `${prefix}${Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) => "abcdefghijkmnpqrstuvwxyzABCDEFGH"[byte % 32]).join("")}`;
const linearKey = () => made(["lin", "api", ""].join("_"));

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

function connectors(over: Partial<ConnectorsData> = {}): ConnectorsData {
  return {
    connectors: [
      { key: "linear", state: "connected", detail: "Team ENG · webhook on" },
      { key: "github", state: "connected", detail: "App sample · 3 repositories" },
      { key: "aws", state: "connected", detail: "Workers on ECS" },
      { key: "claude", state: "connected", detail: "Subscription token · worked on ENG-901", seenAt: ago(3 * HOUR), secretChangedAt: ago(12 * DAY) },
      { key: "codex", state: "connected", detail: "API key · worked on ENG-901", seenAt: ago(3 * HOUR), secretChangedAt: ago(12 * DAY) },
    ],
    generatedAt: ago(0),
    ...over,
  };
}

function field(key: ConnectorFieldKey, over: Partial<ConnectorField> = {}): ConnectorField {
  return {
    key,
    state: "set",
    value: key === "linear-team" ? "ENG" : null,
    last4: null,
    changedBy: null,
    changedAt: null,
    checked: null,
    proof: null,
    outsideAt: null,
    canPutBack: false,
    canSave: true,
    ...over,
  };
}

const KEYS: ConnectorFieldKey[] = ["linear-api-key", "linear-webhook-secret", "linear-team", "github-app", "github-client-secret", "claude-token", "codex-key"];

function config(over: Partial<ConnectorsConfigData> = {}, fields: Partial<Record<ConnectorFieldKey, Partial<ConnectorField>>> = {}): ConnectorsConfigData {
  return {
    fields: KEYS.map((key) => field(key, fields[key])),
    webhook: null,
    test: null,
    history: [],
    aws: { region: "us-east-1", cluster: "sample", taskDefinition: "sample-worker", readonlyRole: "sample-readonly", bucket: "sample-bucket" },
    generatedAt: ago(0),
    ...over,
  };
}

const SAVE = (key: ConnectorFieldKey) => `POST /api/settings/connectors/${key}/save`;

function open(routes: Record<string, Route>) {
  signedIn();
  window.history.replaceState(null, "", "/settings?tab=connectors");
  const calls = serve({ "GET /api/settings/connectors": { status: 200, body: connectors() }, ...routes });
  render(<SettingsPage params={{}} />);
  return calls;
}

function card(name: string): HTMLElement {
  const item = screen.getByRole("heading", { level: 3, name }).closest("li");
  if (item === null) throw new Error(`no card for ${name}`);
  return item;
}

const form = () => screen.getByRole("region", { name: /^Edit / });
const row = (label: string) => within(form()).getByRole("group", { name: label });

async function edit(name: string) {
  await screen.findByRole("heading", { level: 3, name });
  await waitFor(() => expect(within(card(name)).getByRole("button", { name: "Edit" })).toBeTruthy());
  fireEvent.click(within(card(name)).getByRole("button", { name: "Edit" }));
  return form();
}

/** Everything the browser keeps for the page: both storages, keys and values. */
const storage = () =>
  [window.localStorage, window.sessionStorage].flatMap((store) =>
    Array.from({ length: store.length }, (_, i) => `${store.key(i)}=${store.getItem(store.key(i) ?? "")}`),
  );

describe("a value's field", () => {
  it("is a password field with autocomplete off, offering Set when nothing is set and Replace when one is", async () => {
    open({ "GET /api/settings/connectors/config": { status: 200, body: config({}, { "github-client-secret": { state: "not-set" } }) } });
    await edit("GitHub");
    expect(within(row("Client secret for signing in")).getByRole("button", { name: "Set" })).toBeTruthy();
    expect(within(row("App id and private key")).getByRole("button", { name: "Replace" })).toBeTruthy();
    fireEvent.click(within(row("Client secret for signing in")).getByRole("button", { name: "Set" }));
    const input = within(row("Client secret for signing in")).getByLabelText("New client secret for signing in") as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(input.closest("form")?.getAttribute("autocomplete")).toBe("off");
  });

  it("names each value as it is written: New API key, not New api key", async () => {
    open({ "GET /api/settings/connectors/config": { status: 200, body: config() } });
    await edit("Linear");
    fireEvent.click(within(row("API key")).getByRole("button", { name: "Replace" }));
    expect(within(row("API key")).getByLabelText("New API key")).toBeTruthy();
    fireEvent.click(within(row("Webhook signing secret")).getByRole("button", { name: "Replace" }));
    expect(within(row("Webhook signing secret")).getByLabelText("New webhook signing secret")).toBeTruthy();
  });

  it.each([
    ["saved", { status: 200, body: { field: "linear-api-key", said: "Saved. Autopilot uses it from now on." } }, "Saved. Autopilot uses it from now on."],
    ["refused by Linear", { status: 409, body: { error: "linear refused the key" } }, "Linear refused this key: nothing was changed."],
    [
      "not allowed yet",
      { status: 409, body: { error: "not allowed yet" } },
      "Autopilot is not yet allowed to save this: the infrastructure change that lets it is still pending. Nothing was changed.",
    ],
  ] as [string, Reply, string][])(
    "sends the value in the body alone, and forgets it once the save answers: %s",
    async (_, answer, said) => {
      const value = linearKey();
      const saving = held();
      const calls = open({ "GET /api/settings/connectors/config": { status: 200, body: config() }, [SAVE("linear-api-key")]: saving.reply });
      const writes = vi.spyOn(Storage.prototype, "setItem");
      await edit("Linear");
      fireEvent.click(within(row("API key")).getByRole("button", { name: "Replace" }));
      const input = within(row("API key")).getByLabelText("New API key") as HTMLInputElement;
      fireEvent.change(input, { target: { value } });
      fireEvent.click(within(row("API key")).getByRole("button", { name: "Save" }));
      // While it saves: the page says what is happening, and a second press does nothing.
      const button = await within(row("API key")).findByRole("button", { name: "Checking with Linear…" });
      expect((button as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(button);
      fireEvent.submit(input.closest("form")!);
      const saves = calls.filter((call) => `${call.method} ${call.url}` === SAVE("linear-api-key"));
      expect(saves).toHaveLength(1);
      expect(JSON.parse(saves[0]!.body!)).toEqual({ value });
      expect(saves[0]!.url).not.toContain(value.slice(8));

      await act(async () => saving.give(answer as { status: number; body?: unknown }));
      expect((await within(row("API key")).findByText(said)).textContent).toBe(said);
      // Gone from the page: from the input, if it is still open, and from everything shown.
      const still = within(row("API key")).queryByLabelText("New API key") as HTMLInputElement | null;
      expect(still?.value ?? "").toBe("");
      expect(document.body.innerHTML).not.toContain(value.slice(8));
      expect(storage().join("\n")).not.toContain(value.slice(8));
      expect(writes.mock.calls.flat().join("\n")).not.toContain(value.slice(8));
    },
  );
});

describe("how a value stands", () => {
  it("shows set, ends-with and who changed it, and says when it changed outside Autopilot without its last four", async () => {
    open({
      "GET /api/settings/connectors/config": {
        status: 200,
        body: config({}, {
          "linear-api-key": { last4: "q7Xa", changedBy: "sample-admin", changedAt: ago(7 * DAY), checked: true, canPutBack: true },
          "linear-webhook-secret": { last4: "Zz9k", changedBy: "sample-admin", changedAt: ago(20 * DAY), outsideAt: ago(3 * DAY) },
        }),
      },
    });
    await edit("Linear");
    expect(row("API key").textContent).toContain("Set · ends with ••••q7Xa · changed 7 d ago by sample-admin");
    expect(within(row("API key")).getByRole("button", { name: "Put the previous one back" })).toBeTruthy();
    expect(row("Webhook signing secret").textContent).toContain("Set · changed outside Autopilot 3 d ago");
    expect(row("Webhook signing secret").textContent).not.toContain("Zz9k");
    expect(within(row("Webhook signing secret")).queryByRole("button", { name: "Put the previous one back" })).toBeNull();
  });

  it.each([
    ["unproven", "Saved, not yet proven"],
    ["proven", "Proven in a worker"],
  ] as const)("marks Claude's token %s", async (proof, label) => {
    open({
      "GET /api/settings/connectors/config": {
        status: 200,
        body: config({}, { "claude-token": { last4: "3fPz", changedBy: "sample-approver", changedAt: ago(HOUR), proof, canPutBack: true } }),
      },
    });
    await edit("Claude");
    expect(row("Token or API key").textContent).toContain(label);
    expect(form().textContent).toContain("Used by runs that start from now on. Runs already going keep the one they started with.");
  });

  it("says, after a test that passed, what each answered with: for Claude, the kind of credential the worker found", async () => {
    open({
      "GET /api/settings/connectors/config": {
        status: 200,
        body: config(
          {
            test: {
              state: "passed",
              at: ago(30 * MINUTE),
              by: "sample-approver",
              claude: { ok: true, detail: "Claude answered with the API key this worker was given." },
              codex: { ok: true, detail: "Codex answered with the key this worker was given." },
            },
          },
          { "claude-token": { last4: "w8Rk", changedBy: "sample-approver", changedAt: ago(HOUR), proof: "proven" } },
        ),
      },
    });
    await edit("Claude");
    const test = within(form()).getByRole("group", { name: "Test in a worker" });
    expect(test.textContent).toContain("Claude worked");
    expect(test.textContent).toContain("Claude answered with the API key this worker was given.");
    expect(test.textContent).toContain("Codex answered with the key this worker was given.");
  });

  it("after a failed test, offers to put the previous one back, in plain sight, and puts it back", async () => {
    const calls = open({
      "GET /api/settings/connectors/config": {
        status: 200,
        body: config(
          {
            test: {
              state: "failed",
              at: ago(30 * MINUTE),
              by: "sample-approver",
              claude: { ok: false, detail: "Claude Code exited with 1. Invalid bearer token (401)." },
              codex: { ok: true, detail: "Codex answered." },
            },
          },
          { "claude-token": { last4: "3fPz", changedBy: "sample-approver", changedAt: ago(HOUR), proof: "failed", canPutBack: true } },
        ),
      },
      "POST /api/settings/connectors/claude-token/put-back": { status: 200, body: { field: "claude-token", said: "The previous one is back." } },
    });
    await edit("Claude");
    const notice = within(row("Token or API key")).getByRole("alert");
    expect(notice.textContent).toContain("Claude failed in the worker with this one.");
    fireEvent.click(within(notice).getByRole("button", { name: "Put the previous one back" }));
    expect(await within(row("Token or API key")).findByText("The previous one is back.")).toBeTruthy();
    expect(calls.some((call) => call.method === "POST" && call.url === "/api/settings/connectors/claude-token/put-back")).toBe(true);
  });
});

describe("the cards", () => {
  it("say a failed test that is newer than the last run that worked, instead of Connected", async () => {
    open({
      "GET /api/settings/connectors/config": {
        status: 200,
        body: config({
          test: { state: "failed", at: ago(HOUR), by: "sample-approver", claude: { ok: false, detail: "401" }, codex: { ok: true, detail: "ok" } },
        }),
      },
    });
    await screen.findByRole("heading", { level: 3, name: "Claude" });
    await waitFor(() => expect(card("Claude").textContent).toContain("Failed in a worker"));
    expect(card("Claude").textContent).not.toContain("Connected");
    expect(card("Codex").textContent).toContain("Connected");
  });

  it("keep the run's word when the run came after the test", async () => {
    open({
      "GET /api/settings/connectors": {
        status: 200,
        body: connectors({
          connectors: connectors().connectors.map((one) => (one.key === "claude" ? { ...one, seenAt: ago(10 * MINUTE) } : one)),
        }),
      },
      "GET /api/settings/connectors/config": {
        status: 200,
        body: config({ test: { state: "failed", at: ago(HOUR), by: "x", claude: { ok: false, detail: "401" }, codex: { ok: true, detail: "ok" } } }),
      },
    });
    await screen.findByRole("heading", { level: 3, name: "Claude" });
    await waitFor(() => expect(within(card("Claude")).getByRole("button", { name: "Edit" })).toBeTruthy());
    expect(card("Claude").textContent).toContain("Connected");
  });

  it("carry one line about a change: the change made here, not also the worker secret's date", async () => {
    open({
      "GET /api/settings/connectors/config": {
        status: 200,
        body: config({ history: [{ at: ago(HOUR), by: "sample-approver", field: "claude-token", action: "saved", checked: false, proven: null }] }),
      },
    });
    await screen.findByRole("heading", { level: 3, name: "Claude" });
    await waitFor(() => expect(card("Claude").textContent).toContain("Changed 1 h ago by sample-approver"));
    expect(card("Claude").textContent).not.toContain("Worker secret last changed");
    // Before any change here, the old line stays.
    expect(card("Codex").textContent).toContain("Worker secret last changed 12 d ago");
  });

  it("name the install's own runner where there is no AWS, with no AWS details to open", async () => {
    open({
      "GET /api/settings/connectors": {
        status: 200,
        body: connectors({
          connectors: connectors().connectors.map((one) =>
            one.key === "aws" ? { key: "aws", name: "Docker", state: "connected", detail: "Workers in containers on this machine's Docker" } : one,
          ),
        }),
      },
      "GET /api/settings/connectors/config": { status: 200, body: config() },
    });
    await screen.findByRole("heading", { level: 3, name: "Docker" });
    await waitFor(() => expect(within(card("Codex")).getByRole("button", { name: "Edit" })).toBeTruthy());
    expect(screen.queryByRole("heading", { level: 3, name: "AWS" })).toBeNull();
    expect(card("Docker").textContent).toContain("Workers in containers on this machine's Docker");
    expect(card("Docker").textContent).toContain("A worker for each run");
    expect(within(card("Docker")).queryByRole("button")).toBeNull();
  });

  it("keep AWS's name and its details on AWS", async () => {
    open({ "GET /api/settings/connectors/config": { status: 200, body: config() } });
    await screen.findByRole("heading", { level: 3, name: "AWS" });
    await waitFor(() => expect(within(card("AWS")).getByRole("button", { name: "Details" })).toBeTruthy());
    expect(card("AWS").textContent).toContain("Workers, environment status");
  });

  it("give focus back to the card's Edit button on Close", async () => {
    open({ "GET /api/settings/connectors/config": { status: 200, body: config() } });
    await edit("Codex");
    fireEvent.click(within(form()).getByRole("button", { name: "Close" }));
    expect(document.activeElement).toBe(within(card("Codex")).getByRole("button", { name: "Edit" }));
  });
});

describe("the webhook's signing secret", () => {
  it("can stop the old one at once, and says which one is taken until when", async () => {
    const value = made("whsec");
    const calls = open({
      "GET /api/settings/connectors/config": [
        { status: 200, body: config({ webhook: { since: ago(HOUR), until: new Date(Date.now() + 23 * HOUR).toISOString(), proven: null, oldTaken: true, oldStopped: false } }) },
      ],
      [SAVE("linear-webhook-secret")]: { status: 200, body: { field: "linear-webhook-secret", said: "Saved. The old one is no longer taken." } },
    });
    await edit("Linear");
    expect(row("Webhook signing secret").textContent).toContain("The old one is still taken until");
    fireEvent.click(within(row("Webhook signing secret")).getByRole("button", { name: "Replace" }));
    fireEvent.change(within(row("Webhook signing secret")).getByLabelText("New webhook signing secret"), { target: { value } });
    const choice = within(row("Webhook signing secret")).getByRole("checkbox", { name: /stop taking it at once/ });
    expect(choice.closest("label")?.textContent).toContain("If the new one is wrong, no ticket reaches Autopilot until it is fixed.");
    fireEvent.click(choice);
    fireEvent.click(within(row("Webhook signing secret")).getByRole("button", { name: "Save" }));
    await within(row("Webhook signing secret")).findByText("Saved. The old one is no longer taken.");
    const sent = calls.filter((call) => `${call.method} ${call.url}` === SAVE("linear-webhook-secret")).map((call) => JSON.parse(call.body!));
    expect(sent).toEqual([{ value, stopOld: true }]);
  });

  it("says only the new one is taken once it was stopped at once", async () => {
    open({
      "GET /api/settings/connectors/config": {
        status: 200,
        body: config({ webhook: { since: ago(HOUR), until: new Date(Date.now() + 23 * HOUR).toISOString(), proven: null, oldTaken: false, oldStopped: true } }),
      },
    });
    await edit("Linear");
    expect(row("Webhook signing secret").textContent).toContain("Only the new one is taken: the old one was stopped at once");
  });
});

describe("the OpenAI admin key, on Codex's card", () => {
  const ADMIN = "openai-admin-key" as const;
  const withAdmin = (admin: Partial<ConnectorField>, over: Partial<ConnectorsConfigData> = {}) => {
    const base = config(over);
    return { ...base, fields: [...base.fields, field(ADMIN, admin)] };
  };
  const adminRow = () => row("OpenAI admin key · optional");

  it("is optional, says what it is for and that Autopilot only reads with it, and is set like the others", async () => {
    open({ "GET /api/settings/connectors/config": { status: 200, body: withAdmin({ state: "not-set" }) } });
    await edit("Codex");
    const lines = within(adminRow());
    expect(lines.getByText("Lets Usage show what OpenAI charged, instead of an estimate.")).toBeTruthy();
    expect(lines.getByText("An admin key can manage the OpenAI organization. Autopilot only reads costs and usage with it.")).toBeTruthy();
    expect(lines.queryByRole("button", { name: "Test" })).toBeNull();
    fireEvent.click(lines.getByRole("button", { name: "Set" }));
    const input = lines.getByLabelText("New OpenAI admin key") as HTMLInputElement;
    expect(input.type).toBe("password");
    expect(input.placeholder).toBe("sk-admin-…");
    // Below the key runs use and its test in a worker: the form's last field.
    const groups = within(form()).getAllByRole("group").filter((one) => one.classList.contains("connector-field"));
    expect(groups.map((one) => one.getAttribute("aria-labelledby") === adminRow().getAttribute("aria-labelledby")).indexOf(true)).toBe(groups.length - 1);
  });

  it("says which of the account's keys is Autopilot's and when the billing was read, and tests with one small read", async () => {
    const testing = held();
    const calls = open({
      "GET /api/settings/connectors/config": {
        status: 200,
        body: withAdmin(
          { last4: "Q8wN", checked: true },
          { openai: { key: { id: "key_reviews", name: "codex-reviews", how: "matched" }, choices: [], failed: null, readAt: ago(12 * MINUTE), readFailed: null } },
        ),
      },
      "POST /api/settings/connectors/openai-admin-key/test": testing.reply,
    });
    await edit("Codex");
    const lines = within(adminRow());
    expect(lines.getByText("Autopilot's key on the account: codex-reviews, found by its value.")).toBeTruthy();
    expect(lines.getByText("What OpenAI charged was read 12 min ago.")).toBeTruthy();
    fireEvent.click(lines.getByRole("button", { name: "Test" }));
    expect(await lines.findByRole("button", { name: "Reading OpenAI's costs…" })).toBeTruthy();
    await act(async () => testing.give({ status: 200, body: { ok: false, said: "OpenAI did not let this key read the organization's costs: it must be an admin key of this organization." } }));
    expect((await lines.findByRole("alert")).textContent).toBe("OpenAI did not let this key read the organization's costs: it must be an admin key of this organization.");
    expect(calls.filter((call) => call.url.endsWith("/openai-admin-key/test"))).toHaveLength(1);
  });

  it("asks which key is Autopilot's when none matched, by name, and sends only the choice", async () => {
    const calls = open({
      "GET /api/settings/connectors/config": {
        status: 200,
        body: withAdmin(
          { last4: "Q8wN", checked: true },
          {
            openai: {
              key: null,
              choices: [
                { id: "key_laptop", name: "laptop", project: "Default project" },
                { id: "key_reviews", name: "codex-reviews", project: "Reviews" },
              ],
              failed: null,
              readAt: null,
              readFailed: null,
            },
          },
        ),
      },
      "POST /api/settings/connectors/openai-admin-key/key": { status: 200, body: { field: "openai-admin-key", said: "Saved. What OpenAI charged this key shows on Usage within a few minutes." } },
    });
    await edit("Codex");
    const which = within(within(adminRow()).getByRole("group", { name: "Which key is Autopilot's?" }));
    fireEvent.click(which.getByRole("radio", { name: /codex-reviews/ }));
    expect(await within(adminRow()).findByText("Saved. What OpenAI charged this key shows on Usage within a few minutes.")).toBeTruthy();
    const chosen = calls.filter((call) => call.url.endsWith("/openai-admin-key/key"));
    expect(chosen.map((call) => JSON.parse(call.body!))).toEqual([{ id: "key_reviews" }]);
  });

  it("opens from Usage's link straight on Codex's form", async () => {
    signedIn();
    window.history.replaceState(null, "", "/settings?tab=connectors&edit=codex");
    serve({ "GET /api/settings/connectors": { status: 200, body: connectors() }, "GET /api/settings/connectors/config": { status: 200, body: withAdmin({ state: "not-set" }) } });
    render(<SettingsPage params={{}} />);
    expect(await screen.findByRole("region", { name: "Edit Codex" })).toBeTruthy();
    expect(await within(form()).findByRole("group", { name: "OpenAI admin key · optional" })).toBeTruthy();
    fireEvent.click(within(form()).getByRole("button", { name: "Close" }));
    expect(window.location.search).toBe("?tab=connectors");
  });
});
