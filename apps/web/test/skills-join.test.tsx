// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIBRARY_SKILLS, SKILLS_SAID, bindingName, bindingsRefusal, defaultRepoSkillSettings } from "@autopilot/core/screens";
import type { RepoSkills, RunEventsPage, SkillsSettingsData, TicketView } from "../src/api/types";
import { ResourceProvider } from "../src/api/resource";
import { SendSheet } from "../src/screens/send/SendSheet";
import { SettingsPage } from "../src/screens/settings/SettingsPage";
import { NOW, resetBrowser, serve, shellData, signedIn, type Call } from "./support";

/**
 * Where Settings → Skills meets the Send sheet's picker and the run page: a refusal is said in the
 * server's own sentence, a skill switched off while the sheet is open is not sent, and the sample
 * shows one library and one set of settings on every page.
 */

const SENTENCE = bindingsRefusal(
  { ...defaultRepoSkillSettings().bindings, author: { model: "claude-opus-5-5", effort: "max" }, codeReviewer: { model: "claude-sonnet-5-5", effort: "high" } },
  false,
)!;

const ticket: TicketView = {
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
};

const skillsOf = (over: Partial<RepoSkills> = {}): RepoSkills => ({
  repo: "mobile",
  skills: [],
  library: [
    { name: "ap-feature", summary: "A feature or a fix." },
    { name: "ap-bug", summary: "A bug, reproduced in a failing test first." },
  ],
  defaultSkill: "ap-feature",
  author: { model: "claude-opus-5-5", effort: "max" },
  generatedAt: new Date(NOW).toISOString(),
  ...over,
});

let calls: Call[] = [];
const sends = () => calls.filter((call) => call.url === "/api/send").map((call) => JSON.parse(call.body ?? "null") as Record<string, unknown>);
const pill = (name: string) => screen.getByRole("combobox", { name }) as HTMLSelectElement;
const startRun = () => screen.getByRole("button", { name: /Start run|Sending/ });

async function settle() {
  for (let i = 0; i < 8; i++) await act(async () => {});
}

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
  signedIn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetBrowser();
});

describe("the Send sheet, against Settings → Skills", () => {
  it("shows a refusal in the server's own sentence, and keeps its own words for a terse one", async () => {
    calls = serve({
      "GET /api/shell": { status: 200, body: shellData() },
      "GET /api/tickets/ENG-616": { status: 200, body: ticket },
      "GET /api/repos/mobile/skills": { status: 200, body: skillsOf() },
      "POST /api/send": [
        { status: 400, body: { error: SENTENCE } },
        { status: 400, body: { error: "name one of the team's tickets" } },
      ],
    });
    render(<SendSheet ticketKey="ENG-616" onStarted={vi.fn()} />);
    await settle();
    fireEvent.click(startRun());
    await settle();
    expect(screen.getByText(`ENG-616 was not sent. ${SENTENCE}`)).toBeTruthy();
    expect(screen.queryByText(/answered with an error/)).toBeNull();
    fireEvent.click(startRun());
    await settle();
    expect(screen.getByText("ENG-616 was not sent. The server answered with an error (400).")).toBeTruthy();
  });

  it("follows a save seen while it is open: Model and Effort from the new author, and a skill switched off is not sent", async () => {
    const onStarted = vi.fn();
    calls = serve({
      "GET /api/shell": { status: 200, body: shellData() },
      "GET /api/tickets/ENG-616": { status: 200, body: ticket },
      // Read again once something changed: Settings switched ap-bug off and made Sonnet the author.
      "GET /api/repos/mobile/skills": [
        { status: 200, body: skillsOf() },
        { status: 200, body: skillsOf({ library: [{ name: "ap-feature", summary: "A feature or a fix." }], author: { model: "claude-sonnet-5-5", effort: "high" } }) },
      ],
      "POST /api/send": [{ status: 400, body: { error: SENTENCE } }, { status: 200, body: { ok: true } }],
    });
    // As in the signed-in app, whose regions read again once anything changed.
    render(
      <ResourceProvider>
        <SendSheet ticketKey="ENG-616" onStarted={onStarted} />
      </ResourceProvider>,
    );
    await settle();
    expect(pill("Model").value).toBe("claude-opus-5-5");
    fireEvent.change(pill("Skill"), { target: { value: "ap-bug" } });
    // The refusal is an answer: the sheet reads again, and finds the save.
    fireEvent.click(startRun());
    await settle();
    expect(pill("Model").value).toBe("claude-sonnet-5-5");
    expect(pill("Effort").value).toBe("high");
    expect(pill("Skill").value).toBe("");
    expect(screen.getByText(/^Autopilot decides: this repository has no skills of its own, so the run uses ap-feature\.$/)).toBeTruthy();
    fireEvent.click(startRun());
    await settle();
    expect(sends().at(-1)).toEqual({ ticket: "ENG-616", model: "claude-sonnet-5-5", effort: "high" });
    expect(onStarted).toHaveBeenCalled();
  });
});

