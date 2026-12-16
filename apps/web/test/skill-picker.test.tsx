// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoSkills, RunEvent, SkillLine as Line, TicketView } from "../src/api/types";
import { SkillLine } from "../src/screens/run/SkillLine";
import { SendSheet } from "../src/screens/send/SendSheet";
import { NOW, resetBrowser, serve, shellData, signedIn, type Call } from "./support";

/**
 * The Send sheet's skill picker with Autopilot's library (docs/design/README.md, "Skills: the
 * library, roles and reviews"), and the run page's line on the skill a run uses.
 */

const LINEAR = "https://example.com/linear";
const SUMMARY = "A feature or a fix: ask once, plan against the invariants, write alone, test with no new failures.";

function ticketView(over: Partial<TicketView> = {}): TicketView {
  return {
    key: "ENG-616",
    title: "[FE-RN] Merge the two notification services",
    description: "Keep one service and move every caller to it.",
    url: `${LINEAR}/ENG-616`,
    repo: "mobile",
    readiness: "ready",
    reason: "Has acceptance criteria",
    closed: false,
    labelled: false,
    generatedAt: new Date(NOW).toISOString(),
    ...over,
  };
}

const skillsOf = (over: Partial<RepoSkills> = {}): RepoSkills => ({
  repo: "mobile",
  skills: [{ name: "ui-review", description: "Check a screen against the design." }],
  library: [{ name: "ap-feature", summary: SUMMARY }],
  defaultSkill: "ap-feature",
  author: { model: "claude-opus-5-5", effort: "max" },
  generatedAt: new Date(NOW).toISOString(),
  ...over,
});

let calls: Call[] = [];

function server(skills: RepoSkills, ticket = ticketView()) {
  calls = serve({
    "GET /api/shell": { status: 200, body: shellData() },
    [`GET /api/tickets/${ticket.key}`]: { status: 200, body: ticket },
    [`GET /api/repos/${ticket.repo}/skills`]: { status: 200, body: skills },
    "POST /api/send": { status: 200, body: { ok: true } },
  });
}

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => {});
}

async function sheet(key = "ENG-616") {
  render(<SendSheet ticketKey={key} onStarted={vi.fn()} />);
  await settle();
}

const pill = (name: string) => screen.getByRole("combobox", { name }) as HTMLSelectElement;
const sent = () => JSON.parse(calls.find((call) => call.url === "/api/send")?.body ?? "null") as Record<string, unknown>;
const startRun = () => screen.getByRole("button", { name: /Start run|Sending/ });

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
  signedIn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetBrowser();
});

