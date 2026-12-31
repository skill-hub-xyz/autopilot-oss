// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResourceProvider, type Resource } from "../src/api/resource";
import { SignedInProvider } from "../src/api/signed-in";
import type { Ask, PendingAsk, RunEvent, RunSummary, TicketRuns } from "../src/api/types";
import { getRunEvents } from "../src/screens/run/api";
import { REVIEWER_STEERS_NONE, RunView } from "../src/screens/run/Run";
import { RunPage } from "../src/screens/run/RunPage";
import { PARKED_WORDS, RESUMES_WORDS, autoLead, endWords } from "../src/screens/run/Session";
import {
  askedWords,
  skillWords,
  spanWords,
  transcriptOf,
  unshown,
  waitingOn,
  waitWords,
} from "../src/screens/run/transcript";
import {
  POLL_MS,
  type AnswerState,
  type MessagesState,
  type RunEventsState,
  type StopState,
  type TranscriptState,
} from "../src/screens/run/useRun";
import { MINUTE, NOW, ago, resetBrowser, serve, signedIn } from "./support";

/** A coding run as a live session: its questions, its plan, its answers and messages. Every name is made up. */

afterEach(() => {
  cleanup();
  resetBrowser();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const RUN = "6c4d2f1e0a93";
const KEY = "ENG-918";
const TITLE = "Tell a user how to get back to their project";
const PERSON = "lena-approver";
const QUESTION_ID = "a3f9c2e1b7d40";
const PLAN_ID = "a7c1d9e4b0001";

const QUESTIONS: Ask = {
  askId: QUESTION_ID,
  kind: "questions",
  questions: [
    {
      header: "First screen",
      question: "What should the user see first?",
      options: [
        { label: "A card", description: "On the welcome screen, while the code waits." },
        { label: "The project", description: "Straight in after sign-in." },
      ],
    },
    { question: "Which apps?", multiSelect: true, options: [{ label: "Web" }, { label: "iOS" }, { label: "Android" }] },
  ],
};

const PLAN: Ask = {
  askId: PLAN_ID,
  kind: "plan",
  plan: {
    summary: "Keep the project code through the install.",
    steps: ["Keep the code from the invite link.", "Show a Join your project card.", "Open the project after sign-in."],
    doneWhen: "A user from an invite lands in the project.",
    review: { verdict: "approved", note: "No backend change is needed." },
  },
};

let seq = 0;
function step(over: Partial<RunEvent> = {}): RunEvent {
  seq += 1;
  return { v: 1, seq, ts: ago(3 * MINUTE), runId: RUN, phase: 1, kind: "run", title: "Cloned web", doing: "Working", ...over };
}

const askEvent = (ask: Ask, over: Partial<RunEvent> = {}) =>
  step({ kind: "ask", title: "Asked you a question", ask, phase: ask.kind === "plan" ? 2 : 1, ...over });
const answerEvent = (askId: string, note: string, over: Partial<RunEvent> = {}) =>
  step({ kind: "answer", title: "Answered", askId, by: PERSON, note, ...over });

function pendingOf(ask: Ask, over: Partial<PendingAsk> = {}): PendingAsk {
  return {
    ...ask,
    v: 1,
    runId: RUN,
    askedAt: ago(6 * MINUTE),
    waitUntil: new Date(NOW + 114 * MINUTE).toISOString(),
    ...over,
  } as PendingAsk;
}

function run(over: Partial<RunSummary> = {}): RunSummary {
  return {
    runId: RUN,
    kind: "run",
    ticketKey: KEY,
    ticketTitle: TITLE,
    ticketUrl: `https://example.com/linear/${KEY}`,
    repo: "web",
    state: "running",
    phase: 1,
    doing: "Working",
    command: null,
    filesChanged: 0,
    startedAt: new Date(NOW - 10 * MINUTE).toISOString(),
    endedAt: null,
    pullUrl: null,
    branch: "autopilot/eng-918",
    planning: false,
    stoppedBy: null,
    ...over,
  };
}

function ticketRuns(over: Partial<TicketRuns> = {}): TicketRuns {
  return {
    ticket: { key: KEY, title: TITLE, url: `https://example.com/linear/${KEY}` },
    current: run(),
    earlier: [],
    generatedAt: ago(0),
    ...over,
  };
}

function resource(data: TicketRuns): Resource<TicketRuns> {
  return { data, at: NOW, loading: false, error: null, reload: () => {} };
}

const stopState = (): StopState => ({ now: { step: "idle" }, ask: vi.fn(), confirm: vi.fn(), cancel: vi.fn() });
const transcriptState = (): TranscriptState => ({ now: { step: "idle" }, get: vi.fn() });

function answerState(over: Partial<AnswerState> = {}): AnswerState {
  return { now: { step: "idle" }, send: vi.fn(), ...over };
}

function messagesState(over: Partial<MessagesState> = {}): MessagesState {
  return { sent: [], now: { step: "idle" }, send: vi.fn(async () => true), ...over };
}

interface ViewOptions {
  data?: TicketRuns;
  events?: Partial<RunEventsState>;
  answer?: AnswerState | null;
  messages?: MessagesState | null;
  /** Who is signed in. */
  login?: string | null;
}

function ui({
  data = ticketRuns(),
  events = {},
  answer = answerState(),
  messages = messagesState(),
  login = PERSON,
}: ViewOptions) {
  const state: RunEventsState = {
    runId: RUN,
    events: [step({ phase: 0 })],
    done: false,
    missing: null,
    at: NOW,
    error: null,
    pending: null,
    sessions: true,
    ...events,
  };
  return (
    <RunView
      ticketKey={KEY}
      runs={resource(data)}
      events={state}
      stop={stopState()}
      transcript={transcriptState()}
      answer={answer ?? undefined}
      messages={messages ?? undefined}
      login={login}
      now={NOW}
    />
  );
}

const view = (options: ViewOptions = {}) => render(ui(options));
const runState = () => screen.getByRole("status", { name: "How the run stands" }).textContent;
const card = (name: RegExp) => screen.getByRole("region", { name });
const replyBox = () => screen.getByRole("form", { name: "Message Claude" });

describe("a session read by one of the ticket's reviewers", () => {
  it("shows the run and what it waits on, with nothing to steer: no Stop, no answer, no message", () => {
    view({ data: ticketRuns({ viewer: "reviewer" }), events: { events: [step({ phase: 0 }), askEvent(PLAN)], pending: pendingOf(PLAN) } });
    expect(screen.getByText(REVIEWER_STEERS_NONE)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Stop run" })).toBeNull();
    expect(screen.queryByRole("region", { name: /^Plan ready for your OK/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Approve|Change the plan|Send/ })).toBeNull();
    expect(screen.queryByRole("form", { name: "Message Claude" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    // The plan itself is in the stream, as the ticket's person reads it, waiting on them.
    expect(screen.getByText("Keep the project code through the install.")).toBeTruthy();
    expect(screen.getByText("Claude's plan, for the ticket's person's OK")).toBeTruthy();
    expect(screen.getByText("Waiting for the ticket's person.")).toBeTruthy();
    expect(document.querySelector(".run-now")?.textContent).toBe("Waiting for the ticket's person");
  });

  it("leaves the ticket's person's page as it was", () => {
    view({ events: { events: [step({ phase: 0 }), askEvent(PLAN)], pending: pendingOf(PLAN) } });
    expect(screen.queryByText(REVIEWER_STEERS_NONE)).toBeNull();
    expect(screen.getByRole("button", { name: "Stop run" })).toBeTruthy();
    expect(within(card(/^Plan ready for your OK/)).getByRole("button", { name: "Approve and start coding" })).toBeTruthy();
    expect(replyBox()).toBeTruthy();
  });
});

describe("a session that waits on the person", () => {
  it("shows the question as a card under the stream, and says the run needs you", () => {
    view({ events: { events: [step({ phase: 0 }), askEvent(QUESTIONS)], pending: pendingOf(QUESTIONS) } });
    expect(runState()).toBe("Needs you");
    expect(screen.getByRole("list", { name: "Run phases: Clarify, 2 of 7, needs you" })).toBeTruthy();
    expect(document.querySelector(".run-now")?.textContent).toBe("Waiting for your answer");
    const asks = card(/^Claude needs you/);
    expect(within(asks).getByRole("heading").textContent).toBe("Claude needs you · asked 6 min ago");
    // Each question is a group named by its legend, its tag in it.
    const first = within(asks).getByRole("group", { name: /What should the user see first\?/ });
    expect(first.querySelector("legend")?.textContent).toBe("First screenWhat should the user see first?");
    const option = within(first).getByRole("radio", { name: "A card" });
    expect(document.getElementById(option.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "On the welcome screen, while the code waits.",
    );
    const apps = within(asks).getByRole("group", { name: "Which apps?" });
    expect(within(apps).getAllByRole("checkbox")).toHaveLength(3);
    expect(within(asks).getAllByRole("textbox", { name: "Or answer in your own words" })).toHaveLength(2);
    expect(within(asks).getByRole("button", { name: "Send answer" }).getAttribute("data-size")).toBe("medium");
    expect(asks.textContent).toMatch(
      /It waits for your answer until .+, 1 h 54 min from now\. Then it pauses, with Claude's work saved and this question open\./,
    );
    // The question is the card, once: not also a line of the stream.
    expect(screen.getAllByText("What should the user see first?")).toHaveLength(1);
  });

  it("checks the answer before it goes, and sends it in the shape the server takes", () => {
    const answer = answerState();
    view({ events: { pending: pendingOf(QUESTIONS) }, answer });
    const asks = card(/^Claude needs you/);
    fireEvent.click(within(asks).getByRole("button", { name: "Send answer" }));
    expect(within(asks).getByRole("alert").textContent).toBe("Question 1 has no answer.");
    expect(answer.send).not.toHaveBeenCalled();

    fireEvent.click(within(asks).getByRole("radio", { name: "The project" }));
    // One option of a question that takes one: the last picked.
    fireEvent.click(within(asks).getByRole("radio", { name: "A card" }));
    fireEvent.click(within(asks).getByRole("checkbox", { name: "Web" }));
    fireEvent.click(within(asks).getByRole("checkbox", { name: "Android" }));
    fireEvent.click(within(asks).getByRole("checkbox", { name: "iOS" }));
    fireEvent.click(within(asks).getByRole("checkbox", { name: "Android" }));
    const [own] = within(asks).getAllByRole("textbox", { name: "Or answer in your own words" });
    fireEvent.change(own!, { target: { value: "  Keep it short.  " } });
    expect(within(asks).queryByRole("alert")).toBeNull();
    fireEvent.click(within(asks).getByRole("button", { name: "Send answer" }));
    expect(answer.send).toHaveBeenCalledWith(QUESTION_ID, {
      kind: "questions",
      answers: [{ picked: ["A card"], own: "Keep it short." }, { picked: ["Web", "iOS"] }],
    });
  });

  it("takes the plan's OK, or what should change, which it will not send empty", () => {
    const answer = answerState();
    view({ events: { events: [step({ phase: 2 })], pending: pendingOf(PLAN) }, answer });
    const plan = card(/^Plan ready for your OK/);
    expect(plan.textContent).toContain("Keep the project code through the install.");
    expect(within(plan).getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      "Keep the code from the invite link.",
      "Show a Join your project card.",
      "Open the project after sign-in.",
    ]);
    expect(plan.textContent).toContain("Done when A user from an invite lands in the project.");
    expect(plan.textContent).toContain("Codex approved this plan.No backend change is needed.");

    fireEvent.click(within(plan).getByRole("button", { name: "Approve and start coding" }));
    expect(answer.send).toHaveBeenLastCalledWith(PLAN_ID, { kind: "plan", approved: true });

    fireEvent.click(within(plan).getByRole("button", { name: "Change the plan" }));
    const words = within(plan).getByRole("textbox", { name: "What should change?" });
    expect(document.activeElement).toBe(words);
    fireEvent.click(within(plan).getByRole("button", { name: "Send the changes" }));
    expect(within(plan).getByRole("alert").textContent).toBe("Say what should change, in at most 50,000 characters.");
    expect(answer.send).toHaveBeenCalledTimes(1);
    fireEvent.change(words, { target: { value: "Only the web app for now." } });
    fireEvent.click(within(plan).getByRole("button", { name: "Send the changes" }));
    expect(answer.send).toHaveBeenLastCalledWith(PLAN_ID, { kind: "plan", approved: false, feedback: "Only the web app for now." });

    // Keep the plan goes back, and the focus with it.
    fireEvent.click(within(plan).getByRole("button", { name: "Keep the plan" }));
    expect(document.activeElement).toBe(within(plan).getByRole("button", { name: "Change the plan" }));
  });

  it("says when Codex still had concerns about the plan", () => {
    const doubted: Ask = { ...PLAN, plan: { ...PLAN.plan, review: { verdict: "changes", note: "Step 2 is vague." } } } as Ask;
    view({ events: { pending: pendingOf(doubted) } });
    expect(card(/^Plan ready/).textContent).toContain("Codex still had concerns about this plan.Step 2 is vague.");
  });

  it("shows the answer at once, then the session's own answer in its place", () => {
    const answers = { kind: "questions" as const, answers: [{ picked: ["A card"] }, { picked: ["Web", "iOS"] }] };
    const events = [step({ phase: 0 }), askEvent(QUESTIONS)];
    const pending = pendingOf(QUESTIONS);
    const { rerender } = view({
      events: { events, pending },
      answer: answerState({ now: { step: "sending", askId: QUESTION_ID, answer: answers } }),
    });
    expect(screen.queryByRole("region", { name: /^Claude needs you/ })).toBeNull();
    expect(runState()).toBe("Working · Clarify");
    const mine = screen.getByText("You answered").closest("li") as HTMLElement;
    expect(within(mine).getByRole("status").textContent).toBe("Sending");
    expect(mine.textContent).toContain("What should the user see first?A card");
    expect(mine.textContent).toContain("Which apps?Web, iOS");

    rerender(ui({ events: { events, pending: null }, answer: answerState({ now: { step: "sent", askId: QUESTION_ID, answer: answers } }) }));
    expect(screen.getByText("Sent. Claude carries on from here.")).toBeTruthy();

    rerender(
      ui({
        events: { events: [...events, answerEvent(QUESTION_ID, "A card\nWeb, iOS")], pending: null },
        answer: answerState({ now: { step: "sent", askId: QUESTION_ID, answer: answers } }),
      }),
    );
    expect(screen.queryByText("You answered")).toBeNull();
    const theirs = screen.getByText(`${PERSON} answered`).closest("li") as HTMLElement;
    expect([...theirs.querySelectorAll("dt")].map((term) => term.textContent)).toEqual([
      "What should the user see first?",
      "Which apps?",
    ]);
    expect([...theirs.querySelectorAll("dd")].map((term) => term.textContent)).toEqual(["A card", "Web, iOS"]);
  });

  it("says why an answer was not taken, and leaves a card that can still be answered", () => {
    const pending = pendingOf(QUESTIONS);
    const { rerender } = view({
      events: { pending },
      answer: answerState({ now: { step: "failed", askId: QUESTION_ID, message: "Question 2 takes one option.", gone: false } }),
    });
    expect(within(card(/^Claude needs you/)).getByRole("alert").textContent).toBe("Question 2 takes one option.");

    rerender(
      ui({
        events: { pending: null },
        answer: answerState({
          now: { step: "failed", askId: QUESTION_ID, message: "This was answered already, or the session has ended.", gone: true },
        }),
      }),
    );
    expect(screen.queryByRole("region", { name: /^Claude needs you/ })).toBeNull();
    expect(screen.getByText("Your answer was not sent. This was answered already, or the session has ended.")).toBeTruthy();
  });
});

describe("the session's transcript", () => {
  it("reads like Claude Code: Claude's words, its steps, the person's messages and every answer under its ask", () => {
    const refused: Ask = { ...PLAN, askId: "a7c1d9e4b0002" } as Ask;
    view({
      events: {
        events: [
          step({ phase: 0, title: "Read src/invite/InvitePage.tsx", kind: "read" }),
          step({ kind: "note", title: "Claude", note: "One question before I plan." }),
          askEvent(QUESTIONS),
          answerEvent(QUESTION_ID, "A card\nWeb, iOS"),
          step({ kind: "message", title: "Message", by: PERSON, note: "Use the invite page's purple." }),
          askEvent(refused),
          answerEvent("a7c1d9e4b0002", "Asked for changes: Only the web app."),
          askEvent(PLAN),
          answerEvent(PLAN_ID, "Approved the plan"),
        ],
      },
    });
    const stream = screen.getByRole("list", { name: "Steps, oldest first" });
    const rows = within(stream).getAllByRole("listitem").filter((row) => row.parentElement === stream);
    const said = (row: HTMLElement) => row.querySelector(".run-say__head")?.textContent ?? row.textContent;
    expect(rows.map(said)).toEqual([
      expect.stringContaining("Read src/invite/InvitePage.tsx"),
      expect.stringContaining("One question before I plan."),
      "Claude asked 2 questions",
      `${PERSON} answered`,
      PERSON,
      "Claude's plan, for your OK",
      `${PERSON} asked for changes to the plan`,
      "Claude's plan, for your OK",
      `${PERSON} approved the plan`,
    ]);
    // Claude's words carry the spark and say who for a screen reader; a step its kind's mark.
    expect(rows[1]?.querySelector(".spark")).not.toBeNull();
    expect(rows[1]?.textContent).toContain("Claude: One question before I plan.");
    expect(rows[0]?.querySelector(".run-event__icon")).not.toBeNull();
    expect(rows[2]?.textContent).toContain("A card · The project");
    expect(rows[4]?.textContent).toContain("Use the invite page's purple.");
    expect(rows[6]?.textContent).toContain("Only the web app.");
  });

  it("shows what the run looked up and read before it asked, each a step of its own with why and at what", () => {
    view({
      events: {
        events: [
          step({ phase: 0, kind: "read", title: "Looked up ENG-12", note: "Roster endpoint" }),
          step({ phase: 0, kind: "read", title: "Read backend, read-only: to find what the roster endpoint returns for a group", meta: "main at 1a2b3c4" }),
          step({ phase: 0, kind: "read", title: "Read backend at pull request #31, read-only: to find the roster's fields", meta: "pull/31 at 7c1d2e3" }),
          step({ kind: "note", title: "Claude", note: "ENG-12's pull request #31 returns name and role. One question before I plan." }),
        ],
      },
    });
    const stream = screen.getByRole("list", { name: "Steps, oldest first" });
    const rows = within(stream).getAllByRole("listitem").filter((row) => row.parentElement === stream);
    expect(rows).toHaveLength(4);
    expect(rows[0]?.textContent).toContain("Looked up ENG-12");
    expect(rows[0]?.textContent).toContain("Roster endpoint");
    expect(rows[1]?.textContent).toContain("Read backend, read-only: to find what the roster endpoint returns for a group");
    expect(rows[1]?.textContent).toContain("main at 1a2b3c4");
    expect(rows[2]?.textContent).toContain("Read backend at pull request #31, read-only: to find the roster's fields");
    expect(rows[2]?.textContent).toContain("pull/31 at 7c1d2e3");
    // Each with its kind's mark, as any read.
    for (const row of rows.slice(0, 3)) expect(row.querySelector(".run-event__icon")).not.toBeNull();
  });

  it("shows the ticket's pictures and files the run fetched, and each it could not, as steps", () => {
    view({
      events: {
        events: [
          step({ phase: 0, kind: "read", title: "Fetched 9 pictures and 1 file from the ticket", meta: "4.2 MB", note: "sign-in.png; copy.pdf" }),
          step({ phase: 0, kind: "read", title: "Could not fetch design.zip from the ticket: larger than 25 MB", bad: true }),
          step({ phase: 0, kind: "read", title: "Fetched 1 file from ENG-12: design-concept.zip, unpacked, 214 files", meta: "18 MB" }),
        ],
      },
    });
    const stream = screen.getByRole("list", { name: "Steps, oldest first" });
    const rows = within(stream).getAllByRole("listitem").filter((row) => row.parentElement === stream);
    expect(rows).toHaveLength(3);
    expect(rows[0]?.textContent).toContain("Fetched 9 pictures and 1 file from the ticket");
    expect(rows[0]?.textContent).toContain("4.2 MB");
    expect(rows[0]?.textContent).toContain("sign-in.png; copy.pdf");
    // The one it could not fetch reads as a step that went wrong, with why.
    expect(rows[1]?.hasAttribute("data-bad")).toBe(true);
    expect(rows[1]?.textContent).toContain("Went wrong: Could not fetch design.zip from the ticket: larger than 25 MB");
    expect(rows[2]?.textContent).toContain("Fetched 1 file from ENG-12: design-concept.zip, unpacked, 214 files");
    expect(rows[2]?.hasAttribute("data-bad")).toBe(false);
  });

  it("says when an ask was not answered before the session ended", () => {
    const end = step({ kind: "end", title: "The run was stopped", status: "cancelled", doing: "" });
    view({
      data: ticketRuns({ current: null, earlier: [run({ state: "cancelled", endedAt: ago(MINUTE) })] }),
      events: { events: [askEvent(QUESTIONS), end], done: true, pending: null },
    });
    expect(screen.getByText("Not answered before the session ended.")).toBeTruthy();
    expect(screen.queryByRole("region", { name: /^Claude needs you/ })).toBeNull();
  });

  it("names the skill the session uses in the header", () => {
    view({ events: { events: [step({ phase: 0, title: "Loaded the team-task skill", skill: "team-task" })] } });
    const meta = document.querySelector(".ticket-top__meta") as HTMLElement;
    expect(within(meta).getByText("Using the repo's team-task skill")).toBeTruthy();
    expect(skillWords("superpowers:brainstorm")).toBe("Using the superpowers:brainstorm skill");
    expect(skillWords("safe-migrations", true)).toBe("Using the imported safe-migrations skill");
  });
});

describe("what Autopilot answered by itself", () => {
  const RECOMMENDING: Ask = {
    askId: QUESTION_ID,
    kind: "questions",
    questions: [
      {
        header: "First screen",
        question: "What should the user see first?",
        options: [
          { label: "A card", description: "On the welcome screen.", recommended: true },
          { label: "The project", description: "Straight in after sign-in." },
        ],
      },
    ],
  };

  it("marks the option Claude recommends on the question card and in the stream, whatever the switches say", () => {
    view({ events: { events: [askEvent(RECOMMENDING)], pending: pendingOf(RECOMMENDING) } });
    const question = card(/^Claude needs you/);
    expect(within(question).getByRole("radio", { name: "A card, Recommended" })).toBeTruthy();
    expect(within(question).getByRole("radio", { name: "The project" })).toBeTruthy();
    expect(within(question).getAllByText("Recommended")).toHaveLength(1);
    cleanup();
    // Once answered, the question is a line of the stream, its recommended option marked there.
    view({ events: { events: [askEvent(RECOMMENDING), answerEvent(QUESTION_ID, "The project")] } });
    const stream = screen.getByRole("list", { name: "Steps, oldest first" });
    expect(stream.textContent).toContain("A card (Recommended) · The project");
  });

  it("shows an answer Autopilot took as nobody's: the spark, its own words, never a person's name", () => {
    view({
      events: {
        events: [
          askEvent(RECOMMENDING),
          answerEvent(QUESTION_ID, "A card", { by: "Autopilot", auto: true, title: "Autopilot took Claude's recommended answers" }),
          askEvent(PLAN),
          answerEvent(PLAN_ID, "Approved the plan", { by: "Autopilot", auto: true, verdict: "approved", title: "Autopilot approved the plan, once Codex had reviewed it" }),
        ],
      },
    });
    const stream = screen.getByRole("list", { name: "Steps, oldest first" });
    const rows = within(stream).getAllByRole("listitem").filter((row) => row.parentElement === stream);
    const said = (row: HTMLElement) => row.querySelector(".run-say__head")?.textContent ?? row.textContent;
    expect(rows.map(said)).toEqual([
      "Claude asked",
      "Autopilot took Claude's recommended answers",
      // Nobody's OK was asked for the plan Autopilot approved: it is just Claude's plan.
      "Claude's plan",
      "Autopilot approved the plan",
    ]);
    for (const row of [rows[1], rows[3]]) {
      expect(row?.querySelector(".spark")).not.toBeNull();
      expect(row?.querySelector(".avatar")).toBeNull();
      expect(row?.textContent).toContain("Nobody was asked.");
      expect(row?.textContent).not.toContain(PERSON);
    }
    expect(rows[1]?.textContent).toContain("A card");
    expect(rows[3]?.textContent).toContain("Approved once Codex had reviewed it, as Settings, Runs says.");
  });

  it("says in This session what Autopilot answers by itself, and nothing new while both switches are off", () => {
    expect(autoLead(undefined)).toBe("It asks");
    expect(autoLead({ approvePlans: false, takeRecommended: false })).toBe("It asks");
    expect(autoLead({ approvePlans: true, takeRecommended: false })).toBe(
      "Autopilot approves a plan once Codex has reviewed it, without waiting (Settings, Runs). Anything else, it asks",
    );
    expect(autoLead({ approvePlans: false, takeRecommended: true })).toBe(
      "Autopilot takes Claude's recommended answers without waiting (Settings, Runs). Anything else, it asks",
    );
    expect(autoLead({ approvePlans: true, takeRecommended: true })).toContain("approves a plan once Codex has reviewed it, and takes Claude's recommended answers");
  });

  it("says in This session who merges the pull request: the person, or Autopilot while Merge automatically is on", () => {
    expect(endWords(undefined)).toBe("Autopilot opens a pull request when the work is done. You merge it.");
    expect(endWords({ approvePlans: true, takeRecommended: true })).toBe("Autopilot opens a pull request when the work is done. You merge it.");
    expect(endWords({ approvePlans: false, takeRecommended: false, autoMerge: true })).toBe(
      "Autopilot opens a pull request when the work is done, and merges it once Codex has approved the code and its checks have passed (Settings, Runs). Anything else waits for you.",
    );
  });
});

describe("the reply box", () => {
  it("sends a message while the session runs, and shows it until the session prints it", async () => {
    const messages = messagesState();
    const events = [step({ phase: 0 }), step({ phase: 3, kind: "edit", title: "Edited a.ts" })];
    const { rerender } = view({ events: { events }, messages });
    const box = replyBox();
    expect(box.textContent).toContain("Claude reads it after its current step.");
    const words = within(box).getByRole("textbox", { name: "Message Claude" });
    fireEvent.click(within(box).getByRole("button", { name: "Send" }));
    expect(messages.send).not.toHaveBeenCalled();
    fireEvent.change(words, { target: { value: "Use the invite page's purple." } });
    // Cmd+Enter sends, as Send does.
    await act(async () => {
      fireEvent.keyDown(words, { key: "Enter", metaKey: true });
    });
    expect(messages.send).toHaveBeenCalledWith("Use the invite page's purple.", events.at(-1)?.seq);
    expect((words as HTMLTextAreaElement).value).toBe("");

    const sent = { id: 1, text: "Use the invite page's purple.", after: events.at(-1)?.seq ?? 0 };
    rerender(ui({ events: { events }, messages: messagesState({ sent: [sent] }) }));
    const mine = screen.getByText("You").closest("li") as HTMLElement;
    expect(mine.textContent).toContain("Use the invite page's purple.");
    expect(mine.textContent).toContain("Sent. Claude reads it after its current step.");

    // Another person writes to Claude at the same moment: that is not this page's message.
    const theirs = step({ kind: "message", title: "Message", by: "mo-admin", note: "Ship it as it is." });
    rerender(ui({ events: { events: [...events, theirs] }, messages: messagesState({ sent: [sent] }) }));
    expect(screen.getByText("You").closest("li")?.textContent).toContain("Sent. Claude reads it after its current step.");

    const printed = step({ kind: "message", title: "Message", by: PERSON, note: "Use the invite page's purple." });
    rerender(ui({ events: { events: [...events, theirs, printed] }, messages: messagesState({ sent: [sent] }) }));
    expect(screen.queryByText("You")).toBeNull();
    expect(screen.getByText(PERSON).closest("li")?.textContent).toContain("Use the invite page's purple.");
  });

  it("says why a message was not sent, and takes none once the session has ended", () => {
    const { rerender } = view({
      messages: messagesState({ now: { step: "failed", message: "The session has ended, so the message was not sent." } }),
    });
    expect(within(replyBox()).getByRole("alert").textContent).toBe(
      "Not sent. The session has ended, so the message was not sent.",
    );
    const end = step({ kind: "end", title: "Opened a pull request", status: "done", doing: "" });
    rerender(
      ui({
        data: ticketRuns({ current: null, earlier: [run({ state: "done", endedAt: ago(MINUTE) })] }),
        events: { events: [askEvent(QUESTIONS), answerEvent(QUESTION_ID, "A card\nWeb"), end], done: true },
      }),
    );
    const box = replyBox();
    expect((within(box).getByRole("textbox", { name: "Message Claude" }) as HTMLTextAreaElement).disabled).toBe(true);
    expect((within(box).getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    expect(box.textContent).toContain("The session has ended, so Claude reads no more messages.");
  });

  it("comes with This session in the side column", () => {
    view({ events: { events: [step({ phase: 0, skill: "team-task" })] } });
    const side = screen.getByRole("region", { name: "This session" });
    expect([...side.querySelectorAll("dt")].map((term) => term.textContent)).toEqual([
      "Runs in",
      "Skill",
      "When it needs you",
      "At the end",
    ]);
    expect(side.textContent).toContain("team-task, from the repo's .claude/skills.");
    expect(side.textContent).toContain("waits up to 2 hours in all");
  });
});

describe("the stream, following the newest step", () => {
  /** The list's measures, as a browser would have them: jsdom lays nothing out. */
  function measured(list: HTMLElement) {
    const size = { scroll: 400, client: 200, top: 0 };
    Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => size.scroll });
    Object.defineProperty(list, "clientHeight", { configurable: true, get: () => size.client });
    Object.defineProperty(list, "scrollTop", {
      configurable: true,
      get: () => size.top,
      set: (value: number) => {
        size.top = value;
      },
    });
    return size;
  }
  const rows = () => screen.getByRole("list", { name: "Steps, oldest first" }).querySelectorAll(":scope > li").length;

  it("follows what changes without a new row: a command that ends, and the page's own answer in the card's place", () => {
    const started = step({ phase: 3, kind: "run", title: "pnpm test", meta: "running", call: "c1" });
    const events = [step({ phase: 0 }), askEvent(QUESTIONS), started];
    const pending = pendingOf(QUESTIONS);
    const { rerender } = view({ events: { events, pending } });
    const size = measured(screen.getByRole("list", { name: "Steps, oldest first" }));
    const before = rows();

    // The command ends in its own row, with its output.
    const ended = step({ phase: 3, kind: "run", title: "pnpm test", meta: "failed after 4 s", call: "c1", code: "1 failed", bad: true });
    size.scroll = 520;
    rerender(ui({ events: { events: [...events, ended], pending } }));
    expect(rows()).toBe(before);
    expect(size.top).toBe(520);

    // Sent from the card: the ask and the answer show in the list, where the card was.
    const answer = { kind: "questions" as const, answers: [{ picked: ["A card"] }, { picked: ["Web"] }] };
    size.scroll = 640;
    rerender(
      ui({
        events: { events: [...events, ended], pending },
        answer: answerState({ now: { step: "sending", askId: QUESTION_ID, answer } }),
      }),
    );
    expect(screen.queryByRole("region", { name: /^Claude needs you/ })).toBeNull();
    expect(size.top).toBe(640);
  });

  it("stays where the person scrolled up to, whatever comes", () => {
    const started = step({ phase: 3, kind: "run", title: "pnpm test", meta: "running", call: "c1" });
    const events = [step({ phase: 0 }), started];
    const { rerender } = view({ events: { events } });
    const list = screen.getByRole("list", { name: "Steps, oldest first" });
    const size = measured(list);
    // Scrolled up, well short of the bottom.
    size.top = 100;
    fireEvent.scroll(list);
    size.scroll = 520;
    const ended = step({ phase: 3, kind: "run", title: "pnpm test", meta: "finished in 4 s", call: "c1" });
    rerender(ui({ events: { events: [...events, ended, step({ phase: 3, kind: "edit", title: "Edited a.ts" })] } }));
    expect(size.top).toBe(100);
  });
});

describe("a run that is no session", () => {
  it("shows a server from before sessions as before: no card, no reply box, nothing it cannot answer", () => {
    view({
      events: { events: [step({ phase: 0 }), askEvent(QUESTIONS)], pending: undefined, sessions: false },
    });
    expect(runState()).toBe("Working · Clarify");
    expect(screen.queryByRole("region", { name: /^Claude needs you/ })).toBeNull();
    expect(screen.queryByRole("form", { name: "Message Claude" })).toBeNull();
    expect(screen.queryByRole("region", { name: "This session" })).toBeNull();
    // What it asked still reads, with no word on whether anyone answered.
    expect(screen.getByText("Claude asked 2 questions")).toBeTruthy();
    expect(screen.queryByText(/not waiting on this/)).toBeNull();
  });

  it("is a planning run, whatever the server says it waits on", () => {
    view({
      data: ticketRuns({ current: run({ planning: true }) }),
      events: { pending: pendingOf(QUESTIONS) },
    });
    expect(runState()).not.toBe("Needs you");
    expect(screen.queryByRole("region", { name: /^Claude needs you/ })).toBeNull();
    expect(screen.queryByRole("form", { name: "Message Claude" })).toBeNull();
  });

  it("is a page that takes no answers and sends no messages", () => {
    view({ events: { pending: pendingOf(QUESTIONS) }, answer: null, messages: null });
    expect(screen.queryByRole("region", { name: /^Claude needs you/ })).toBeNull();
    expect(screen.queryByRole("form", { name: "Message Claude" })).toBeNull();
  });
});

describe("talking to a session through the server", () => {
  async function settle() {
    for (let i = 0; i < 6; i++) await act(async () => {});
  }

  function page(events: RunEvent[], next: string, pending: PendingAsk | null) {
    return { status: 200, body: { runId: RUN, events, next, done: false, pending } };
  }

  /** The run page, as the signed-in app shows it to `login`. */
  function open(login: string | null = null) {
    const shown = (
      <ResourceProvider>
        <RunPage params={{ ticket: KEY }} />
      </ResourceProvider>
    );
    if (login === null) return render(shown);
    return render(
      <SignedInProvider value={{ login, name: null, avatarUrl: null, role: "admin" }}>{shown}</SignedInProvider>,
    );
  }

  it("sends the answer, asks at once where the session stands, and shows the session's answer when it comes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    signedIn();
    const first = [step({ phase: 0 }), askEvent(QUESTIONS)];
    const answered = answerEvent(QUESTION_ID, "A card\nWeb");
    const calls = serve({
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: ticketRuns() },
      [`GET /api/runs/${RUN}/events`]: page(first, "c2", pendingOf(QUESTIONS)),
      [`GET /api/runs/${RUN}/events?after=c2`]: [page([], "c2", null), page([answered], "c3", null)],
      [`POST /api/runs/${RUN}/answer`]: { status: 200, body: { ok: true } },
    });
    const events = () => calls.filter((call) => call.url.startsWith(`/api/runs/${RUN}/events`)).length;
    open();
    await settle();
    expect(runState()).toBe("Needs you");
    const asks = card(/^Claude needs you/);
    fireEvent.click(within(asks).getByRole("radio", { name: "A card" }));
    fireEvent.click(within(asks).getByRole("checkbox", { name: "Web" }));
    const send = within(asks).getByRole("button", { name: "Send answer" });
    send.focus();
    const before = events();
    fireEvent.click(send);
    await settle();
    const posted = calls.find((call) => call.method === "POST");
    expect(posted?.url).toBe(`/api/runs/${RUN}/answer`);
    expect(JSON.parse(posted?.body ?? "null")).toEqual({
      askId: QUESTION_ID,
      answer: { kind: "questions", answers: [{ picked: ["A card"] }, { picked: ["Web"] }] },
    });
    // Taken: the page asks where the session stands without waiting for its next turn.
    expect(events()).toBe(before + 1);
    expect(screen.queryByRole("region", { name: /^Claude needs you/ })).toBeNull();
    expect(screen.getByText("Sent. Claude carries on from here.")).toBeTruthy();
    // The card took the focus with it: the transcript has it now.
    expect(document.activeElement).toBe(screen.getByRole("list", { name: "Steps, oldest first" }));
    expect(runState()).toBe("Working · Clarify");

    await act(async () => vi.advanceTimersByTime(POLL_MS));
    await settle();
    expect(screen.queryByText("You answered")).toBeNull();
    expect(screen.getByText(`${PERSON} answered`)).toBeTruthy();
  });

  /** A run that paused with its question left for later: over, as the ticket and its events have it. */
  function pausedRun() {
    const over = run({ state: "needs_input", endedAt: ago(MINUTE) });
    const events = [step({ phase: 0 }), askEvent(QUESTIONS), step({ kind: "end", title: "Paused for your answers", status: "needs_input" })];
    const left = pendingOf(QUESTIONS, { waitUntil: ago(2 * MINUTE), parkedAt: ago(2 * MINUTE), ticket: KEY });
    return {
      runs: { status: 200, body: ticketRuns({ current: null, earlier: [over] }) },
      events: { status: 200, body: { runId: RUN, events, next: null, done: true, pending: left } },
    };
  }

  it("takes the answer to a question the run left for later, once the run is over, and waits for the next run", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    signedIn();
    const paused = pausedRun();
    const calls = serve({
      [`GET /api/tickets/${KEY}/runs`]: paused.runs,
      [`GET /api/runs/${RUN}/events`]: paused.events,
      [`POST /api/runs/${RUN}/answer`]: { status: 200, body: { ok: true, resumes: true } },
    });
    const runsRead = () => calls.filter((call) => call.url === `/api/tickets/${KEY}/runs`).length;
    open();
    await settle();
    expect(runState()).toBe("Needs input");
    const asks = card(/^Claude needs you/);
    expect(asks.textContent).toContain(PARKED_WORDS);
    fireEvent.click(within(asks).getByRole("radio", { name: "A card" }));
    fireEvent.click(within(asks).getByRole("checkbox", { name: "Web" }));
    const before = runsRead();
    fireEvent.click(within(asks).getByRole("button", { name: "Send answer" }));
    await settle();
    expect(screen.queryByRole("region", { name: /^Claude needs you/ })).toBeNull();
    expect(screen.getByText(RESUMES_WORDS)).toBeTruthy();
    // The ticket's next run picks the session back up: the page waits for it to show.
    expect(screen.getByText("Sent to Autopilot. The run shows here once it starts.")).toBeTruthy();
    expect(runsRead()).toBeGreaterThan(before);
  });

  it("keeps the card, with the server's words, when the next run cannot start yet", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    signedIn();
    const paused = pausedRun();
    serve({
      [`GET /api/tickets/${KEY}/runs`]: paused.runs,
      [`GET /api/runs/${RUN}/events`]: paused.events,
      [`POST /api/runs/${RUN}/answer`]: { status: 409, body: { error: "Autopilot is paused" } },
    });
    open();
    await settle();
    const asks = card(/^Claude needs you/);
    fireEvent.click(within(asks).getByRole("radio", { name: "A card" }));
    fireEvent.click(within(asks).getByRole("checkbox", { name: "Web" }));
    fireEvent.click(within(asks).getByRole("button", { name: "Send answer" }));
    await settle();
    expect(within(card(/^Claude needs you/)).getByRole("alert").textContent).toBe("Autopilot is paused.");
  });

  it("shows an answer kept for a question left for later whose run did not start, and starts the run with it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    signedIn();
    const paused = pausedRun();
    const answer = { kind: "questions", answers: [{ picked: ["A card"] }, { picked: ["Web"], own: "Mobile later" }] } as const;
    const kept = { v: 1, askId: QUESTION_ID, answer, by: "mo-admin", at: ago(MINUTE) };
    const events = paused.events.body as { pending: PendingAsk };
    const calls = serve({
      [`GET /api/tickets/${KEY}/runs`]: paused.runs,
      [`GET /api/runs/${RUN}/events`]: { status: 200, body: { ...events, pending: { ...events.pending, kept } } },
      [`POST /api/runs/${RUN}/answer`]: { status: 200, body: { ok: true, resumes: true } },
    });
    open();
    await settle();
    const asks = card(/^Answered, run not started/);
    expect(asks.textContent).toContain("mo-admin answered 1 min ago");
    expect(asks.textContent).toContain("Web · Mobile later");
    expect(asks.textContent).toContain("has not started");
    // The kept answer is what the run is given: nothing to pick or type.
    expect(within(asks).queryByRole("radio")).toBeNull();
    expect(within(asks).queryByRole("textbox")).toBeNull();
    fireEvent.click(within(asks).getByRole("button", { name: "Start the run" }));
    await settle();
    const posted = calls.find((call) => call.url === `/api/runs/${RUN}/answer`);
    expect(JSON.parse(posted?.body ?? "null")).toEqual({ askId: QUESTION_ID, answer });
    expect(screen.queryByRole("region", { name: /^Answered, run not started/ })).toBeNull();
    expect(screen.getByText(RESUMES_WORDS)).toBeTruthy();
  });

  it("says an answer came too late, and asks again where the session stands", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    signedIn();
    const first = [step({ phase: 0 }), askEvent(QUESTIONS)];
    const calls = serve({
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: ticketRuns() },
      [`GET /api/runs/${RUN}/events`]: page(first, "c2", pendingOf(QUESTIONS)),
      [`GET /api/runs/${RUN}/events?after=c2`]: page([answerEvent(QUESTION_ID, "The project\niOS", { by: "mo-admin" })], "c3", null),
      [`POST /api/runs/${RUN}/answer`]: { status: 409, body: { error: "This ask was answered already." } },
    });
    open();
    await settle();
    const asks = card(/^Claude needs you/);
    fireEvent.click(within(asks).getByRole("radio", { name: "A card" }));
    fireEvent.click(within(asks).getByRole("checkbox", { name: "Web" }));
    fireEvent.click(within(asks).getByRole("button", { name: "Send answer" }));
    await settle();
    expect(calls.filter((call) => call.url === `/api/runs/${RUN}/events?after=c2`)).toHaveLength(1);
    expect(screen.getByText("Your answer was not sent. This was answered already, or the session has ended.")).toBeTruthy();
    expect(screen.getByText("mo-admin answered")).toBeTruthy();
  });

  it("takes the card away once an answer came too late, though the page cannot ask again or a late page still names it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    signedIn();
    serve({
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: ticketRuns() },
      [`GET /api/runs/${RUN}/events`]: page([step({ phase: 0 }), askEvent(QUESTIONS)], "c2", pendingOf(QUESTIONS)),
      // Asked at once, the server cannot be had. Then a page that was late still names the ask.
      // Then Claude asks for the plan's OK.
      [`GET /api/runs/${RUN}/events?after=c2`]: [
        { status: 502, body: { error: "upstream", connector: "AWS" } },
        page([], "c2", pendingOf(QUESTIONS)),
        page([askEvent(PLAN)], "c3", pendingOf(PLAN)),
      ],
      [`POST /api/runs/${RUN}/answer`]: { status: 409, body: { error: "This ask was answered already." } },
    });
    open();
    await settle();
    const asks = card(/^Claude needs you/);
    fireEvent.click(within(asks).getByRole("radio", { name: "A card" }));
    fireEvent.click(within(asks).getByRole("checkbox", { name: "Web" }));
    fireEvent.click(within(asks).getByRole("button", { name: "Send answer" }));
    await settle();
    const notWaiting = () => {
      expect(screen.queryByRole("region", { name: /^Claude needs you/ })).toBeNull();
      expect(runState()).toBe("Working · Clarify");
      expect(screen.getByText("Your answer was not sent. This was answered already, or the session has ended.")).toBeTruthy();
    };
    notWaiting();
    await act(async () => vi.advanceTimersByTime(POLL_MS));
    await settle();
    notWaiting();
    // Another ask is waited on.
    await act(async () => vi.advanceTimersByTime(POLL_MS));
    await settle();
    expect(card(/^Plan ready for your OK/)).toBeTruthy();
    expect(runState()).toBe("Needs you");
  });

  it("shows the server's words when it refuses an answer, on the card, for another try", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    signedIn();
    serve({
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: ticketRuns() },
      [`GET /api/runs/${RUN}/events`]: page([askEvent(QUESTIONS)], "c1", pendingOf(QUESTIONS)),
      [`GET /api/runs/${RUN}/events?after=c1`]: page([], "c1", pendingOf(QUESTIONS)),
      [`POST /api/runs/${RUN}/answer`]: { status: 400, body: { error: "question 2's answer is not one of its options" } },
    });
    open();
    await settle();
    const asks = card(/^Claude needs you/);
    fireEvent.click(within(asks).getByRole("radio", { name: "A card" }));
    fireEvent.click(within(asks).getByRole("checkbox", { name: "Web" }));
    fireEvent.click(within(asks).getByRole("button", { name: "Send answer" }));
    await settle();
    expect(within(card(/^Claude needs you/)).getByRole("alert").textContent).toBe(
      "Question 2's answer is not one of its options.",
    );
  });

  it("sends a message, and says so plainly when the session has ended", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    signedIn();
    const calls = serve({
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: ticketRuns() },
      [`GET /api/runs/${RUN}/events`]: page([step({ phase: 3 })], "c1", null),
      [`GET /api/runs/${RUN}/events?after=c1`]: page([], "c1", null),
      [`POST /api/runs/${RUN}/messages`]: [{ status: 200, body: { ok: true, seq: 1 } }, { status: 409, body: { error: "run over" } }],
    });
    open();
    await settle();
    const words = within(replyBox()).getByRole("textbox", { name: "Message Claude" });
    fireEvent.change(words, { target: { value: "Keep the old test." } });
    fireEvent.click(within(replyBox()).getByRole("button", { name: "Send" }));
    await settle();
    const posted = calls.filter((call) => call.method === "POST");
    expect(posted.map((call) => [call.url, JSON.parse(call.body ?? "null")])).toEqual([
      [`/api/runs/${RUN}/messages`, { text: "Keep the old test." }],
    ]);
    expect(screen.getByText("You").closest("li")?.textContent).toContain("Keep the old test.");

    fireEvent.change(words, { target: { value: "One more thing." } });
    fireEvent.click(within(replyBox()).getByRole("button", { name: "Send" }));
    await settle();
    expect(within(replyBox()).getByRole("alert").textContent).toBe(
      "Not sent. The session has ended, so the message was not sent.",
    );
    // What was written stays, to copy.
    expect((words as HTMLTextAreaElement).value).toBe("One more thing.");
  });

  it("knows its message once the session prints it as the signed-in person's, and not another person's", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    signedIn();
    const first = step({ phase: 3 });
    serve({
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: ticketRuns() },
      [`GET /api/runs/${RUN}/events`]: page([first], "c1", null),
      [`GET /api/runs/${RUN}/events?after=c1`]: [
        page([], "c1", null),
        page([step({ kind: "message", title: "Message", by: "mo-admin", note: "Keep the old test." })], "c2", null),
      ],
      [`GET /api/runs/${RUN}/events?after=c2`]: page(
        [step({ kind: "message", title: "Message", by: PERSON, note: "Keep the old test." })],
        "c3",
        null,
      ),
      [`POST /api/runs/${RUN}/messages`]: { status: 200, body: { ok: true, seq: 1 } },
    });
    open(PERSON);
    await settle();
    const words = within(replyBox()).getByRole("textbox", { name: "Message Claude" });
    fireEvent.change(words, { target: { value: "Keep the old test." } });
    fireEvent.click(within(replyBox()).getByRole("button", { name: "Send" }));
    await settle();
    expect(screen.getByText("You").closest("li")?.textContent).toContain("Keep the old test.");
    // Another person wrote the same words: still this page's message on its way.
    await act(async () => vi.advanceTimersByTime(POLL_MS));
    await settle();
    await act(async () => vi.advanceTimersByTime(POLL_MS));
    await settle();
    expect(screen.getByText("mo-admin")).toBeTruthy();
    expect(screen.getByText("You").closest("li")?.textContent).toContain("Sent. Claude reads it after its current step.");
    // The signed-in person's: it is the session's now.
    await act(async () => vi.advanceTimersByTime(POLL_MS));
    await settle();
    expect(screen.queryByText("You")).toBeNull();
    expect(screen.getByText(PERSON).closest("li")?.textContent).toContain("Keep the old test.");
  });

  it("asks nothing a server from before sessions cannot answer", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    signedIn();
    const calls = serve({
      [`GET /api/tickets/${KEY}/runs`]: { status: 200, body: ticketRuns() },
      [`GET /api/runs/${RUN}/events`]: { status: 200, body: { runId: RUN, events: [askEvent(QUESTIONS)], next: "c1", done: false } },
    });
    open();
    await settle();
    expect(screen.getByText("Claude asked 2 questions")).toBeTruthy();
    expect(screen.queryByRole("region", { name: /^Claude needs you/ })).toBeNull();
    expect(screen.queryByRole("form", { name: "Message Claude" })).toBeNull();
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
  });
});

