// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TicketView } from "../src/api/types";
import { SendSheet } from "../src/screens/send/SendSheet";
import { NOW, held, resetBrowser, serve, shellData, signedIn, type Call, type Reply } from "./support";

/**
 * The Send sheet: what sending a ticket to Autopilot will do, then Start run. Against a
 * stand-in server; nothing here calls Linear.
 */

const LINEAR = "https://example.com/linear";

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

let calls: Call[] = [];

/** The repository's skills and settings, as the sheet reads them for a ticket of one repository. */
const NO_SKILLS = { status: 200, body: { repo: "mobile", skills: [], generatedAt: new Date(NOW).toISOString() } };

function server(routes: Record<string, Reply | Reply[]> = {}) {
  calls = serve({
    "GET /api/shell": { status: 200, body: shellData() },
    "GET /api/tickets/ENG-616": { status: 200, body: ticketView() },
    "GET /api/repos/mobile/skills": NO_SKILLS,
    "POST /api/send": { status: 200, body: { ok: true } },
    ...routes,
  });
}

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => {});
}

async function sheet(ticketKey = "ENG-616") {
  const started = vi.fn();
  render(<SendSheet ticketKey={ticketKey} onStarted={started} />);
  await settle();
  return { started, region: screen.getByRole("region") };
}

const startRun = () => screen.getByRole("button", { name: /Start run|Sending/ });

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
  signedIn();
});

afterEach(() => {
  cleanup();
  resetBrowser();
});