describe("the skill picker, with Autopilot's skills", () => {
  it("offers Autopilot decides first, then Autopilot's skills and the repository's under their headings", async () => {
    server(skillsOf());
    await sheet();
    const skill = pill("Skill");
    expect(skill.value).toBe("");
    expect(skill.options[0]?.textContent).toBe("Skill: Autopilot decides");
    const groups = [...skill.querySelectorAll("optgroup")].map((group) => [
      group.label,
      [...group.querySelectorAll("option")].map((option) => option.textContent),
    ]);
    expect(groups).toEqual([
      ["Autopilot", ["Skill: ap-feature"]],
      ["This repository", ["Skill: ui-review"]],
    ]);
    // Each library skill's one line, under the pills for the pick, and on the option itself.
    expect(skill.querySelector("option[value='ap-feature']")?.getAttribute("title")).toBe(SUMMARY);
    expect(screen.getByText("Autopilot decides: Claude uses this repository's skill that fits, or else ap-feature.")).toBeTruthy();
    fireEvent.change(skill, { target: { value: "ap-feature" } });
    expect(screen.getByText(`ap-feature: ${SUMMARY}`)).toBeTruthy();
    fireEvent.click(startRun());
    await settle();
    expect(sent()).toEqual({ ticket: "ENG-616", model: "claude-opus-5-5", effort: "max", skill: "ap-feature" });
  });

  it("works for a repository with no skills of its own: Autopilot's group alone", async () => {
    server(skillsOf({ repo: "web", skills: [] }), ticketView({ key: "ENG-931", repo: "web" }));
    await sheet("ENG-931");
    const skill = pill("Skill");
    expect([...skill.querySelectorAll("optgroup")].map((group) => group.label)).toEqual(["Autopilot"]);
    expect(screen.getByText("Autopilot decides: this repository has no skills of its own, so the run uses ap-feature.")).toBeTruthy();
  });

  it("offers no library skill the repository has switched off, and no pill when nothing is left", async () => {
    server(skillsOf({ skills: [], library: [] }));
    await sheet();
    expect(screen.queryByRole("combobox", { name: "Skill" })).toBeNull();
    expect(pill("Model")).toBeTruthy();
  });

  it("starts Model and Effort from the repository's author binding, and the person's pick wins", async () => {
    server(skillsOf({ author: { model: "claude-sonnet-5-5", effort: "high" } }));
    await sheet();
    expect(pill("Model").value).toBe("claude-sonnet-5-5");
    expect(pill("Effort").value).toBe("high");
    fireEvent.change(pill("Effort"), { target: { value: "max" } });
    await settle();
    expect(pill("Effort").value).toBe("max");
    fireEvent.click(startRun());
    await settle();
    expect(sent()).toEqual({ ticket: "ENG-616", model: "claude-sonnet-5-5", effort: "max" });
  });

  it("keeps the default where the server sends no binding, as one from before does", async () => {
    server({ repo: "mobile", skills: [{ name: "ui-review", description: "x" }], generatedAt: new Date(NOW).toISOString() });
    await sheet();
    expect(pill("Model").value).toBe("claude-opus-5-5");
    expect([...pill("Skill").querySelectorAll("optgroup")].map((group) => group.label)).toEqual(["This repository"]);
  });
});

