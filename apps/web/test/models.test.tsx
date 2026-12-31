// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SHIPPED_MODELS,
  bindingsRefusal,
  claudeModelName,
  currentClaudeModel,
  defaultRepoSkillSettings,
  isClaudeModel,
  isOfferedClaudeModel,
  keptClaudeModels,
  setKeptClaudeModels,
  type ModelCheck,
  type ModelsFrame,
  type ModelsSettingsData,
  type SkillsSettingsData,
  type TicketView,
} from "@autopilot/core/screens";
import { ResourceProvider } from "../src/api/resource";
import { SignedInProvider } from "../src/api/signed-in";
import { useShell } from "../src/shell/useShell";
import { Picker } from "../src/screens/feature/ConflictCard";
import { SendSheet } from "../src/screens/send/SendSheet";
import { SettingsPage } from "../src/screens/settings/SettingsPage";
import { effortWords } from "../src/screens/usage/UsagePage";
import { choiceNameIn, modelsOf, pickIn, usageGroupNameIn, usageModelNameIn } from "../src/lib/models";
import { DAY, NOW, resetBrowser, serve, shellData, signedIn, type Call, type Reply } from "./support";

/**
 * Settings, Models: the Claude models a ticket can be sent with, an admin's added ones too, and
 * every picker and name going by the frame's list. Against a stand-in server.
 */

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

/** The frame with one model an admin added: a made-up Opus 5.7. */
const FRAME: ModelsFrame = {
  claude: {
    models: [...SHIPPED_MODELS.claude.models, { id: "claude-opus-5-7", name: "Opus 5.7" }],
    default: { model: "claude-opus-5-7", effort: "high" },
    names: { ...SHIPPED_MODELS.claude.names, "claude-opus-5-7": "Opus 5.7", "claude-sonnet-5-7": "Sonnet 5.7" },
  },
};

function settings(over: Partial<ModelsSettingsData> = {}): ModelsSettingsData {
  return {
    v: 1,
    models: [
      { id: "claude-opus-5-6", name: "Opus 5.6", from: "shipped", isDefault: true },
      { id: "claude-sonnet-5-6", name: "Sonnet 5.6", from: "shipped", isDefault: false },
      { id: "claude-haiku-5-5", name: "Haiku 5.5", from: "shipped", isDefault: false },
      { id: "claude-opus-5-7", name: "Opus 5.7", from: "added", isDefault: false, addedBy: "sample-admin", addedAt: "2026-12-28T10:00:00Z" },
    ],
    check: null,
    ...over,
  };
}

const check = (over: Partial<ModelCheck> = {}): ModelCheck => ({
  id: "claude-sonnet-5-7",
  name: "Sonnet 5.7",
  state: "running",
  said: null,
  by: "sample-admin",
  startedAt: ago(10_000),
  endedAt: null,
  ...over,
});

const READ = "/api/settings/models";

/** The frame reads its data on every page, as the app's frame does. */
function ShellReader() {
  useShell();
  return null;
}

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => {});
}

async function openModels(routes: Record<string, Reply | Reply[]>) {
  signedIn();
  window.history.replaceState(null, "", "/settings?tab=models");
  const calls = serve({ "GET /api/shell": { status: 200, body: shellData({ models: FRAME }) }, ...routes });
  // As in the signed-in app: an answered POST has every region on screen read again.
  render(
    <ResourceProvider>
      <ShellReader />
      <SettingsPage params={{}} />
    </ResourceProvider>,
  );
  await screen.findByText("The Claude models a ticket can be sent with.", { exact: false });
  await settle();
  return calls;
}

const posted = (calls: Call[], url: string) =>
  calls.filter((call) => call.method === "POST" && call.url === url).map((call) => JSON.parse(call.body ?? "null"));
const card = (name: string) => screen.getByRole("heading", { level: 3, name }).closest("li")!;
const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;
const checkButton = () => screen.getByRole("button", { name: /^(Check and add|Starting the check)$/ });

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

