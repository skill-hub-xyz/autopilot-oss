// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SKILLS_SAID,
  SKILLS_STALE,
  defaultRepoSkillSettings,
  type RepoOwnRead,
  type RepoOwnSkillsData,
  type RepoSkillSettings,
  type SkillsSettingsData,
} from "@autopilot/core/screens";
import { SignedInProvider } from "../src/api/signed-in";
import { SettingsPage } from "../src/screens/settings/SettingsPage";
import { DAY, resetBrowser, serve, signedIn } from "./support";
import type { Reply } from "./support";

/** Settings → Skills: the library, and one repository's skills, roles and invariants. */

const KEY = "/api/settings/skills";
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

const mobileSettings = (): RepoSkillSettings => ({
  ...defaultRepoSkillSettings(),
  off: ["ap-feature"],
  defaultSkill: "ap-bug",
  invariants: "docs/invariants.md",
});

function data(over: Partial<SkillsSettingsData> = {}): SkillsSettingsData {
  return {
    library: [
      { name: "ap-feature", summary: "A feature or a fix, planned against the invariants.", suits: ["feature", "bug", "chore"], roles: ["author", "planReviewer", "codeReviewer"] },
      { name: "ap-bug", summary: "A bug, reproduced in a failing test first.", suits: ["bug"], roles: ["author", "codeReviewer"] },
    ],
    repos: [
      { repo: "example-org/example-backend", key: "backend", settings: defaultRepoSkillSettings(), savedBy: null, savedAt: null, revision: "backend-1" },
      { repo: "example-org/example-mobile", key: "mobile", settings: mobileSettings(), savedBy: "dev-lee", savedAt: ago(2 * DAY), revision: "mobile-1" },
    ],
    canSave: true,
    whyNot: null,
    ...over,
  };
}

/** A repository's own part, as the server reads its default branch. */
const OWN = (repo: string) => `/api/settings/skills/repos/${repo}`;
const BLOB = "https://github.com/example-org/example-backend/blob/main";
const ownRead = (over: Partial<RepoOwnRead> = {}): RepoOwnRead => ({
  at: ago(0),
  branch: "main",
  skills: [],
  claudeMd: `${BLOB}/CLAUDE.md`,
  agentsMd: null,
  commands: 0,
  ...over,
});
const ownReply = (repo: string, read: RepoOwnRead | null, failed = false): Reply => ({
  status: 200,
  body: { repo, read, ...(failed ? { failed: true } : {}) } satisfies RepoOwnSkillsData,
});

async function openSkills(routes: Record<string, Reply | Reply[]>) {
  signedIn();
  window.history.replaceState(null, "", "/settings?tab=skills");
  // Each repository has no skills of its own and a CLAUDE.md, unless the test says otherwise.
  const calls = serve({ [`GET ${OWN("backend")}`]: ownReply("backend", ownRead()), [`GET ${OWN("mobile")}`]: ownReply("mobile", ownRead()), ...routes });
  render(<SettingsPage params={{}} />);
  await screen.findByRole("heading", { level: 2, name: "Library" });
  return calls;
}

const put = (calls: ReturnType<typeof serve>) =>
  calls.filter((call) => call.method === "PUT" && call.url === KEY).map((call) => JSON.parse(call.body ?? "null"));
const pill = (name: string) => screen.getByRole("combobox", { name }) as HTMLSelectElement;
const toggle = (name: RegExp | string) => screen.getByRole("switch", { name }) as HTMLInputElement;
const saveButton = () => screen.getByRole("button", { name: /^(Save|Saving)$/ });
const invariants = () => screen.getByRole("textbox", { name: "Invariants file" }) as HTMLInputElement;