describe("what the session page reads", () => {
  it("keeps what the session waits on from the events page, only for this run, and knows a server without it", async () => {
    signedIn();
    serve({
      [`GET /api/runs/${RUN}/events`]: { status: 200, body: { runId: RUN, events: [], next: "0", done: false, pending: pendingOf(PLAN) } },
      [`GET /api/runs/${RUN}/events?after=other`]: {
        status: 200,
        body: { runId: RUN, events: [], next: "0", done: false, pending: pendingOf(PLAN, { runId: "ffffffffffff" }) },
      },
      [`GET /api/runs/${RUN}/events?after=bad`]: {
        status: 200,
        body: { runId: RUN, events: [], next: "0", done: false, pending: { ...pendingOf(PLAN), askId: "nope" } },
      },
      [`GET /api/runs/${RUN}/events?after=old`]: { status: 200, body: { runId: RUN, events: [], next: "0", done: false } },
    });
    expect((await getRunEvents(RUN, null)).pending).toMatchObject({ askId: PLAN_ID, kind: "plan" });
    expect((await getRunEvents(RUN, "other")).pending).toBeNull();
    expect((await getRunEvents(RUN, "bad")).pending).toBeNull();
    const old = await getRunEvents(RUN, "old");
    expect(old.pending).toBeUndefined();
    expect(Object.hasOwn(old, "pending")).toBe(false);
  });

  it("puts each answer under its ask, and keeps an answer whose ask is not there", () => {
    const entries = transcriptOf([
      askEvent(QUESTIONS),
      step({ kind: "note", title: "Claude", note: "Thanks." }),
      step({ kind: "note", title: "Plan check", note: "Not Claude's words." }),
      answerEvent(QUESTION_ID, "A card\nWeb"),
      answerEvent("a000000000001", "Approved the plan"),
    ]);
    expect(entries.map((entry) => entry.type)).toEqual(["ask", "claude", "step", "answer"]);
    expect(entries[0]?.type === "ask" && entries[0].answer?.note).toBe("A card\nWeb");
  });

  it("matches a message sent from the page only to one the signed-in person wrote after it, in its words", () => {
    const sent = [
      { id: 1, text: "First", after: 4 },
      { id: 2, text: "The key is k-123", after: 4 },
      { id: 3, text: "Not yet", after: 9 },
    ];
    const printed = [
      step({ seq: 3, kind: "message", by: PERSON, note: "First" }),
      // Another person, at the same moment, in any words: not this page's.
      step({ seq: 5, kind: "message", by: "mo-admin", note: "Ship it as it is." }),
      step({ seq: 6, kind: "message", by: "mo-admin", note: "First" }),
      step({ seq: 7, kind: "message", by: PERSON, note: "First" }),
      // Its words were cleaned of a credential: it stays sent and unread.
      step({ seq: 8, kind: "message", by: PERSON, note: "The key is [redacted]" }),
    ];
    // An earlier message with the same words is not it.
    expect(unshown(sent, printed, PERSON).map((message) => message.id)).toEqual([2, 3]);
    expect(unshown(sent, printed.slice(0, 3), PERSON).map((message) => message.id)).toEqual([1, 2, 3]);
    // Oldest first: one printed message is the first of two sent in the same words.
    const twice = [
      { id: 4, text: "Again", after: 1 },
      { id: 5, text: "Again", after: 1 },
    ];
    expect(unshown(twice, [step({ seq: 2, kind: "message", by: PERSON, note: "Again" })], PERSON)).toEqual([twice[1]]);
    // A login is the same in any case, as GitHub reads it.
    expect(unshown(sent, printed, PERSON.toUpperCase()).map((message) => message.id)).toEqual([2, 3]);
    // Without a login, none is matched.
    expect(unshown(sent, printed, null).map((message) => message.id)).toEqual([1, 2, 3]);
  });

  it("waits on nothing once the page has answered, or the answer is among the events", () => {
    const pending = pendingOf(QUESTIONS);
    const answer = { kind: "questions" as const, answers: [{ picked: ["A card"] }, { picked: ["Web"] }] };
    expect(waitingOn(pending, { step: "idle" }, [])).toBe(pending);
    expect(waitingOn(undefined, { step: "idle" }, [])).toBeNull();
    expect(waitingOn(pending, { step: "sending", askId: QUESTION_ID, answer }, [])).toBeNull();
    expect(waitingOn(pending, { step: "failed", askId: QUESTION_ID, message: "No.", gone: false }, [])).toBe(pending);
    // Refused for good: not waited on, whatever the page still says, until it names another ask.
    const gone = { step: "failed" as const, askId: QUESTION_ID, message: "Too late.", gone: true };
    expect(waitingOn(pending, gone, [])).toBeNull();
    const plan = pendingOf(PLAN);
    expect(waitingOn(plan, gone, [])).toBe(plan);
    expect(waitingOn(pending, { step: "idle" }, [answerEvent(QUESTION_ID, "A card\nWeb")])).toBeNull();
  });

  it("says how long in plain words", () => {
    expect([spanWords(20_000), spanWords(12 * MINUTE), spanWords(65 * MINUTE), spanWords(120 * MINUTE)]).toEqual([
      "under a minute",
      "12 min",
      "1 h 5 min",
      "2 h",
    ]);
    expect(askedWords(ago(20_000), NOW)).toBe("asked just now");
    expect(askedWords(ago(6 * MINUTE), NOW)).toBe("asked 6 min ago");
    expect(askedWords("not a time", NOW)).toBe("");
    expect(waitWords(ago(MINUTE), NOW)).toMatch(/^It stopped waiting at .+, and pauses with this question open\.$/);
    expect(waitWords("not a time", NOW)).toBe("");
  });
});