describe("Settings, Models", () => {
  it("is a tab of an admin's Settings, after Skills, and lists each model with where it comes from", async () => {
    await openModels({ [`GET ${READ}`]: { status: 200, body: settings() } });
    const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent);
    expect(tabs.slice(tabs.indexOf("Skills"), tabs.indexOf("Skills") + 3)).toEqual(["Skills", "Models", "Runs"]);
    expect(screen.getByRole("tab", { name: "Models" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent)).toEqual(["Opus 5.6", "Sonnet 5.6", "Haiku 5.5", "Opus 5.7"]);

    const opus = card("Opus 5.6");
    expect(opus.textContent).toContain("claude-opus-5-6");
    expect(within(opus).getByText("Default")).toBeTruthy();
    expect(within(opus).getByText("Comes with Autopilot")).toBeTruthy();
    // The default has nothing to press: it cannot be made default again, nor removed.
    expect(within(opus).queryByRole("button")).toBeNull();

    const sonnet = card("Sonnet 5.6");
    expect(within(sonnet).getByRole("button", { name: "Make default" })).toBeTruthy();
    expect(within(sonnet).queryByRole("button", { name: "Remove" })).toBeNull();

    const added = card("Opus 5.7");
    expect(added.textContent).toContain("claude-opus-5-7");
    expect(within(added).getByText("Added by sample-admin on 28 Dec 2026")).toBeTruthy();
    expect(within(added).getByRole("button", { name: "Make default" })).toBeTruthy();
    expect(within(added).getByRole("button", { name: "Remove" })).toBeTruthy();
  });

  it("is not a member's: their Settings has no Models", async () => {
    signedIn();
    window.history.replaceState(null, "", "/settings?tab=models");
    serve({ "GET /api/shell": { status: 200, body: shellData({ models: FRAME, role: "member" }) } });
    render(
      <SignedInProvider value={{ login: "sample-dev", name: null, avatarUrl: null, role: "member" }}>
        <SettingsPage params={{}} />
      </SignedInProvider>,
    );
    await settle();
    expect(screen.queryByRole("tab", { name: "Models" })).toBeNull();
    expect(screen.queryByText("The Claude models a ticket can be sent with.", { exact: false })).toBeNull();
  });

  it("names the model being checked, says it takes about a minute, and lets no second check start", async () => {
    await openModels({ [`GET ${READ}`]: { status: 200, body: settings({ check: check() }) } });
    const checking = card("Sonnet 5.7");
    expect(checking.textContent).toContain("claude-sonnet-5-7");
    expect(within(checking).getByText("Checking")).toBeTruthy();
    expect(within(checking).getByText("Autopilot is checking that the Claude sign-in can use it. This takes about a minute.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add a model" })).toHaveProperty("disabled", true);
  });

  it("says a check that passed added the model, and that it is on the Send sheet now", async () => {
    const passed = settings({ check: check({ id: "claude-opus-5-7", name: "Opus 5.7", state: "passed", endedAt: ago(60_000) }) });
    await openModels({ [`GET ${READ}`]: { status: 200, body: passed } });
    expect(screen.getByRole("status").textContent).toBe("Opus 5.7 was added. It is on the Send sheet now.");
    expect(screen.getByRole("button", { name: "Add a model" })).toHaveProperty("disabled", false);
  });

  it("says nothing more of a check that ended days ago, or of a model since removed", async () => {
    const old = settings({ check: check({ id: "claude-opus-5-7", name: "Opus 5.7", state: "passed", endedAt: ago(3 * DAY) }) });
    await openModels({ [`GET ${READ}`]: { status: 200, body: old } });
    expect(screen.queryByText(/was added/)).toBeNull();
    cleanup();
    const removed = settings({ check: check({ state: "passed", endedAt: ago(60_000) }) });
    await openModels({ [`GET ${READ}`]: { status: 200, body: removed } });
    expect(screen.queryByText(/was added/)).toBeNull();
  });

  it("says a check that failed did not add the model, with what came back as it is, and Try again opens the form filled", async () => {
    const said = "The model does not exist or you do not have access to it.";
    const failed = settings({ check: check({ id: "claude-opus-6-preview", name: "Opus 6 preview", state: "failed", said, endedAt: ago(60_000) }) });
    await openModels({ [`GET ${READ}`]: { status: 200, body: failed } });
    expect(screen.getByRole("alert").textContent).toContain(`Opus 6 preview was not added. The check said: ${said}`);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(field("Model ID").value).toBe("claude-opus-6-preview");
    expect(field("Name").value).toBe("Opus 6 preview");
    expect(checkButton()).toHaveProperty("disabled", false);
  });

  it("says a check that never reported back in its own words, with Try again", async () => {
    const lost = check({ state: "failed", said: "The check did not report back in time, so the model was not added.", endedAt: ago(60_000) });
    await openModels({ [`GET ${READ}`]: { status: 200, body: settings({ check: lost }) } });
    expect(screen.getByRole("alert").textContent).toContain("Sonnet 5.7 was not added: the check did not report back in time.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("says when the models cannot be read", async () => {
    signedIn();
    window.history.replaceState(null, "", "/settings?tab=models");
    serve({ [`GET ${READ}`]: { status: 502, body: { error: "upstream", connector: "AWS" } } });
    render(<SettingsPage params={{}} />);
    expect((await screen.findByRole("alert")).textContent).toContain("The models could not be read. AWS could not be reached.");
  });
});