describe("the Send sheet", () => {
  it("says what Send will do with a ticket that names its repository", async () => {
    server();
    const { region } = await sheet();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Send to Autopilot: [FE-RN] Merge the two notification services",
    );
    expect(within(region).getByRole("link", { name: /ENG-616 in Linear/ }).getAttribute("href")).toBe(
      `${LINEAR}/ENG-616`,
    );
    expect(region.textContent).toContain("app");
    expect(within(region).getByText("Ready · Has acceptance criteria")).toBeTruthy();
    const steps = within(within(region).getByRole("list")).getAllByRole("listitem");
    expect(steps.map((step) => step.textContent)).toEqual([
      "Claude Code works on the ticket in app, in a worker of its own, as a session you can follow on this page.",
      "If anything is unclear, Claude asks you here and waits for your answer. The question shows in Needs you too.",
      "Codex reviews its plan before any code is written. Then it makes the change and runs the repository's checks.",
      "It opens a pull request, which Codex reviews too. Nothing merges without you.",
    ]);
    // The reviews do not hold the run, and the sheet says so (see the worker's plan-review step).
    expect(region.textContent).toContain(
      "If there is no time for a review, or Codex cannot give one, the run says so and goes on.",
    );
    expect(region.textContent).toContain("Uses 1 of 2 agent slots on your Claude subscription. 1 in use now.");
    expect(startRun()).toHaveProperty("disabled", false);
  });

  it("says that a quick repository check comes first for a ticket that names no repository", async () => {
    server({ "GET /api/tickets/ENG-616": { status: 200, body: ticketView({ repo: null, title: "Invite by phone" }) } });
    const { region } = await sheet();
    expect(region.textContent).toContain("A quick check picks the repositories");
    expect(within(region).getAllByRole("listitem").map((step) => step.textContent)).toEqual([
      "A quick check finds which repositories the ticket needs. If it cannot tell, it asks you to pick, in Needs you.",
      "Each repository then gets a session of its own, in turn: Claude asks you here when anything is unclear.",
      "Codex reviews each session's plan before any code is written.",
      "Each part opens a pull request, which Codex reviews too. Nothing merges without you.",
    ]);
    expect(region.textContent).toContain("If there is no time for a review, or Codex cannot give one, the run says so and goes on.");
  });

  it("tells the truth about the plan and the questions with Settings, Runs' switches on", async () => {
    server({ "GET /api/shell": { status: 200, body: { ...shellData(), runAuto: { approvePlans: true, takeRecommended: true } } } });
    const { region } = await sheet();
    expect(within(region).getAllByRole("listitem").map((step) => step.textContent)).toEqual([
      "Claude Code works on the ticket in app, in a worker of its own, as a session you can follow on this page.",
      "If anything is unclear, Claude asks. When it recommends an answer, Autopilot takes it without waiting; any other question waits for you here, and shows in Needs you too.",
      "Codex reviews its plan before any code is written, and the plan is approved once Codex has reviewed it. Then it makes the change and runs the repository's checks.",
      "It opens a pull request, which Codex reviews too. Nothing merges without you.",
    ]);
  });

  it("says only what the one switch that is on changes, for a ticket that names no repository", async () => {
    server({
      "GET /api/shell": { status: 200, body: { ...shellData(), runAuto: { approvePlans: true, takeRecommended: false } } },
      "GET /api/tickets/ENG-616": { status: 200, body: ticketView({ repo: null, title: "Invite by phone" }) },
    });
    const { region } = await sheet();
    expect(within(region).getAllByRole("listitem").map((step) => step.textContent)).toEqual([
      "A quick check finds which repositories the ticket needs. If it cannot tell, it asks you to pick, in Needs you.",
      "Each repository then gets a session of its own, in turn: Claude asks you here when anything is unclear.",
      "Codex reviews each session's plan before any code is written, and the plan is approved once Codex has reviewed it.",
      "Each part opens a pull request, which Codex reviews too. Nothing merges without you.",
    ]);
  });

  it("says Autopilot merges what is ready while Merge automatically is on", async () => {
    server({ "GET /api/shell": { status: 200, body: { ...shellData(), runAuto: { approvePlans: false, takeRecommended: false, autoMerge: true } } } });
    const { region } = await sheet();
    expect(within(region).getAllByRole("listitem").at(-1)?.textContent).toBe(
      "It opens a pull request, which Codex reviews too. Autopilot merges it once Codex has approved the code and every check has passed; anything else waits for you.",
    );
  });

  it("puts the label on with Start run, then hands on to the run", async () => {
    const answer = held();
    server({ "POST /api/send": answer.reply });
    const { started } = await sheet();
    fireEvent.click(startRun());
    await settle();
    expect(startRun().textContent).toBe("Sending");
    expect(startRun().getAttribute("aria-disabled")).toBe("true");
    // A second press while it starts sends nothing more.
    fireEvent.click(startRun());
    expect(calls.filter((call) => call.url === "/api/send")).toHaveLength(1);
    // Nobody picked: the default goes with it, Opus 5.6 at max effort.
    expect(JSON.parse(calls.find((call) => call.url === "/api/send")?.body ?? "null")).toEqual({
      ticket: "ENG-616",
      model: "claude-opus-5-6",
      effort: "max",
    });
    answer.give({ status: 200, body: { ok: true, already: false } });
    await settle();
    expect(started).toHaveBeenCalledWith(false);
  });

  it("puts the model, effort and skill on Start run's line, and sends the skill picked", async () => {
    server({
      "GET /api/repos/mobile/skills": {
        status: 200,
        body: {
          repo: "mobile",
          skills: [
            { name: "feature-task", description: "Implement one ticket end to end." },
            { name: "ui-review", description: "Check a screen against the design." },
          ],
          generatedAt: new Date(NOW).toISOString(),
        },
      },
    });
    await sheet();
    // One line: Start run, Cancel, then the three pills.
    const line = startRun().parentElement!;
    for (const name of ["Model", "Effort", "Skill"]) expect(within(line).getByRole("combobox", { name })).toBeTruthy();
    expect(screen.getByText("ENG-616 in Linear").parentElement?.querySelector("select")).toBeNull();
    const skill = screen.getByRole("combobox", { name: "Skill" }) as HTMLSelectElement;
    expect(skill.value).toBe("");
    expect([...skill.options].map((option) => option.textContent)).toEqual([
      "Skill: Autopilot decides",
      "Skill: feature-task",
      "Skill: ui-review",
    ]);
    fireEvent.change(skill, { target: { value: "ui-review" } });
    fireEvent.click(startRun());
    await settle();
    expect(JSON.parse(calls.find((call) => call.url === "/api/send")?.body ?? "null")).toEqual({
      ticket: "ENG-616",
      model: "claude-opus-5-6",
      effort: "max",
      skill: "ui-review",
    });
  });

  it("leaves the skill to Autopilot unless one is picked, and shows no skill pill where there is nothing to pick", async () => {
    server({
      "GET /api/repos/mobile/skills": {
        status: 200,
        body: { repo: "mobile", skills: [{ name: "feature-task", description: "One ticket." }], generatedAt: new Date(NOW).toISOString() },
      },
    });
    await sheet();
    const skill = screen.getByRole("combobox", { name: "Skill" }) as HTMLSelectElement;
    fireEvent.change(skill, { target: { value: "feature-task" } });
    fireEvent.change(skill, { target: { value: "" } });
    fireEvent.click(startRun());
    await settle();
    expect(JSON.parse(calls.find((call) => call.url === "/api/send")?.body ?? "null")).not.toHaveProperty("skill");
    cleanup();

    // A repository without skills, and a ticket a plan splits over repositories: no pill.
    server({ "GET /api/repos/mobile/skills": { status: 200, body: { repo: "mobile", skills: [], generatedAt: new Date(NOW).toISOString() } } });
    await sheet();
    expect(screen.queryByRole("combobox", { name: "Skill" })).toBeNull();
    expect(screen.getByRole("combobox", { name: "Model" })).toBeTruthy();
    cleanup();
    server({ "GET /api/tickets/ENG-616": { status: 200, body: ticketView({ repo: null, title: "Merge the two notification services" }) } });
    await sheet();
    expect(screen.queryByRole("combobox", { name: "Skill" })).toBeNull();
    expect(calls.some((call) => call.url.includes("/skills"))).toBe(false);
  });

  it("starts only once the repository's settings are read, and sends its author when nobody picked", async () => {
    const settings = held();
    server({ "GET /api/repos/mobile/skills": settings.reply });
    await sheet();
    // Until they are read, Model and Effort would be the product's default: nothing starts.
    expect(startRun()).toHaveProperty("disabled", true);
    expect(screen.getByRole("region").getAttribute("aria-busy")).toBe("true");
    settings.give({ status: 200, body: { ...NO_SKILLS.body, author: { model: "claude-sonnet-5-6", effort: "high" } } });
    await settle();
    expect(startRun()).toHaveProperty("disabled", false);
    expect((screen.getByRole("combobox", { name: "Model" }) as HTMLSelectElement).value).toBe("claude-sonnet-5-6");
    fireEvent.click(startRun());
    await settle();
    expect(JSON.parse(calls.find((call) => call.url === "/api/send")?.body ?? "null")).toEqual({ ticket: "ENG-616", model: "claude-sonnet-5-6", effort: "high" });
  });

  it("starts Model from the model that took the place of an author saved on one no longer offered, at its effort", async () => {
    // Settings saved before the upgrade, read by a server from before: Sonnet 5.5 at high.
    server({ "GET /api/repos/mobile/skills": { status: 200, body: { ...NO_SKILLS.body, author: { model: "claude-sonnet-5-5", effort: "high" } } } });
    await sheet();
    const model = screen.getByRole("combobox", { name: "Model" }) as HTMLSelectElement;
    expect([model.value, (screen.getByRole("combobox", { name: "Effort" }) as HTMLSelectElement).value]).toEqual(["claude-sonnet-5-6", "high"]);
    expect([...model.options].map((option) => option.textContent)).toEqual(["Opus 5.6", "Sonnet 5.6", "Haiku 5.5"]);
    expect(screen.queryByText(/Sonnet 5\.5/)).toBeNull();
    fireEvent.click(startRun());
    await settle();
    expect(JSON.parse(calls.find((call) => call.url === "/api/send")?.body ?? "null")).toEqual({ ticket: "ENG-616", model: "claude-sonnet-5-6", effort: "high" });
  });

  it("says so when the repository's settings cannot be read, and starts once Retry reads them", async () => {
    server({ "GET /api/repos/mobile/skills": [{ status: 500, body: { error: "boom" } }, { status: 200, body: { ...NO_SKILLS.body, author: { model: "claude-haiku-5-5", effort: "low" } } }] });
    await sheet();
    expect(startRun()).toHaveProperty("disabled", true);
    const notice = screen.getByText(/^The repository's settings could not be read, so the run cannot start yet\./);
    fireEvent.click(within(notice.closest("[role]") ?? notice.parentElement!).getByRole("button", { name: "Retry" }));
    await settle();
    expect(screen.queryByText(/^The repository's settings could not be read/)).toBeNull();
    expect(startRun()).toHaveProperty("disabled", false);
    fireEvent.click(startRun());
    await settle();
    expect(JSON.parse(calls.find((call) => call.url === "/api/send")?.body ?? "null")).toEqual({ ticket: "ENG-616", model: "claude-haiku-5-5", effort: "low" });
  });

  it("sends the model and effort picked beside Start run", async () => {
    server();
    await sheet();
    const model = screen.getByRole("combobox", { name: "Model" }) as HTMLSelectElement;
    const effort = screen.getByRole("combobox", { name: "Effort" }) as HTMLSelectElement;
    expect([model.value, effort.value]).toEqual(["claude-opus-5-6", "max"]);
    expect([...model.options].map((option) => option.textContent)).toEqual(["Opus 5.6", "Sonnet 5.6", "Haiku 5.5"]);
    expect([...effort.options].map((option) => option.textContent)).toEqual([
      "Max effort",
      "Extra high effort",
      "High effort",
      "Medium effort",
      "Low effort",
    ]);
    fireEvent.change(model, { target: { value: "claude-sonnet-5-6" } });
    fireEvent.change(effort, { target: { value: "high" } });
    fireEvent.click(startRun());
    await settle();
    expect(JSON.parse(calls.find((call) => call.url === "/api/send")?.body ?? "null")).toEqual({
      ticket: "ENG-616",
      model: "claude-sonnet-5-6",
      effort: "high",
    });
  });

  it("offers no pick for a ticket that is with Autopilot already: its runs keep theirs", async () => {
    server({ "GET /api/tickets/ENG-616": { status: 200, body: ticketView({ labelled: true }) } });
    await sheet();
    expect(screen.queryByRole("combobox", { name: "Model" })).toBeNull();
    expect(screen.getByRole("button", { name: "Watch the run" })).toBeTruthy();
  });

  it("says why the ticket was not sent", async () => {
    server({ "POST /api/send": { status: 409, body: { error: "Autopilot is paused" } } });
    const { started } = await sheet();
    fireEvent.click(startRun());
    await settle();
    expect(screen.getByRole("alert").textContent).toBe(
      "ENG-616 was not sent. Autopilot is paused. Resume it to start new work.",
    );
    expect(started).not.toHaveBeenCalled();
    expect(startRun().textContent).toBe("Start run");
  });

  it("says so in the server's words when every agent slot filled up meanwhile", async () => {
    server({ "POST /api/send": { status: 409, body: { error: "busy", running: 2, limit: 2 } } });
    const { started } = await sheet();
    fireEvent.click(startRun());
    await settle();
    expect(screen.getByRole("alert").textContent).toBe(
      "ENG-616 was not sent. Every agent slot is in use. Send it when a run ends.",
    );
    expect(started).not.toHaveBeenCalled();
  });

  it("starts nothing that is closed, not a session's, or while Autopilot is paused or full", async () => {
    const cases: [Reply, Reply, string][] = [
      [{ status: 200, body: ticketView({ closed: true }) }, { status: 200, body: shellData() }, "The ticket is closed in Linear."],
      [
        { status: 200, body: ticketView({ readiness: "not_suitable", reason: "Infrastructure work" }) },
        { status: 200, body: shellData() },
        "Infrastructure stays out of Autopilot.",
      ],
      [
        { status: 200, body: ticketView({ readiness: "not_suitable", reason: "Split into 3 tickets" }) },
        { status: 200, body: shellData() },
        "Split into 3 tickets. Start those.",
      ],
      [
        { status: 200, body: ticketView({ readiness: "not_suitable", reason: "In progress in Linear" }) },
        { status: 200, body: shellData() },
        "In progress in Linear: someone has it.",
      ],
      [
        // A newer server's readiness, which this sheet does not know: not started, the reason said as it came.
        { status: 200, body: ticketView({ readiness: "later" as never, reason: "Waits for a design review" }) },
        { status: 200, body: shellData() },
        "Autopilot does not start this ticket: waits for a design review.",
      ],
      [
        { status: 200, body: ticketView() },
        { status: 200, body: shellData({ paused: true }) },
        "Autopilot is paused. Resume it to start new work.",
      ],
      [
        { status: 200, body: ticketView() },
        { status: 200, body: shellData({ slots: { used: 2, total: 2 } }) },
        "Every agent slot is in use: 2 of 2. Send it when a run ends.",
      ],
    ];
    for (const [ticket, shell, why] of cases) {
      server({ "GET /api/tickets/ENG-616": ticket, "GET /api/shell": shell });
      const { region } = await sheet();
      expect(startRun()).toHaveProperty("disabled", true);
      expect(within(region).getByRole("status").textContent).toBe(why);
      cleanup();
    }
  });

  it("starts a ticket that lacks details, and says Claude will ask for them: no Fix", async () => {
    for (const [reason, note] of [
      ["No acceptance criteria", "No acceptance criteria. Claude will ask what done means."],
      ["Too short to act on", "Too short to act on. Claude will ask what it needs."],
      ["Has Figma links, but Figma is not connected", "Links a Figma design, but Figma is not connected. Claude cannot open it, and will ask."],
    ]) {
      server({ "GET /api/tickets/ENG-616": { status: 200, body: ticketView({ readiness: "needs_input", reason }) } });
      const { region, started } = await sheet();
      expect(within(region).getByText(`Needs input · ${reason}`)).toBeTruthy();
      expect(region.textContent).toContain(note);
      expect(within(region).queryByRole("status")).toBeNull();
      expect(within(region).queryByRole("link", { name: /Fix/ })).toBeNull();
      expect(startRun()).toHaveProperty("disabled", false);
      fireEvent.click(startRun());
      await settle();
      expect(started).toHaveBeenCalledWith(false);
      cleanup();
    }
  });

  it("says why when the server will not start the ticket after all", async () => {
    server({ "POST /api/send": { status: 409, body: { error: "the ticket cannot start", reason: "Infrastructure work" } } });
    const { started } = await sheet();
    fireEvent.click(startRun());
    await settle();
    expect(screen.getByRole("alert").textContent).toBe(
      "ENG-616 was not sent. Autopilot does not start this ticket: it is in progress in Linear, split into parts, or infrastructure.",
    );
    expect(started).not.toHaveBeenCalled();
  });

  it("takes a ticket that is with Autopilot already straight to its run", async () => {
    server({ "GET /api/tickets/ENG-616": { status: 200, body: ticketView({ labelled: true }) } });
    const { region, started } = await sheet();
    expect(within(region).getByRole("status").textContent).toBe("The ticket is with Autopilot already.");
    fireEvent.click(within(region).getByRole("button", { name: "Watch the run" }));
    expect(started).toHaveBeenCalledWith(true);
    expect(calls.some((call) => call.url === "/api/send")).toBe(false);
  });

  it("says so when the ticket cannot be read, and reads it again on request", async () => {
    server({
      "GET /api/tickets/ENG-999": [
        { status: 404, body: { error: "no such ticket" } },
        { status: 200, body: ticketView({ key: "ENG-999" }) },
      ],
    });
    const { region } = await sheet("ENG-999");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Send ENG-999 to Autopilot");
    expect(within(region).getByRole("alert").textContent).toContain("Linear has no such ticket in the team.");
    fireEvent.click(within(region).getByRole("button", { name: "Try again" }));
    await settle();
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Send to Autopilot: [FE-RN] Merge the two notification services",
    );
  });

  it("says that the agent slots are not known when they cannot be read", async () => {
    server({ "GET /api/shell": { status: 502, body: { error: "upstream", connector: "AWS" } } });
    const { region } = await sheet();
    expect(region.textContent).toContain(
      "Uses 1 agent slot on your Claude subscription. How many are free is not known.",
    );
  });

  it("starts however many run when Settings sets no limit", async () => {
    server({ "GET /api/shell": { status: 200, body: shellData({ slots: { used: 7, total: null } }) } });
    const { region } = await sheet();
    expect(region.textContent).toContain(
      "Uses 1 agent slot on your Claude subscription. 7 in use now, with no limit on runs at once.",
    );
    expect(startRun()).toHaveProperty("disabled", false);
    expect(within(region).queryByRole("status")).toBeNull();
  });
});