describe("the run page's line on the skill", () => {
  const ROLES = { author: "Opus 5.5 · Max effort", planReviewer: "Codex · High effort", codeReviewer: "Codex · High effort" };
  const event = (line: Line, seq = 3): RunEvent => ({
    v: 1,
    seq,
    ts: new Date(NOW).toISOString(),
    runId: "a1b2c3d4e5f6",
    phase: 0,
    kind: "run",
    title: "Claude Code uses Autopilot's skill ap-feature",
    skillLine: line,
    doing: "Preparing the agent's copy",
  });

  it("says which skill the run uses, and who writes and reviews", () => {
    const line: Line = { skill: "ap-feature", owner: "autopilot", why: "default", fallback: null, rubric: "ap-feature", missed: null, ...ROLES };
    const { container } = render(<SkillLine events={[event(line)]} />);
    expect(container.textContent).toBe(
      "Uses Autopilot's skill ap-feature. Written by Opus 5.5 · Max effort. Plan and code reviewed by Codex · High effort, with ap-feature's rubrics.",
    );
  });

  it("says first, and apart, that the ticket's pick was not used, and why", () => {
    const line: Line = { skill: "ap-feature", owner: "autopilot", why: "default", fallback: null, rubric: "ap-feature", missed: { skill: "ap-bugfix", why: "off" }, ...ROLES };
    const { container } = render(<SkillLine events={[event(line)]} />);
    expect(container.querySelector(".run-skill-line__missed")?.textContent).toBe(
      "The skill ap-bugfix picked for this ticket is switched off for this repository.",
    );
    expect(container.textContent).toMatch(/^The skill ap-bugfix picked for this ticket is switched off for this repository\. Uses Autopilot's skill ap-feature\./);
  });

  it("shows nothing for a run from before skills were Autopilot's", () => {
    const { container } = render(<SkillLine events={[]} />);
    expect(container.textContent).toBe("");
  });
});

describe("the Imported group (skills from outside, step 5)", () => {
  const COMMIT = "8b41d07c2e9f1a3b5d7c9e0f2a4b6c8d0e1f3a5b";
  const SAFE = { name: "safe-migrations", summary: "Write a database migration that can run on a live table without stopping it.", source: "example-org/agent-skills", commit: COMMIT };
  const groupsOf = (skill: HTMLSelectElement) =>
    [...skill.querySelectorAll("optgroup")].map((group) => [group.label, [...group.querySelectorAll("option")].map((option) => option.textContent)]);

  it("sits between Autopilot and This repository, and its line names the source and commit", async () => {
    server(skillsOf({ imported: [SAFE] }));
    await sheet();
    const skill = pill("Skill");
    expect(groupsOf(skill)).toEqual([
      ["Autopilot", ["Skill: ap-feature"]],
      ["Imported", ["Skill: safe-migrations"]],
      ["This repository", ["Skill: ui-review"]],
    ]);
    fireEvent.change(skill, { target: { value: "safe-migrations" } });
    expect(
      screen.getByText(
        "safe-migrations, imported from example-org/agent-skills at 8b41d07: Write a database migration that can run on a live table without stopping it.",
      ),
    ).toBeTruthy();
    fireEvent.click(startRun());
    await settle();
    expect(sent()).toEqual({ ticket: "ENG-616", model: "claude-opus-5-5", effort: "max", skill: "safe-migrations" });
  });

  it("shows only when there is one, and leaves out one not well formed or named as the repository's own", async () => {
    server(skillsOf({ imported: [{ ...SAFE, commit: "abc" }, { ...SAFE, name: "ui-review" }] }));
    await sheet();
    expect(groupsOf(pill("Skill")).map(([label]) => label)).toEqual(["Autopilot", "This repository"]);
  });

  it("names the default import in the line for Autopilot decides, and what the run falls to without it", async () => {
    server(skillsOf({ imported: [SAFE], defaultImport: "safe-migrations" }));
    await sheet();
    expect(
      screen.getByText("Autopilot decides: Claude uses this repository's skill that fits, or else the imported skill safe-migrations, or ap-feature when it cannot be given."),
    ).toBeTruthy();
    cleanup();
    server(skillsOf({ repo: "web", skills: [], imported: [SAFE], defaultImport: "safe-migrations" }), ticketView({ key: "ENG-931", repo: "web" }));
    await sheet("ENG-931");
    expect(
      screen.getByText("Autopilot decides: this repository has no skills of its own, so the run uses the imported skill safe-migrations, or ap-feature when it cannot be given."),
    ).toBeTruthy();
  });

  it("says on the run page a picked import as drawn, and a missed one once, first", () => {
    const ROLES = { author: "Opus 5.5 · Max effort", planReviewer: "Codex · High effort", codeReviewer: "Codex · High effort" };
    const event = (line: Line): RunEvent => ({
      v: 1,
      seq: 3,
      ts: new Date(NOW).toISOString(),
      runId: "a1b2c3d4e5f6",
      phase: 0,
      kind: "run",
      title: "Claude Code uses the imported skill safe-migrations",
      skillLine: line,
      doing: "",
    });
    const imported = [{ name: "safe-migrations", source: "example-org/agent-skills", commit: COMMIT }];
    const used: Line = { skill: "safe-migrations", owner: "imported", why: "picked", fallback: null, rubric: "ap-feature", missed: null, imported, ...ROLES };
    const skillEvent = { ...event(used), seq: 5, title: "Using the safe-migrations skill", skill: "safe-migrations", skillLine: undefined };
    const { container, unmount } = render(<SkillLine events={[event(used), skillEvent]} />);
    expect(container.textContent).toBe(
      "Uses the imported skill safe-migrations, from example-org/agent-skills at 8b41d07. Written by Opus 5.5 · Max effort. Plan and code reviewed by Codex · High effort, with ap-feature's rubrics.",
    );
    unmount();
    const missed: Line = {
      skill: "ap-feature",
      owner: "autopilot",
      why: "default",
      fallback: null,
      rubric: "ap-feature",
      missed: { skill: "safe-migrations", why: "relay" },
      importsLeftOut: [{ name: "safe-migrations", why: "relay" }],
      ...ROLES,
    };
    const again = render(<SkillLine events={[event(missed)]} />);
    expect([...again.container.querySelectorAll(".run-skill-line__missed")].map((one) => one.textContent)).toEqual([
      "The imported skill safe-migrations picked for this ticket was left out: in this run Claude's sign-in is within the agent's reach.",
    ]);
    expect(again.container.textContent?.match(/left out/g)).toHaveLength(1);
  });
});