describe("Settings, Models: adding one", () => {
  it("fills the name from the ID until the person writes their own, and sends both to be checked", async () => {
    const calls = await openModels({
      [`GET ${READ}`]: [{ status: 200, body: settings() }, { status: 200, body: settings({ check: check() }) }],
      "POST /api/settings/models/check": { status: 200, body: { ok: true } },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add a model" }));
    expect(screen.getByRole("heading", { level: 2, name: "Add a model" })).toBeTruthy();
    expect(screen.getByText("As the lab writes it in its announcement, such as claude-opus-5-7.")).toBeTruthy();
    expect(checkButton()).toHaveProperty("disabled", true);

    fireEvent.change(field("Model ID"), { target: { value: "claude-sonnet-5-7" } });
    expect(field("Name").value).toBe("Sonnet 5.7");
    fireEvent.change(field("Model ID"), { target: { value: "claude-sonnet-5-7[1m]" } });
    expect(field("Name").value).toBe("Sonnet 5.7 (1m)");
    // A name of their own stays, whatever the ID becomes.
    fireEvent.change(field("Name"), { target: { value: "Sonnet long" } });
    fireEvent.change(field("Model ID"), { target: { value: "claude-sonnet-5-7" } });
    expect(field("Name").value).toBe("Sonnet long");

    fireEvent.click(checkButton());
    await settle();
    expect(posted(calls, "/api/settings/models/check")).toEqual([{ id: "claude-sonnet-5-7", name: "Sonnet long" }]);
    // The form closes; the page reads again and shows the check running.
    expect(screen.queryByRole("heading", { level: 2, name: "Add a model" })).toBeNull();
    expect(await screen.findByText("Checking")).toBeTruthy();
  });

  it("keeps Check and add off for an ID that is not one, or a name that is empty, and sends nothing", async () => {
    const calls = await openModels({ [`GET ${READ}`]: { status: 200, body: settings() } });
    fireEvent.click(screen.getByRole("button", { name: "Add a model" }));
    for (const id of ["claude opus", "-claude-opus-5-7", "claude-opus-5-7[too-long-mark]"]) {
      fireEvent.change(field("Model ID"), { target: { value: id } });
      expect(checkButton(), id).toHaveProperty("disabled", true);
    }
    expect(screen.getByText(/^This is not a model ID/)).toBeTruthy();
    fireEvent.change(field("Model ID"), { target: { value: "us.anthropic.claude-opus-5-7-v1:0" } });
    expect(checkButton()).toHaveProperty("disabled", false);
    fireEvent.change(field("Name"), { target: { value: "   " } });
    expect(checkButton()).toHaveProperty("disabled", true);
    fireEvent.submit(checkButton().closest("form")!);
    await settle();
    expect(posted(calls, "/api/settings/models/check")).toEqual([]);
  });

  it("shows the server's refusal as it is, in the form", async () => {
    await openModels({
      [`GET ${READ}`]: { status: 200, body: settings() },
      "POST /api/settings/models/check": [
        { status: 409, body: { error: "Autopilot knows this model already." } },
        { status: 409, body: { error: "Every agent slot is in use. Try again when a run ends." } },
        { status: 409, body: { error: "Autopilot has no bucket to keep the setting in yet" } },
      ],
    });
    fireEvent.click(screen.getByRole("button", { name: "Add a model" }));
    fireEvent.change(field("Model ID"), { target: { value: "claude-opus-5-7" } });
    for (const words of [
      "Autopilot knows this model already.",
      "Every agent slot is in use. Try again when a run ends.",
      // The one refusal that is no sentence of the server's is said in the page's words.
      "Models cannot be saved yet: Autopilot has no bucket to keep them in.",
    ]) {
      fireEvent.click(checkButton());
      await settle();
      expect(screen.getByRole("alert").textContent).toBe(words);
    }
    expect(screen.getByRole("heading", { level: 2, name: "Add a model" })).toBeTruthy();
  });
});

describe("Settings, Models: default and remove", () => {
  it("makes a model the default and removes an added one, each by its id in the body", async () => {
    const calls = await openModels({
      [`GET ${READ}`]: { status: 200, body: settings() },
      "POST /api/settings/models/default": { status: 200, body: { ok: true } },
      "POST /api/settings/models/remove": { status: 200, body: { ok: true } },
    });
    fireEvent.click(within(card("Sonnet 5.6")).getByRole("button", { name: "Make default" }));
    await settle();
    fireEvent.click(within(card("Opus 5.7")).getByRole("button", { name: "Remove" }));
    await settle();
    expect(posted(calls, "/api/settings/models/default")).toEqual([{ id: "claude-sonnet-5-6" }]);
    expect(posted(calls, "/api/settings/models/remove")).toEqual([{ id: "claude-opus-5-7" }]);
    // Each answer has the page read again: the list, and the frame every picker goes by.
    expect(calls.filter((call) => call.url === READ).length).toBeGreaterThan(1);
    expect(calls.filter((call) => call.url === "/api/shell").length).toBeGreaterThan(1);
  });

  it("shows a refusal in the model's card, as it is", async () => {
    await openModels({
      [`GET ${READ}`]: { status: 200, body: settings() },
      "POST /api/settings/models/remove": { status: 409, body: { error: "Another change to the models was being saved. Try again." } },
    });
    fireEvent.click(within(card("Opus 5.7")).getByRole("button", { name: "Remove" }));
    expect((await within(card("Opus 5.7")).findByRole("alert")).textContent).toBe("Another change to the models was being saved. Try again.");
  });
});

describe("the pickers", () => {
  const ticketView = (): TicketView => ({
    key: "ENG-616",
    title: "[FE-RN] Merge the two notification services",
    description: "Keep one service and move every caller to it.",
    url: "https://example.com/linear/ENG-616",
    repo: "mobile",
    readiness: "ready",
    reason: "Has acceptance criteria",
    closed: false,
    labelled: false,
    generatedAt: new Date(NOW).toISOString(),
  });
  const skills = (author?: { model: string; effort: string }) => ({
    status: 200,
    body: { repo: "mobile", skills: [], generatedAt: new Date(NOW).toISOString(), ...(author ? { author } : {}) },
  });

  async function sheet(routes: Record<string, Reply | Reply[]>) {
    signedIn();
    const calls = serve({
      "GET /api/tickets/ENG-616": { status: 200, body: ticketView() },
      "GET /api/repos/mobile/skills": skills(),
      "POST /api/send": { status: 200, body: { ok: true } },
      ...routes,
    });
    render(<SendSheet ticketKey="ENG-616" onStarted={vi.fn()} />);
    await settle();
    return calls;
  }
  const model = () => screen.getByRole("combobox", { name: "Model" }) as HTMLSelectElement;
  const effort = () => screen.getByRole("combobox", { name: "Effort" }) as HTMLSelectElement;
  const sent = (calls: Call[]) => JSON.parse(calls.find((call) => call.url === "/api/send")?.body ?? "null");

  it("the Send sheet lists the added model, starts on the frame's default, and sends an added model by its id", async () => {
    const calls = await sheet({ "GET /api/shell": { status: 200, body: shellData({ models: FRAME }) } });
    expect([...model().options].map((option) => option.textContent)).toEqual(["Opus 5.6", "Sonnet 5.6", "Haiku 5.5", "Opus 5.7"]);
    expect([model().value, effort().value]).toEqual(["claude-opus-5-7", "high"]);
    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    await settle();
    expect(sent(calls)).toEqual({ ticket: "ENG-616", model: "claude-opus-5-7", effort: "high" });
  });

  it("the Send sheet starts on a repository's author on an added model", async () => {
    await sheet({
      "GET /api/shell": { status: 200, body: shellData({ models: FRAME }) },
      "GET /api/repos/mobile/skills": skills({ model: "claude-opus-5-7", effort: "low" }),
    });
    expect([model().value, effort().value]).toEqual(["claude-opus-5-7", "low"]);
  });

  it("the Send sheet shows a kept pick whose model is no longer offered as the default, at the effort kept", async () => {
    const calls = await sheet({
      "GET /api/shell": { status: 200, body: shellData({ models: FRAME }) },
      "GET /api/repos/mobile/skills": skills({ model: "claude-sonnet-5-7", effort: "medium" }),
    });
    expect([model().value, effort().value]).toEqual(["claude-opus-5-7", "medium"]);
    fireEvent.click(screen.getByRole("button", { name: "Start run" }));
    await settle();
    expect(sent(calls)).toEqual({ ticket: "ENG-616", model: "claude-opus-5-7", effort: "medium" });
  });

  it("the Send sheet goes by the models that come with Autopilot when the frame has none (an older control function)", async () => {
    await sheet({ "GET /api/shell": { status: 200, body: shellData() } });
    expect([...model().options].map((option) => option.textContent)).toEqual(["Opus 5.6", "Sonnet 5.6", "Haiku 5.5"]);
    expect([model().value, effort().value]).toEqual(["claude-opus-5-6", "max"]);
  });

  it("a conflict fix's pick lists the added model", async () => {
    signedIn();
    serve({ "GET /api/shell": { status: 200, body: shellData({ models: FRAME }) } });
    const picked = vi.fn();
    render(<Picker value={{ model: "claude-sonnet-5-6", effort: "high" }} onChange={picked} disabled={false} />);
    await settle();
    const pill = screen.getByRole("combobox", { name: "Model for the fix" }) as HTMLSelectElement;
    expect([...pill.options].map((option) => option.textContent)).toEqual(["Opus 5.6", "Sonnet 5.6", "Haiku 5.5", "Opus 5.7"]);
    fireEvent.change(pill, { target: { value: "claude-opus-5-7" } });
    expect(picked).toHaveBeenCalledWith({ model: "claude-opus-5-7", effort: "high" });
  });
});

describe("the frame's models, and the names", () => {
  it("are what comes with Autopilot when the frame has none, or one that does not read", () => {
    expect(modelsOf(null)).toBe(SHIPPED_MODELS);
    expect(modelsOf({})).toBe(SHIPPED_MODELS);
    expect(modelsOf({ models: { claude: { models: [], default: { model: "x", effort: "max" }, names: {} } } })).toBe(SHIPPED_MODELS);
    expect(modelsOf({ models: FRAME })).toBe(FRAME);
  });

  it("name an added model by the frame, and an id it does not know as it is", () => {
    expect(choiceNameIn(FRAME, { model: "claude-opus-5-7", effort: "max" })).toBe("Opus 5.7 · Max effort");
    expect(choiceNameIn(FRAME, { model: "claude-opus-5-5", effort: "high" })).toBe("Opus 5.5 · High effort");
    expect(choiceNameIn(FRAME, { model: "claude-future-9", effort: "low" })).toBe("claude-future-9 · Low effort");
    expect(usageModelNameIn(FRAME, "anthropic", "claude-sonnet-5-7")).toBe("Sonnet 5.7");
    expect(usageModelNameIn(FRAME, "anthropic", null)).toBe("Claude");
    expect(usageModelNameIn(FRAME, "openai", null)).toBe("Codex's default model");
    expect(usageGroupNameIn(FRAME, { company: "anthropic", model: "claude-opus-5-7", effort: "max" })).toBe("Opus 5.7 · Max effort");
    expect(effortWords("claude-opus-5-7 max", FRAME)).toBe("Opus 5.7 · Max effort");
    expect(effortWords("? ?", FRAME)).toBe("Claude");
  });

  it("show a pick as the frame offers it: an earlier model as the one that took its place, a removed one as the default", () => {
    expect(pickIn(FRAME, { model: "claude-opus-5-7", effort: "low" })).toEqual({ model: "claude-opus-5-7", effort: "low" });
    expect(pickIn(FRAME, { model: "claude-sonnet-5-5", effort: "high" })).toEqual({ model: "claude-sonnet-5-6", effort: "high" });
    expect(pickIn(FRAME, { model: "claude-sonnet-5-7", effort: "medium" })).toEqual({ model: "claude-opus-5-7", effort: "medium" });
  });
});

describe("core's rules in the page, by the frame's models", () => {
  const SKILLS = "/api/settings/skills";
  const skillsData = (author = defaultRepoSkillSettings().bindings.author): SkillsSettingsData => ({
    library: [{ name: "ap-feature", summary: "A feature or a fix.", suits: ["feature", "bug", "chore"], roles: ["author", "planReviewer", "codeReviewer"] }],
    repos: [
      {
        repo: "example-org/example-backend",
        key: "backend",
        settings: { ...defaultRepoSkillSettings(), bindings: { ...defaultRepoSkillSettings().bindings, author } },
        savedBy: null,
        savedAt: null,
        revision: "backend-1",
      },
    ],
    canSave: true,
    whyNot: null,
  });

  async function openSkills(shell: Reply, routes: Record<string, Reply | Reply[]> = {}) {
    signedIn();
    window.history.replaceState(null, "", "/settings?tab=skills");
    const calls = serve({
      "GET /api/shell": shell,
      [`GET ${SKILLS}`]: { status: 200, body: skillsData() },
      "GET /api/settings/skills/repos/backend": { status: 200, body: { repo: "backend", read: null } },
      ...routes,
    });
    render(<SettingsPage params={{}} />);
    await screen.findByRole("heading", { level: 2, name: "Library" });
    await settle();
    return calls;
  }
  const authorPill = () => screen.getByRole("combobox", { name: "Author's model" }) as HTMLSelectElement;

  it("let Settings, Skills save an added model as the author: the page's own check passes and the save is sent", async () => {
    const added = { model: "claude-opus-5-7", effort: "max" };
    const calls = await openSkills({ status: 200, body: shellData({ models: FRAME }) }, { [`PUT ${SKILLS}`]: { status: 200, body: skillsData(added) } });
    expect([...authorPill().options].map((option) => option.textContent)).toEqual(["Opus 5.6", "Sonnet 5.6", "Haiku 5.5", "Opus 5.7"]);
    fireEvent.change(authorPill(), { target: { value: "claude-opus-5-7" } });
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("status")).textContent).toMatch(/^Saved\./);
    expect(screen.queryByText("The author must be a Claude model.")).toBeNull();
    const saves = calls.filter((call) => call.method === "PUT" && call.url === SKILLS).map((call) => JSON.parse(call.body ?? "null"));
    expect(saves).toHaveLength(1);
    expect(saves[0].settings.bindings.author).toEqual(added);
  });

  it("go by the frame's models as it arrives: added, removed and the default, and every name", async () => {
    await openSkills({ status: 200, body: shellData({ models: FRAME }) });
    expect(keptClaudeModels()).toEqual({
      added: [{ id: "claude-opus-5-7", name: "Opus 5.7" }],
      removed: [{ id: "claude-sonnet-5-7", name: "Sonnet 5.7" }],
      default: "claude-opus-5-7",
    });
    expect(isOfferedClaudeModel("claude-opus-5-7")).toBe(true);
    expect(currentClaudeModel("claude-sonnet-5-7")).toBe("claude-opus-5-7");
    expect(claudeModelName("claude-sonnet-5-7")).toBe("Sonnet 5.7");
    expect(bindingsRefusal({ ...defaultRepoSkillSettings().bindings, author: { model: "claude-opus-5-7", effort: "max" } }, false)).toBeNull();
  });

  it("start every test with nothing in force, as the API's tests do", () => {
    // The test before put the frame's models in force; the setup cleared them since.
    expect(keptClaudeModels()).toEqual({ added: [], removed: [], default: null });
  });

  it("are what comes with Autopilot when the frame has no models (an older control function)", async () => {
    // As a page that had a frame with models before.
    setKeptClaudeModels({ added: [{ id: "claude-opus-5-7", name: "Opus 5.7" }], removed: [], default: null });
    await openSkills({ status: 200, body: shellData() });
    expect(keptClaudeModels()).toEqual({ added: [], removed: [], default: null });
    expect(isClaudeModel("claude-opus-5-7")).toBe(false);
    expect([...authorPill().options].map((option) => option.textContent)).toEqual(["Opus 5.6", "Sonnet 5.6", "Haiku 5.5"]);
  });
});