describe("the sample, the same library and settings on every page", () => {
  const ask = async (method: string, address: string, body?: unknown) => {
    const { answer } = await import("../src/sample/server");
    return (await answer(method, address, body)) as { status: number; body: any };
  };

  it("offers in the picker what Settings shows, and the run page names the same skill and author", async () => {
    const settings = (await ask("GET", "/api/settings/skills")).body as SkillsSettingsData;
    expect(settings.repos.map((row) => row.repo)).toEqual(["example-org/backend", "example-org/mobile", "example-org/web"]);
    for (const row of settings.repos) {
      const list = (await ask("GET", `/api/repos/${row.key}/skills`)).body as RepoSkills;
      expect(list.library?.map((skill) => skill.name), row.repo).toEqual(settings.library.map((skill) => skill.name).filter((name) => !row.settings.off.includes(name)));
      expect(list.defaultSkill, row.repo).toBe(row.settings.defaultSkill);
      expect(list.author, row.repo).toEqual(row.settings.bindings.author);
    }
    const mobile = settings.repos.find((row) => row.key === "mobile")!;
    const runs = (await ask("GET", "/api/tickets/ENG-941/runs")).body;
    const events = (await ask("GET", `/api/runs/${runs.earlier[0].runId}/events`)).body as RunEventsPage;
    const line = events.events.find((event) => event.skillLine)!.skillLine!;
    expect(line.skill).toBe(mobile.settings.defaultSkill);
    expect(line.author).toBe(bindingName(mobile.settings.bindings.author));
    expect(line.codeReviewer).toBe(bindingName(mobile.settings.bindings.codeReviewer));
    expect(runs.earlier[0].claude).toEqual(mobile.settings.bindings.author);

    // A save in the sample's Settings is what its Send sheet offers next.
    const saved = await ask("PUT", "/api/settings/skills", { repo: mobile.repo, settings: defaultRepoSkillSettings() });
    expect(saved.status).toBe(200);
    const after = (await ask("GET", "/api/repos/mobile/skills")).body as RepoSkills;
    expect(after.library?.map((skill) => skill.name)).toEqual(["ap-feature", "ap-bug"]);
    expect(after.author).toEqual(defaultRepoSkillSettings().bindings.author);
  });

  it("gives each area's own tickets their own run page: the reviews', the skill line's, and any other ticket's", async () => {
    // The reviewed run: its plan and code review cards, and what became of the findings.
    const reviewed = (await ask("GET", "/api/tickets/ENG-911/runs")).body;
    expect(reviewed.ticket.title).toBe("Limit sign-in attempts per account and per address");
    expect(reviewed.current).toBeNull();
    const reviews = (await ask("GET", `/api/runs/${reviewed.earlier[0].runId}/events`)).body as RunEventsPage;
    expect(reviews.events.filter((event) => event.reviewCard).length).toBeGreaterThanOrEqual(3);
    expect(reviews.events.some((event) => event.title === "What became of the code review's findings")).toBe(true);
    // The run with no review says why.
    const unreviewed = (await ask("GET", "/api/tickets/ENG-901/runs")).body;
    const none = (await ask("GET", `/api/runs/${unreviewed.earlier[0].runId}/events`)).body as RunEventsPage;
    expect(none.events.some((event) => event.title === "Codex did not review the change")).toBe(true);
    // The skill line's run still names its skill, and a ticket no area knows gets the live run.
    const lined = (await ask("GET", "/api/tickets/ENG-940/runs")).body;
    const line = (await ask("GET", `/api/runs/${lined.earlier[0].runId}/events`)).body as RunEventsPage;
    expect(line.events.some((event) => event.skillLine)).toBe(true);
    const other = (await ask("GET", "/api/tickets/ENG-917/runs")).body;
    expect(other.current).not.toBeNull();
  });

  it("keeps the made-up second skill in the sample: the real library has none of it", () => {
    expect(LIBRARY_SKILLS.map((skill) => skill.name)).not.toContain("ap-bug");
  });

  it("checks Start run as the server does, and can show a refusal", async () => {
    expect((await ask("POST", "/api/send", { ticket: "ENG-942", model: "claude-opus-5-5", effort: "max" })).status).toBe(200);
    window.history.replaceState(null, "", "/?sample=refused");
    const refused = await ask("POST", "/api/send", { ticket: "ENG-942", model: "claude-opus-5-5", effort: "max" });
    window.history.replaceState(null, "", "/");
    expect(refused).toEqual({ status: 400, body: { error: SENTENCE } });
  });
});

describe("Settings → Skills, when what was kept cannot be read", () => {
  const tab = async (body: SkillsSettingsData) => {
    window.history.replaceState(null, "", "/settings?tab=skills");
    serve({ "GET /api/settings/skills": { status: 200, body } });
    render(<SettingsPage params={{}} />);
    await screen.findByRole("heading", { level: 2, name: "Library" });
  };
  const read = async () => (await (await import("../src/sample/server")).answer("GET", "/api/settings/skills")).body as SkillsSettingsData;

  it("says so in one calm line: every repository has the defaults until the next save", async () => {
    await tab({ ...(await read()), unreadable: true });
    expect(screen.getByText(SKILLS_SAID.keptUnreadable)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says nothing of it otherwise", async () => {
    await tab(await read());
    expect(screen.queryByText(SKILLS_SAID.keptUnreadable)).toBeNull();
  });
});