describe("Settings → Skills", () => {
  it("is the tab after Agent tools, and shows the library and the first repository's defaults", async () => {
    await openSkills({ [`GET ${KEY}`]: { status: 200, body: data() } });
    const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent);
    expect(tabs.slice(tabs.indexOf("Agent tools"), tabs.indexOf("Agent tools") + 2)).toEqual(["Agent tools", "Skills"]);
    expect(screen.getByRole("tab", { name: "Skills" }).getAttribute("aria-selected")).toBe("true");

    const library = screen.getByRole("heading", { level: 2, name: "Library" }).closest("section")!;
    expect(within(library).getByText("ap-feature")).toBeTruthy();
    expect(within(library).getByText("A feature or a fix, planned against the invariants.")).toBeTruthy();
    expect(within(library).getByText("Roles: Author, Plan reviewer, Code reviewer")).toBeTruthy();
    expect(within(library).getByText("Roles: Author, Code reviewer")).toBeTruthy();
    expect(within(library).getAllByText("Bug")).toHaveLength(2);

    expect(pill("Repository").value).toBe("example-org/example-backend");
    // By name alone, as every repository has one owner.
    expect([...pill("Repository").options].map((option) => option.textContent)).toEqual(["example-backend", "example-mobile"]);
    expect(toggle(/ap-feature/).checked).toBe(true);
    // The default skill's switch cannot be turned off.
    expect(toggle(/ap-feature/).disabled).toBe(true);
    expect(toggle(/ap-bug/).checked).toBe(true);
    expect(pill("Default skill").value).toBe("ap-feature");
    expect(pill("Author's model").value).toBe("claude-opus-5-6");
    expect(pill("Author's effort").value).toBe("max");
    expect(pill("Plan reviewer's model").value).toBe("default");
    expect(pill("Plan reviewer's effort").value).toBe("high");
    expect(pill("Code reviewer's effort").value).toBe("high");
    expect(toggle(/same kind of model/).checked).toBe(false);
    expect(invariants().value).toBe("");
    expect(invariants().placeholder).toBe("docs/invariants.md");
    // Once the repository's own skills are read: it has none.
    expect(await screen.findByText("Used when you leave the skill to Autopilot and this repository has no skill of its own. Its rubrics judge every run.")).toBeTruthy();
    expect(screen.getByText("What the Send sheet starts with. Each ticket can pick another.")).toBeTruthy();
    expect(saveButton()).toHaveProperty("disabled", true);
    expect(screen.getByText(/^Nobody has changed these, so they are the defaults\./)).toBeTruthy();
  });

  it("shows an author saved on a model no longer offered as the model that took its place, with nothing to save", async () => {
    // As a server from before sends it: Sonnet 5.5 at high, kept before the upgrade.
    const before = data();
    before.repos[1] = { ...before.repos[1]!, settings: { ...mobileSettings(), bindings: { ...mobileSettings().bindings, author: { model: "claude-sonnet-5-5", effort: "high" } } } };
    await openSkills({ [`GET ${KEY}`]: { status: 200, body: before } });
    fireEvent.change(pill("Repository"), { target: { value: "example-org/example-mobile" } });
    expect(pill("Author's model").value).toBe("claude-sonnet-5-6");
    expect(pill("Author's effort").value).toBe("high");
    expect([...pill("Author's model").options].map((option) => option.textContent)).toEqual(["Opus 5.6", "Sonnet 5.6", "Haiku 5.5"]);
    expect(saveButton()).toHaveProperty("disabled", true);
  });

  it("switches to another repository and shows what it keeps", async () => {
    await openSkills({ [`GET ${KEY}`]: { status: 200, body: data() } });
    fireEvent.change(pill("Repository"), { target: { value: "example-org/example-mobile" } });
    expect(toggle(/ap-feature/).checked).toBe(false);
    expect(toggle(/ap-feature/).disabled).toBe(false);
    expect(toggle(/ap-bug/).disabled).toBe(true);
    expect(pill("Default skill").value).toBe("ap-bug");
    // Only the skills that are on can be the default.
    expect([...pill("Default skill").options].map((option) => option.value)).toEqual(["ap-bug"]);
    expect(invariants().value).toBe("docs/invariants.md");
    expect(screen.getByText(/^Last saved by dev-lee 2 d ago\./)).toBeTruthy();
  });

  it("saves every control for its repository, and the tab shows the answer", async () => {
    const saved: RepoSkillSettings = {
      off: ["ap-bug"],
      defaultSkill: "ap-feature",
      bindings: {
        author: { model: "claude-sonnet-5-6", effort: "high" },
        planReviewer: { model: "default", effort: "medium" },
        codeReviewer: { model: "default", effort: "xhigh" },
      },
      invariants: "docs/rules.md",
      sameKindAllowed: true,
    };
    const answer = data();
    answer.repos[0] = { ...answer.repos[0]!, settings: saved, savedBy: "sample-approver", savedAt: ago(0), revision: "backend-2" };
    const calls = await openSkills({ [`GET ${KEY}`]: { status: 200, body: data() }, [`PUT ${KEY}`]: { status: 200, body: answer } });
    fireEvent.click(toggle(/ap-bug/));
    fireEvent.change(pill("Author's model"), { target: { value: "claude-sonnet-5-6" } });
    fireEvent.change(pill("Author's effort"), { target: { value: "high" } });
    fireEvent.change(pill("Plan reviewer's effort"), { target: { value: "medium" } });
    fireEvent.change(pill("Code reviewer's effort"), { target: { value: "xhigh" } });
    fireEvent.click(toggle(/same kind of model/));
    fireEvent.change(invariants(), { target: { value: " docs/rules.md " } });
    expect(saveButton()).toHaveProperty("disabled", false);
    fireEvent.click(saveButton());
    expect((await screen.findByRole("status")).textContent).toBe(
      "Saved. From the next run started, example-backend goes by these. A run going now keeps what it started with.",
    );
    expect(put(calls)).toEqual([{ repo: "example-org/example-backend", settings: saved, revision: "backend-1" }]);
    expect(screen.getByText(/^Last saved by sample-approver just now\./)).toBeTruthy();
    expect(toggle(/ap-bug/).checked).toBe(false);
    expect(invariants().value).toBe("docs/rules.md");
    expect(saveButton()).toHaveProperty("disabled", true);
  });

  it("lists the imported skills in the library, and saves one switched on with the repository's form", async () => {
    const row = {
      name: "safe-migrations",
      description: "Write a database migration that can run on a live table.",
      source: { owner: "example-org", repo: "agent-skills", path: "skills/safe-migrations", ref: "main" },
      commit: "8b41d07c2e9f1a3b5d7c9e0f2a4b6c8d0e1f3a5b",
      committedAt: ago(DAY),
      addedBy: "dev-lee",
      addedAt: ago(DAY),
      // Which add of the name it is: the form sends it back with the switch, so a later add of the name is never switched on by it.
      id: "0123456789abcdef",
      on: [],
      programs: 1,
    };
    const answer = data({ imported: [{ ...row, on: ["example-org/example-backend"] }] });
    answer.repos[0] = { ...answer.repos[0]!, settings: { ...answer.repos[0]!.settings, imported: ["safe-migrations"] }, revision: "backend-2" };
    const calls = await openSkills({ [`GET ${KEY}`]: { status: 200, body: data({ imported: [row] }) }, [`PUT ${KEY}`]: { status: 200, body: answer } });
    const library = screen.getByRole("heading", { level: 2, name: "Library" }).closest("section")!;
    expect(within(library).getByRole("link", { name: "safe-migrations" }).getAttribute("href")).toBe("/settings/skills/imported/safe-migrations");
    expect(within(library).getByRole("link", { name: /Add a skill/ }).getAttribute("href")).toBe("/settings/skills/add");
    const imported = () => screen.getAllByRole("switch").find((one) => one.closest("label")?.textContent?.includes("safe-migrations")) as HTMLInputElement;
    expect(imported().checked).toBe(false);
    fireEvent.click(imported());
    fireEvent.click(saveButton());
    await screen.findByRole("status");
    expect(put(calls)).toEqual([
      {
        repo: "example-org/example-backend",
        settings: { ...data().repos[0]!.settings, imported: ["safe-migrations"], importedIds: { "safe-migrations": "0123456789abcdef" } },
        revision: "backend-1",
      },
    ]);
    expect(imported().checked).toBe(true);
  });

  it("offers the imports switched on in the form in the default skill's one control, keeps Autopilot's default and its rubrics beside it", async () => {
    const row = (name: string) => ({
      name,
      description: "Write a database migration that can run on a live table.",
      source: { owner: "example-org", repo: "agent-skills", path: `skills/${name}`, ref: "main" },
      commit: "8b41d07c2e9f1a3b5d7c9e0f2a4b6c8d0e1f3a5b",
      committedAt: ago(DAY),
      addedBy: "dev-lee",
      addedAt: ago(DAY),
      on: ["example-org/example-backend"],
      programs: 0,
    });
    const read = data({ imported: [row("safe-migrations"), row("release-notes")] });
    // On: safe-migrations, and one removed from the library since (not listed, not saved).
    read.repos[0] = { ...read.repos[0]!, settings: { ...read.repos[0]!.settings, imported: ["gone-skill", "safe-migrations"] } };
    const calls = await openSkills({ [`GET ${KEY}`]: { status: 200, body: read }, [`PUT ${KEY}`]: { status: 200, body: read } });
    const control = pill("Default skill");
    const groups = [...control.querySelectorAll("optgroup")].map((group) => [group.label, [...group.querySelectorAll("option")].map((one) => one.textContent)]);
    expect(groups).toEqual([
      ["Autopilot", ["ap-feature", "ap-bug"]],
      ["Imported", ["safe-migrations"]],
    ]);
    expect(screen.queryByText(/an imported skill guides the writer only/)).toBeNull();
    expect(screen.getByText("On: the default skill")).toBeTruthy();
    fireEvent.change(control, { target: { value: "safe-migrations" } });
    expect(pill("Default skill").value).toBe("safe-migrations");
    // One default on the form: ap-feature's row says what it still is there, and stays locked.
    expect(screen.queryByText("On: the default skill")).toBeNull();
    expect(screen.getByText("On: its rubrics judge every run")).toBeTruthy();
    expect((screen.getAllByRole("switch").find((one) => one.closest("label")?.textContent?.includes("ap-feature")) as HTMLInputElement).disabled).toBe(true);
    expect(
      screen.getByText(
        "Reviews keep ap-feature's rubrics: an imported skill guides the writer only. To change the rubrics, choose one of Autopilot's skills, then the imported one again.",
      ),
    ).toBeTruthy();
    fireEvent.click(saveButton());
    await waitFor(() => expect(put(calls)).toHaveLength(1));
    // A row from before ids names its add by when it was added.
    expect(put(calls)[0].settings).toEqual({ ...defaultRepoSkillSettings(), imported: ["safe-migrations"], importedIds: { "safe-migrations": read.imported![0]!.addedAt }, defaultImport: "safe-migrations" });

    // Choosing one of Autopilot's changes the rubrics and takes the import out of the default.
    fireEvent.change(pill("Default skill"), { target: { value: "ap-bug" } });
    expect(pill("Default skill").value).toBe("ap-bug");
    fireEvent.change(pill("Default skill"), { target: { value: "safe-migrations" } });
    expect(screen.getByText(/^Reviews keep ap-bug's rubrics/)).toBeTruthy();
    // Switched off in the form, it is no longer the default.
    const imported = () => screen.getAllByRole("switch").find((one) => one.closest("label")?.textContent?.includes("safe-migrations")) as HTMLInputElement;
    fireEvent.click(imported());
    expect(pill("Default skill").value).toBe("ap-bug");
    expect(screen.getByText("On: the default skill")).toBeTruthy();
    expect(pill("Default skill").querySelector("optgroup")).toBeNull();
  });

  it("lets the reviewers read the repository, off by default, saying what leaves either way", async () => {
    const answer = data();
    answer.repos[0] = { ...answer.repos[0]!, settings: { ...answer.repos[0]!.settings, reviewersReadRepository: true }, savedBy: "sample-approver", savedAt: ago(0), revision: "backend-2" };
    const calls = await openSkills({ [`GET ${KEY}`]: { status: 200, body: data() }, [`PUT ${KEY}`]: { status: 200, body: answer } });
    const read = () => toggle(/Let reviewers read the repository/);
    expect(read().checked).toBe(false);
    expect(read().getAttribute("aria-describedby")).toBeTruthy();
    const hint = document.getElementById(read().getAttribute("aria-describedby")!)!;
    expect(hint.textContent!.replace(/\s+/g, " ").trim()).toBe(
      "On, the reviewer's model (Codex, from OpenAI) is given the repository's files at the commit it reviews, not only the change. Off, it is given the ticket, the change and the invariants file.",
    );
    // On and off again is no change: off is kept as nothing at all.
    fireEvent.click(read());
    expect(saveButton()).toHaveProperty("disabled", false);
    fireEvent.click(read());
    expect(saveButton()).toHaveProperty("disabled", true);
    fireEvent.click(read());
    fireEvent.click(saveButton());
    await screen.findByRole("status");
    expect(put(calls)).toEqual([{ repo: "example-org/example-backend", settings: { ...data().repos[0]!.settings, reviewersReadRepository: true }, revision: "backend-1" }]);
    expect(read().checked).toBe(true);
    // Switched off, the save carries no field.
    fireEvent.click(read());
    fireEvent.click(saveButton());
    await waitFor(() => expect(put(calls)).toHaveLength(2));
    expect(put(calls)[1]).toEqual({ repo: "example-org/example-backend", settings: data().repos[0]!.settings, revision: "backend-2" });
  });

  it("refuses a path out of the repository before it asks the server, in the server's words", async () => {
    const calls = await openSkills({ [`GET ${KEY}`]: { status: 200, body: data() } });
    for (const path of ["../shared/rules.md", ".git/config", "/etc/rules.md"]) {
      fireEvent.change(invariants(), { target: { value: path } });
      fireEvent.click(saveButton());
      expect(screen.getByRole("alert").textContent, path).toBe(SKILLS_SAID.invariants);
    }
    expect(put(calls)).toEqual([]);
  });

  it("counts a long path and refuses it, cutting nothing that was pasted", async () => {
    const calls = await openSkills({ [`GET ${KEY}`]: { status: 200, body: data() } });
    expect(invariants().hasAttribute("maxlength")).toBe(false);
    const long = `docs/${"a".repeat(200)}.md`;
    fireEvent.change(invariants(), { target: { value: long } });
    expect(invariants().value).toBe(long);
    expect(screen.getByText(`${long.length} / 200`)).toBeTruthy();
    expect(screen.getByText(/It is longer than 200 characters: shorten it to save\./)).toBeTruthy();
    fireEvent.click(saveButton());
    expect(screen.getByRole("alert").textContent).toBe(SKILLS_SAID.invariants);
    expect(put(calls)).toEqual([]);
  });

  it("shows the server's refusal under Save, word for word", async () => {
    const sentence = "Another save of these settings came first. Read them again and save once more.";
    await openSkills({ [`GET ${KEY}`]: { status: 200, body: data() }, [`PUT ${KEY}`]: { status: 409, body: { error: sentence } } });
    fireEvent.change(invariants(), { target: { value: "RULES.md" } });
    fireEvent.click(saveButton());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(sentence);
    // Under Save.
    expect(saveButton().compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("keeps what was typed when someone else saved first, says so, and reloads to theirs", async () => {
    const theirs = data();
    theirs.repos[0] = { ...theirs.repos[0]!, settings: { ...theirs.repos[0]!.settings, sameKindAllowed: true }, savedBy: "dev-kim", savedAt: ago(0), revision: "backend-2" };
    const calls = await openSkills({
      [`GET ${KEY}`]: [{ status: 200, body: data() }, { status: 200, body: theirs }],
      [`PUT ${KEY}`]: { status: 409, body: { error: SKILLS_STALE } },
    });
    fireEvent.change(invariants(), { target: { value: "RULES.md" } });
    fireEvent.click(saveButton());
    expect((await screen.findByRole("alert")).textContent).toBe("Someone else saved these settings while you had them open. Reload to see theirs.");
    expect(put(calls)[0]).toMatchObject({ revision: "backend-1" });
    // What the person typed stays until they reload.
    expect(invariants().value).toBe("RULES.md");
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(toggle(/same kind of model/).checked).toBe(true));
    expect(invariants().value).toBe("");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    expect(screen.getByText(/^Last saved by dev-kim just now\./)).toBeTruthy();
  });

  it("offers no Reload for another refusal", async () => {
    await openSkills({ [`GET ${KEY}`]: { status: 200, body: data() }, [`PUT ${KEY}`]: { status: 409, body: { error: "Another save of these settings came first. Read them again and save once more." } } });
    fireEvent.change(invariants(), { target: { value: "RULES.md" } });
    fireEvent.click(saveButton());
    await screen.findByRole("alert");
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
  });

  it("is read-only without a bucket, and says why", async () => {
    await openSkills({ [`GET ${KEY}`]: { status: 200, body: data({ canSave: false, whyNot: SKILLS_SAID.noBucket }) } });
    expect(screen.getByRole("alert").textContent).toBe(`These cannot be saved yet. ${SKILLS_SAID.noBucket}`);
    expect(invariants().matches(":disabled")).toBe(true);
    expect(saveButton()).toHaveProperty("disabled", true);
  });

  it("says when the settings cannot be read", async () => {
    await (async () => {
      signedIn();
      window.history.replaceState(null, "", "/settings?tab=skills");
      serve({ [`GET ${KEY}`]: { status: 500, body: { error: "the settings could not be read" } } });
      render(<SettingsPage params={{}} />);
    })();
    expect((await screen.findByRole("alert")).textContent).toMatch(/The skills' settings could not be read\./);
  });
});

describe("Settings → Skills, the repository's own skills", () => {
  const TWO = ownRead({
    skills: [
      { name: "api-change", description: "Change an endpoint: handler, validation and tests together.", path: ".claude/skills/api-change/SKILL.md", url: `${BLOB}/.claude/skills/api-change/SKILL.md` },
      { name: "migration", description: "Add a migration that can run on a live table.", path: ".claude/skills/db/SKILL.md", url: `${BLOB}/.claude/skills/db/SKILL.md` },
    ],
    agentsMd: `${BLOB}/AGENTS.md`,
    commands: 3,
  });
  const part = () => screen.getByRole("heading", { level: 3, name: "This repository's own skills" }).closest("section")!;

  it("lists each with its description and its file on GitHub, read-only, and says the order a run goes by", async () => {
    await openSkills({ [`GET ${KEY}`]: { status: 200, body: data() }, [`GET ${OWN("backend")}`]: ownReply("backend", TWO) });
    await within(part()).findByText("api-change");
    const own = part();
    expect(screen.getByText("Which skill a run uses: the one picked for the ticket, else this repository's own skill that fits, else the default skill below.")).toBeTruthy();
    expect(within(own).getByText("Change an endpoint: handler, validation and tests together.")).toBeTruthy();
    expect(within(own).getAllByText("Used when left to Autopilot")).toHaveLength(2);
    const file = within(own).getByRole("link", { name: /\.claude\/skills\/db\/SKILL\.md/ });
    expect(file.getAttribute("href")).toBe(`${BLOB}/.claude/skills/db/SKILL.md`);
    expect(file.getAttribute("target")).toBe("_blank");
    // Read-only: nothing in it changes anything.
    expect(within(own).queryAllByRole("switch")).toHaveLength(0);
    expect(within(own).queryAllByRole("textbox")).toHaveLength(0);
    // What else the branch gives a run, a line each; the commands counted, not listed.
    const lines = within(own).getByRole("list", { name: "Also from the repository" });
    expect([...lines.querySelectorAll("li")].map((line) => line.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "CLAUDE.md (opens in a new tab) at the root: every run reads it first.",
      "AGENTS.md (opens in a new tab) at the root: every run reads it next.",
      "3 commands in .claude/commands/: for people to call. Runs do not use them.",
    ]);
    expect(within(lines).getByRole("link", { name: /AGENTS\.md/ }).getAttribute("href")).toBe(`${BLOB}/AGENTS.md`);
    expect(within(own).queryByRole("alert")).toBeNull();
    // The default skill is what is left when none of them fits.
    expect(screen.getByText("Used when you leave the skill to Autopilot and none of this repository's own skills fits. Its rubrics judge every run.")).toBeTruthy();
  });

  it("says plainly when the repository has none, and the default skill's line agrees", async () => {
    await openSkills({ [`GET ${KEY}`]: { status: 200, body: data() } });
    const empty = await within(part()).findByText(/has no skills of its own/);
    expect(empty.textContent).toBe("This repository has no skills of its own (.claude/skills/). Runs use the default skill below, and follow its CLAUDE.md.");
    expect(screen.getByText("Used when you leave the skill to Autopilot and this repository has no skill of its own. Its rubrics judge every run.")).toBeTruthy();
  });

  it("says when the repository has no rules file either", async () => {
    await openSkills({ [`GET ${KEY}`]: { status: 200, body: data() }, [`GET ${OWN("backend")}`]: ownReply("backend", ownRead({ claudeMd: null })) });
    const empty = await within(part()).findByText(/has no skills of its own/);
    expect(empty.textContent).toBe("This repository has no skills of its own (.claude/skills/). Runs use the default skill below.");
    expect(within(part()).getByText(/runs have no repository rules to follow/).textContent).toBe("No CLAUDE.md or AGENTS.md at the root: runs have no repository rules to follow.");
  });

  it("reads each repository's own when it is picked", async () => {
    const calls = await openSkills({ [`GET ${KEY}`]: { status: 200, body: data() }, [`GET ${OWN("mobile")}`]: ownReply("mobile", TWO) });
    await within(part()).findByText(/has no skills of its own/);
    fireEvent.change(pill("Repository"), { target: { value: "example-org/example-mobile" } });
    expect(await within(part()).findByText("migration")).toBeTruthy();
    expect(calls.filter((call) => call.url.startsWith("/api/settings/skills/repos/")).map((call) => call.url)).toEqual([OWN("backend"), OWN("mobile")]);
  });

  it("says in one line when GitHub cannot be read, with when it was last read, and keeps that read", async () => {
    const last = { ...TWO, at: ago(14 * 60_000) };
    await openSkills({ [`GET ${KEY}`]: { status: 200, body: data() }, [`GET ${OWN("backend")}`]: ownReply("backend", last, true) });
    const alert = await within(part()).findByRole("alert");
    expect(alert.textContent).toBe("GitHub could not be read. Showing what was read 14 min ago.Retry");
    expect(within(part()).getByText("api-change")).toBeTruthy();
  });

  it("says when GitHub has never been read, and Retry asks again", async () => {
    const calls = await openSkills({
      [`GET ${KEY}`]: { status: 200, body: data() },
      [`GET ${OWN("backend")}`]: [ownReply("backend", null, true), ownReply("backend", TWO)],
    });
    const alert = await within(part()).findByRole("alert");
    expect(alert.textContent).toBe("GitHub could not be read, so this repository's own skills are not known yet.Retry");
    // Not known: the default skill's line says both cases.
    expect(screen.getByText("Used when you leave the skill to Autopilot and none of the repository's own skills fits, or it has none. Its rubrics judge every run.")).toBeTruthy();
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await within(part()).findByText("api-change")).toBeTruthy();
    await waitFor(() => expect(within(part()).queryByRole("alert")).toBeNull());
    expect(calls.filter((call) => call.url === OWN("backend")).length).toBeGreaterThanOrEqual(2);
  });

  it("leaves the part out for a server from before it", async () => {
    await openSkills({ [`GET ${KEY}`]: { status: 200, body: data() }, [`GET ${OWN("backend")}`]: { status: 404, body: { error: "not found" } } });
    await waitFor(() => expect(screen.getByText(/none of the repository's own skills fits, or it has none/)).toBeTruthy());
    expect(screen.queryByRole("heading", { level: 3, name: "This repository's own skills" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("Settings → Skills for a member (Team, step 4)", () => {
  it("reads the library and each repository's settings, with nothing that changes them", async () => {
    signedIn();
    window.history.replaceState(null, "", "/settings?tab=skills");
    serve({ [`GET ${KEY}`]: { status: 200, body: data({ canSave: false, whyNot: SKILLS_SAID.adminsOnly }) } });
    render(
      <SignedInProvider value={{ login: "sample-dev", name: null, avatarUrl: null, role: "member" }}>
        <SettingsPage params={{}} />
      </SignedInProvider>,
    );
    await screen.findByRole("heading", { level: 2, name: "Library" });
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Your account", "Skills"]);
    expect(screen.getByText(SKILLS_SAID.adminsOnly)).toBeTruthy();
    expect(screen.queryByRole("link", { name: /Add a skill/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^(Save|Saving)$/ })).toBeNull();
    expect(screen.queryByText(/These cannot be saved yet/)).toBeNull();
    // The settings are there to read.
    expect(pill("Default skill").matches(":disabled")).toBe(true);
  });
});
