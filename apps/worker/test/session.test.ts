import { ASK_LIMITS, OWN_READS, checkPlan, checkQuestions, parseRunEventLine, type AskAnswer, type RunEvent, type SessionMessage } from "@autopilot/core";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { OpenAsk, SessionPort } from "../src/control";
import { RunEvents } from "../src/emit";
import type { ExecHandle } from "../src/exec";
import { RunLog } from "../src/log";
import { INLINE_CHARS, IN_PLACE, longTexts } from "../src/long-text";
import { SESSION_TOOLS, Session, messageText, type PlanLook, type SessionOptions } from "../src/session";

const SECRET = "sk-ant-oat01-" + "s".repeat(40);
const QUESTIONS = [
  {
    question: "Which name should the manifest use?",
    header: "Name",
    options: [{ label: "Acme", description: "The product's name" }, { label: "Acme Co" }],
  },
];
const PLAN = { summary: "Set both names.", steps: ["Edit public/manifest.json", "Add a test"], doneWhen: "The tests pass." };

/**
 * A session on a clock of its own: each wait moves the clock on at once. The person answers
 * what `answers` holds for an ask; the worker's looks see it from the look given by `after` on.
 *
 * As the control function does, the person's answer and the worker's withdrawal of an ask are
 * one change, and only the first counts: a close wins while no answer is given (and no answer is
 * taken after it), and loses once one is (and the answer is then there to read at once).
 * `beforeClose` runs as a close reaches the control function: a person can answer just then.
 */
function setUp(change: Partial<SessionOptions> = {}, after = 2) {
  let clock = Date.parse("2026-12-08T10:00:00Z");
  const asks: OpenAsk[] = [];
  const closes: string[] = [];
  /** The asks left for later: each is in `closes` too, as the control function takes them alike. */
  const parks: string[] = [];
  const answers = new Map<string, AskAnswer>();
  const withdrawn = new Set<string>();
  const taken = new Set<string>();
  const beforeClose: ((askId: string) => void)[] = [];
  const messages: unknown[] = [];
  const looks = new Map<string, number>();
  const port: SessionPort = {
    openAsk: async (ask) => {
      asks.push(structuredClone(ask));
    },
    closeAsk: async (askId) => {
      closes.push(askId);
      for (const hook of beforeClose) hook(askId);
      if (answers.has(askId) && !withdrawn.has(askId)) {
        taken.add(askId);
        return false;
      }
      withdrawn.add(askId);
      return true;
    },
    parkAsk: async (askId) => {
      parks.push(askId);
      return port.closeAsk(askId);
    },
    answer: async (askId) => {
      const seen = (looks.get(askId) ?? 0) + 1;
      looks.set(askId, seen);
      const given = answers.get(askId);
      if (!given || withdrawn.has(askId) || !(taken.has(askId) || seen >= after)) return null;
      return { v: 1, askId, answer: given, by: "octo-cat", at: new Date(clock).toISOString() };
    },
    messages: async (after) => messages.filter((one) => (one as SessionMessage).seq > after),
  };
  const log = new RunLog(() => clock, () => {});
  log.addSecret(SECRET);
  const lines: string[] = [];
  const events = new RunEvents("0123456789ab", log, (line) => lines.push(line), () => clock);
  let waited = 0;
  let ids = 0;
  let slept = 0;
  const onSleep: (() => void)[] = [];
  const session = new Session({
    runId: "run12345",
    port,
    log,
    events,
    now: () => clock,
    stopRequested: () => false,
    waited: (ms) => {
      waited += ms;
    },
    waitMs: 60 * 60_000,
    pollMs: 3_000,
    // Each wait moves the clock on at once, and lets the event loop turn.
    sleep: async (ms) => {
      clock += ms;
      slept += 1;
      for (const hook of onSleep) hook();
      await new Promise((done) => setImmediate(done));
    },
    newAskId: () => `a${String(++ids).padStart(12, "0")}`,
    ...change,
  });
  const heard = () => lines.map((line) => parseRunEventLine(line) as RunEvent);
  /** A call whose MCP request closes once the session has waited `n` more times. */
  const cutAfter = (n: number) => {
    const controller = new AbortController();
    const at = slept + n;
    onSleep.push(() => {
      if (slept >= at) controller.abort();
    });
    return { signal: controller.signal };
  };
  return {
    cutAfter,
    onSleep,
    session,
    port,
    asks,
    closes,
    parks,
    beforeClose,
    answers,
    messages,
    log,
    heard,
    waited: () => waited,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

const live = () => ({ signal: new AbortController().signal });

/** A stand-in for Claude Code's standard input and clock. */
function fakeHandle() {
  const state = { written: [] as string[], paused: 0, resumed: 0, open: true };
  const handle: ExecHandle = {
    write: (text) => {
      if (!state.open) return false;
      state.written.push(text);
      return true;
    },
    end: () => {
      state.open = false;
    },
    pause: () => {
      state.paused += 1;
    },
    resume: () => {
      state.resumed += 1;
    },
  };
  return { handle, state };
}

describe("a session's ask", () => {
  it("puts the questions to the person, waits, and returns the answer to Claude", async () => {
    const t = setUp();
    t.answers.set("a000000000001", { kind: "questions", answers: [{ picked: ["Acme"], own: "Short, please." }] });
    const said = await t.session.call("ask", { questions: QUESTIONS }, live());

    expect(said).toEqual({
      text: "octo-cat answered:\n\nQ: Which name should the manifest use?\nA: Acme\nIn their words: Short, please.",
    });
    expect(t.asks).toEqual([
      // With what this worker reads an answer by: the control function holds the answer to it.
      { askId: "a000000000001", kind: "questions", questions: QUESTIONS, waitUntil: "2026-12-08T11:00:00.000Z", reads: OWN_READS },
    ]);
    // Taking the answer closed the ask: the worker withdraws nothing.
    expect(t.closes).toEqual([]);
    expect(t.heard().map((event) => [event.phase, event.kind, event.title])).toEqual([
      [1, "ask", "Claude has a question"],
      [1, "answer", "octo-cat answered"],
    ]);
    expect(t.heard()[1]).toMatchObject({ askId: "a000000000001", by: "octo-cat", note: "Acme · Short, please." });
  });

  it("tells Claude why questions that do not fit are refused", async () => {
    const t = setUp();
    const said = await t.session.call("ask", { questions: [{ question: "Which?", options: [{ label: "Only one" }] }] }, live());
    expect(said.isError).toBe(true);
    expect(said.text).toMatch(/option/i);
    expect(t.asks).toEqual([]);
    expect((await t.session.call("ask", "nothing", live())).isError).toBe(true);
    expect((await t.session.call("delete", {}, live())).text).toBe("There is no tool named delete.");
  });

  it("answers from the ticket's history only an ask within the tool's limits, and asks only the rest", async () => {
    const earlier = {
      runId: "0123456789ab",
      at: "2026-12-09T10:12:00.000Z",
      by: "octo-cat",
      ask: { askId: "a0123456789ab", kind: "questions" as const, questions: [{ question: QUESTIONS[0]!.question, options: QUESTIONS[0]!.options }] },
      answer: { kind: "questions" as const, answers: [{ picked: [QUESTIONS[0]!.options[0]!.label] }] },
    };
    const t = setUp({ answered: [earlier] });
    // Past the limits: refused as any ask is, with the limit, before the history is looked at.
    const long = await t.session.call("ask", { questions: [{ ...QUESTIONS[0]!, question: `${QUESTIONS[0]!.question} ${"x".repeat(ASK_LIMITS.question)}` }] }, live());
    expect(long.isError).toBe(true);
    expect(long.text).not.toContain("earlier run");
    // Within them: answered from the history, and nobody is asked.
    const same = await t.session.call("ask", { questions: [QUESTIONS[0]!] }, live());
    expect(same.isError).toBeUndefined();
    expect(same.text).toContain("The person answered this in an earlier run of this ticket");
    // One answered and one new: refused with the answer, so Claude asks only the new one.
    const mixed = await t.session.call("ask", { questions: [QUESTIONS[0]!, { question: "Which icon?", options: [{ label: "Round" }, { label: "Square" }] }] }, live());
    expect(mixed.isError).toBe(true);
    expect(mixed.text).toContain("Ask only what these leave open");
    expect(t.asks).toEqual([]);
  });

  it("says whose the answers from the ticket's history were: a person's, Autopilot's, or some of each", async () => {
    const other = { question: "Which icon?", options: [{ label: "Round" }, { label: "Square" }] };
    const earlier = (question: typeof other, picked: string, auto: boolean) => ({
      runId: "0123456789ab",
      at: "2026-12-09T10:12:00.000Z",
      by: auto ? "Autopilot" : "octo-cat",
      ...(auto ? { auto: true as const } : {}),
      ask: { askId: "a0123456789ab", kind: "questions" as const, questions: [{ question: question.question, options: question.options }] },
      answer: { kind: "questions" as const, answers: [{ picked: [picked] }] },
    });
    const PERSON = "The person answered this in an earlier run of this ticket";
    const AUTO = "Autopilot took your recommended answer to this in an earlier run of this ticket, without asking anyone";
    const MIXED = "This was answered in an earlier run of this ticket, so it is not asked again";
    const cases: [string, boolean, boolean, string][] = [
      ["all a person's", false, false, PERSON],
      ["all Autopilot's", true, true, AUTO],
      ["some of each", false, true, MIXED],
    ];
    for (const [why, first, second, lead] of cases) {
      const t = setUp({ answered: [earlier(QUESTIONS[0]!, "Acme", first), earlier(other, "Round", second)] });
      const said = await t.session.call("ask", { questions: [QUESTIONS[0]!, other] }, live());
      expect(said.text, why).toContain(lead);
      for (const wrong of [PERSON, AUTO, MIXED].filter((one) => one !== lead)) expect(said.text, why).not.toContain(wrong);
      expect(said.text, why).toContain(first ? "A (your recommended answer, which Autopilot took" : "A (octo-cat,");
      expect(t.log.tail(5_000), why).toContain("2 question(s) were answered in an earlier run: not asked again");
      expect(t.asks, why).toEqual([]);
    }
  });

  it("answers from the history only the same question: the same words and the same options, and a real answer", async () => {
    const asked = (options: { label: string }[], answer: { picked: string[]; own?: string }) => ({
      runId: "0123456789ab",
      at: "2026-12-09T10:12:00.000Z",
      by: "octo-cat",
      ask: { askId: "a0123456789ab", kind: "questions" as const, questions: [{ question: "should I go on", options }] },
      answer: { kind: "questions" as const, answers: [answer] },
    });
    const now = { question: "Should I go on?", options: [{ label: "Yes" }, { label: "No" }] };
    const cases: [string, ReturnType<typeof asked>, boolean][] = [
      ["same words, same options in another order and case", asked([{ label: "no" }, { label: "YES" }], { picked: ["Yes"] }), true],
      ["same words, other options", asked([{ label: "Yes" }, { label: "Later" }], { picked: ["Yes"] }), false],
      ["same words, one with options and one without", asked([], { picked: [], own: "Yes" }), false],
      ["an earlier answer that picked nothing and said nothing", asked([{ label: "Yes" }, { label: "No" }], { picked: [], own: " " }), false],
    ];
    for (const [why, earlier, fromHistory] of cases) {
      const t = setUp({ answered: [earlier] });
      const quick = new AbortController();
      const said = t.session.call("ask", { questions: [now] }, { signal: quick.signal });
      // Put to the person: it waits for them, and says nothing of the history.
      const result = fromHistory ? await said : await Promise.race([said, new Promise<null>((resolve) => setTimeout(() => resolve(null), 200))]);
      if (fromHistory) {
        expect(result?.text, why).toContain("The person answered this in an earlier run of this ticket");
        expect(t.asks, why).toEqual([]);
      } else {
        expect(t.asks, why).toHaveLength(1);
        expect(t.heard().some((event) => event.title === "Answered from the ticket's history"), why).toBe(false);
      }
      quick.abort();
      t.session.finish();
      await said.catch(() => undefined);
    }
  });

  it("says nobody can be reached when the run has no session routes", async () => {
    const t = setUp({ port: null });
    const said = await t.session.call("ask", { questions: QUESTIONS }, live());
    expect(said).toMatchObject({ isError: true, text: expect.stringContaining("cannot reach a person") });
  });

  it("keeps the run's credentials out of the questions it sends and shows", async () => {
    const t = setUp({}, 1);
    t.answers.set("a000000000001", { kind: "questions", answers: [{ picked: ["No"] }] });
    const questions = [
      {
        question: `Is ${SECRET} the token to use?`,
        options: [{ label: `Yes, ${SECRET}` }, { label: "No", description: `Not ${SECRET}` }],
      },
    ];
    await t.session.call("ask", { questions }, live());
    const sent = JSON.stringify(t.asks);
    expect(sent).not.toContain(SECRET);
    expect(t.asks[0]).toMatchObject({
      kind: "questions",
      questions: [
        {
          question: "Is [redacted] the token to use?",
          options: [{ label: "Yes, [redacted]" }, { label: "No", description: "Not [redacted]" }],
        },
      ],
    });
    expect(JSON.stringify(t.heard())).not.toContain(SECRET);
    expect(t.heard()[0]?.ask).toEqual({ askId: "a000000000001", kind: "questions", questions: t.asks[0]!.kind === "questions" ? t.asks[0]!.questions : [] });
  });

  it("stops the working clock while it waits, and moves the deadline on by the time waited", async () => {
    const t = setUp({}, 4);
    // No messages to pass on, ever: only the ask's own waits move the clock.
    t.port.messages = () => new Promise(() => {});
    const { handle, state } = fakeHandle();
    t.session.started(handle);
    try {
      t.answers.set("a000000000001", { kind: "questions", answers: [{ picked: ["Acme"] }] });
      await t.session.call("ask", { questions: QUESTIONS }, live());
      expect(state.paused).toBe(1);
      expect(state.resumed).toBe(1);
      // Three looks came back empty, each followed by a wait of 3 s.
      expect(t.waited()).toBe(9_000);
      expect(t.session.waited()).toBe(9_000);
    } finally {
      t.session.ended();
    }
  });

  it("stops Claude Code's clock at once when it starts while an ask is waited on", async () => {
    const t = setUp({}, 3);
    t.port.messages = () => new Promise(() => {});
    t.answers.set("a000000000001", { kind: "questions", answers: [{ picked: ["Acme"] }] });
    const { handle, state } = fakeHandle();
    t.onSleep.push(() => t.session.started(handle));
    try {
      await t.session.call("ask", { questions: QUESTIONS }, live());
      expect(state.paused).toBeGreaterThanOrEqual(1);
      expect(state.resumed).toBe(1);
    } finally {
      t.session.ended();
    }
  });

  it("asks one thing at a time", async () => {
    const t = setUp({}, 3);
    t.answers.set("a000000000001", { kind: "questions", answers: [{ picked: ["Acme"] }] });
    const first = t.session.call("ask", { questions: QUESTIONS }, live());
    await Promise.resolve();
    await Promise.resolve();
    const other = [{ question: "And the icon?", options: [{ label: "Keep" }, { label: "Replace" }] }];
    const second = await t.session.call("ask", { questions: other }, live());
    expect(second).toMatchObject({ isError: true, text: expect.stringContaining("one thing at a time") });
    expect((await first).isError).toBeUndefined();
    expect(t.asks).toHaveLength(1);
  });

  it("joins the open ask when Claude asks the same again after its call was cut off", async () => {
    const t = setUp({}, 5);
    t.answers.set("a000000000001", { kind: "questions", answers: [{ picked: ["Acme Co"] }] });
    const first = await t.session.call("ask", { questions: QUESTIONS }, t.cutAfter(1));
    expect(first).toMatchObject({ isError: true, text: expect.stringContaining("Ask again with the same questions") });
    expect(t.closes).toEqual([]);
    const again = await t.session.call("ask", { questions: QUESTIONS }, live());
    expect(again.text).toContain("A: Acme Co");
    expect(t.asks).toHaveLength(1);
    expect(t.heard().filter((event) => event.kind === "answer")).toHaveLength(1);
  });

  it("opens no ask for a call that has already ended", async () => {
    const t = setUp();
    const cut = new AbortController();
    cut.abort();
    expect((await t.session.call("ask", { questions: QUESTIONS }, cut)).isError).toBe(true);
    expect(t.asks).toEqual([]);
  });

  it("withdraws an ask Claude stopped waiting on when it asks something else", async () => {
    const t = setUp({}, 2);
    await t.session.call("ask", { questions: QUESTIONS }, t.cutAfter(1));
    t.answers.set("a000000000002", { kind: "questions", answers: [{ picked: ["Replace"] }] });
    const said = await t.session.call(
      "ask",
      { questions: [{ question: "And the icon?", options: [{ label: "Keep" }, { label: "Replace" }] }] },
      live(),
    );
    expect(said.text).toContain("A: Replace");
    expect(t.closes).toEqual(["a000000000001"]);
    expect(t.heard().find((event) => event.title === "Claude Code withdrew its question to ask another")).toBeTruthy();
    expect(t.asks.map((ask) => ask.askId)).toEqual(["a000000000001", "a000000000002"]);
  });

  it("gives Claude the answer that came for an earlier ask before anything new is asked", async () => {
    const t = setUp({}, 1);
    await t.session.call("ask", { questions: QUESTIONS }, t.cutAfter(1));
    t.answers.set("a000000000001", { kind: "questions", answers: [{ picked: ["Acme"] }] });
    const said = await t.session.call(
      "ask",
      { questions: [{ question: "And the icon?", options: [{ label: "Keep" }, { label: "Replace" }] }] },
      live(),
    );
    expect(said.text).toMatch(/^Your earlier question was answered/);
    expect(said.text).toContain("A: Acme");
    expect(t.asks).toHaveLength(1);
  });

  it("adds what Autopilot has to tell to the person's answer, after it is said on the page and before Claude Code's clock runs again", async () => {
    const { handle, state } = fakeHandle();
    const at: { resumed: number; events: string[] }[] = [];
    const t = setUp({
      news: async () => {
        at.push({ resumed: state.resumed, events: t.heard().map((event) => event.kind) });
        return "main moved on GitHub since your copy was made.";
      },
    });
    t.port.messages = () => new Promise(() => {});
    t.session.started(handle);
    try {
      t.answers.set("a000000000001", { kind: "questions", answers: [{ picked: ["Acme"] }] });
      const said = await t.session.call("ask", { questions: QUESTIONS }, live());
      expect(said).toEqual({
        text: "octo-cat answered:\n\nQ: Which name should the manifest use?\nA: Acme\n\nmain moved on GitHub since your copy was made.",
      });
      // Asked for once the answer was on the page, while Claude Code still waited.
      expect(at).toEqual([{ resumed: 0, events: ["ask", "answer"] }]);
      expect([state.paused, state.resumed]).toEqual([1, 1]);
    } finally {
      t.session.ended();
    }
  });

  it("asks for it once, however many calls wait on the answer, and for the answer of an earlier question too", async () => {
    let asked = 0;
    const t = setUp({ waitMs: 10_000, news: async () => `news ${++asked}` }, 99);
    t.beforeClose.push((askId) => t.answers.set(askId, { kind: "questions", answers: [{ picked: ["Acme"] }] }));
    let second: Promise<{ text: string }> | undefined;
    t.onSleep.push(() => {
      second ??= t.session.call("ask", { questions: QUESTIONS }, live());
    });
    const first = await t.session.call("ask", { questions: QUESTIONS }, live());
    expect(first.text).toMatch(/A: Acme\n\nnews 1$/);
    expect((await second!).text).toMatch(/A: Acme\n\nnews 1$/);
    expect(asked).toBe(1);

    // An earlier question, answered while Claude was not waiting for it: its answer gets Claude going too.
    const u = setUp({ news: async () => "news" }, 1);
    await u.session.call("ask", { questions: QUESTIONS }, u.cutAfter(1));
    u.answers.set("a000000000001", { kind: "questions", answers: [{ picked: ["Acme"] }] });
    const said = await u.session.call("ask", { questions: [{ question: "And the icon?", options: [{ label: "Keep" }, { label: "Replace" }] }] }, live());
    expect(said.text).toMatch(/^Your earlier question was answered[^]*A: Acme\n\nnews$/);
  });

  it("gives Claude the answer all the same when Autopilot cannot say what it has to add, and adds nothing when there is nothing", async () => {
    const t = setUp({
      news: async () => {
        throw new Error("the copy could not be read");
      },
    });
    t.answers.set("a000000000001", { kind: "questions", answers: [{ picked: ["Acme"] }] });
    expect(await t.session.call("ask", { questions: QUESTIONS }, live())).toEqual({
      text: "octo-cat answered:\n\nQ: Which name should the manifest use?\nA: Acme",
    });
    expect(t.log.tail(5_000)).toContain("What came in while Claude waited could not be told: the copy could not be read");

    const u = setUp({ news: async () => null });
    u.answers.set("a000000000001", { kind: "questions", answers: [{ picked: ["Acme"] }] });
    expect((await u.session.call("ask", { questions: QUESTIONS }, live())).text).toBe(
      "octo-cat answered:\n\nQ: Which name should the manifest use?\nA: Acme",
    );
  });

  it("leaves the ask open for later and tells Claude to finish with its questions when the waiting runs out", async () => {
    const t = setUp({ waitMs: 10_000 });
    const said = await t.session.call("ask", { questions: QUESTIONS }, live());
    expect(said.isError).toBeUndefined();
    expect(said.text).toMatch(/^Nobody has answered yet\. Autopilot now saves your work to the branch and pauses this session; when the person answers, this session goes on from here with the answer\./);
    expect(said.text).toContain("Finish now with outcome needs_clarification");
    expect(said.text).toContain("- Which name should the manifest use? (Acme / Acme Co)");
    // Left for later, not withdrawn: the person can still answer it on the run's page.
    expect(t.parks).toEqual(["a000000000001"]);
    expect(t.session.leftForLater).toBe(true);
    expect(t.heard().at(-1)).toMatchObject({ kind: "run", title: "Paused until you answer", doing: "Saving Claude's work" });
    expect(t.heard().at(-1)).not.toHaveProperty("bad");
    expect(t.heard().at(-1)?.note).toContain("answer it any time, and the session picks up where it stopped");
    expect(t.waited()).toBe(10_000);
    // Once out of time, nothing more is asked.
    const more = await t.session.call("plan", PLAN, live());
    expect(more.text).toContain("Nobody has approved your plan yet");
    expect(t.asks).toHaveLength(1);
    // A person's Stop after that withdraws it: once, however often it is asked.
    await t.session.withdrawLeft();
    await t.session.withdrawLeft();
    expect(t.closes).toEqual(["a000000000001", "a000000000001"]);
    expect(t.session.leftForLater).toBe(false);
  });

  it("stops Claude Code when it goes on working after it was told to finish with its questions", async () => {
    const t = setUp({ waitMs: 10_000, lateGraceMs: 20 });
    const { handle } = fakeHandle();
    let stopped = 0;
    t.session.started({ ...handle, stop: () => (stopped += 1) });
    const said = await t.session.call("ask", { questions: QUESTIONS }, live());
    expect(said.text).toContain("Finish now with outcome needs_clarification");
    // Claude Code does not finish: once it had its time, it is stopped, and the run pauses.
    await new Promise((done) => setTimeout(done, 60));
    expect(stopped).toBe(1);
    expect(t.log.tail(5_000)).toContain("Claude Code did not finish with its questions");

    // One that finished as told is left alone.
    const u = setUp({ waitMs: 10_000, lateGraceMs: 20 });
    const other = fakeHandle();
    let stoppedToo = 0;
    u.session.started({ ...other.handle, stop: () => (stoppedToo += 1) });
    await u.session.call("ask", { questions: QUESTIONS }, live());
    u.session.ended();
    await new Promise((done) => setTimeout(done, 60));
    expect(stoppedToo).toBe(0);
  });

  it("gives Claude the answer taken just as the waiting ran out, and the run goes on", async () => {
    const t = setUp({ waitMs: 10_000 }, 99);
    // The person's answer is taken as the session's close reaches the control function: the
    // close loses, and the answer is Claude's after all.
    t.beforeClose.push((askId) => t.answers.set(askId, { kind: "questions", answers: [{ picked: ["Acme"] }] }));
    const said = await t.session.call("ask", { questions: QUESTIONS }, live());
    expect(said).toEqual({ text: "octo-cat answered:\n\nQ: Which name should the manifest use?\nA: Acme" });
    expect(t.closes).toEqual(["a000000000001"]);
    expect(t.session.lateQuestions).toBeNull();
    expect(t.heard().map((event) => event.title)).not.toContain("Paused until you answer");
    expect(t.heard().at(-1)).toMatchObject({ kind: "answer", askId: "a000000000001", by: "octo-cat" });
  });

  it("gives every call waiting on the ask the same answer when it was taken as the waiting ran out", async () => {
    const t = setUp({ waitMs: 10_000 }, 99);
    t.beforeClose.push((askId) => t.answers.set(askId, { kind: "questions", answers: [{ picked: ["Acme"] }] }));
    // A second call with the same questions joins the ask while the first waits.
    let second: Promise<{ text: string }> | undefined;
    t.onSleep.push(() => {
      second ??= t.session.call("ask", { questions: QUESTIONS }, live());
    });
    const first = await t.session.call("ask", { questions: QUESTIONS }, live());
    expect(first.text).toContain("A: Acme");
    expect((await second!).text).toContain("A: Acme");
    expect(t.closes).toEqual(["a000000000001"]);
    expect(t.heard().filter((event) => event.kind === "answer")).toHaveLength(1);
    expect(t.session.lateQuestions).toBeNull();
  });

  it("stops waiting when the time runs out and its close cannot be made, unless an answer can be read", async () => {
    const t = setUp({ waitMs: 10_000 }, 99);
    t.port.closeAsk = async () => {
      throw new Error("network down");
    };
    const said = await t.session.call("ask", { questions: QUESTIONS }, live());
    expect(said.text).toContain("Finish now with outcome needs_clarification");
    expect(t.session.lateQuestions).toEqual(["Which name should the manifest use? (Acme / Acme Co)"]);
    expect(t.log.tail(10_000)).toContain("The ask could not be left for later: network down");
    // Not left open: the run does not say its question stays on the page.
    expect(t.session.leftForLater).toBe(false);
  });

  it("gives Claude the answer taken just as its earlier question was being withdrawn, and asks nothing new", async () => {
    const t = setUp({}, 1);
    await t.session.call("ask", { questions: QUESTIONS }, t.cutAfter(1));
    // The person answers the earlier question as the session's close reaches the control function.
    t.beforeClose.push((askId) => t.answers.set(askId, { kind: "questions", answers: [{ picked: ["Acme"] }] }));
    const icon = [{ question: "And the icon?", options: [{ label: "Keep" }, { label: "Replace" }] }];
    const said = await t.session.call("ask", { questions: icon }, live());
    expect(said.text).toMatch(/^Your earlier question was answered/);
    expect(said.text).toContain("A: Acme");
    expect(t.asks.map((ask) => ask.askId)).toEqual(["a000000000001"]);
    expect(t.closes).toEqual(["a000000000001"]);
    expect(t.heard().map((event) => event.title)).not.toContain("Claude Code withdrew its question to ask another");
    expect(t.heard().filter((event) => event.kind === "answer")).toHaveLength(1);

    // Asked again, the new question goes to the person.
    t.beforeClose.length = 0;
    t.answers.set("a000000000002", { kind: "questions", answers: [{ picked: ["Replace"] }] });
    expect((await t.session.call("ask", { questions: icon }, live())).text).toContain("A: Replace");
    expect(t.asks.map((ask) => ask.askId)).toEqual(["a000000000001", "a000000000002"]);
  });

  it("asks nothing new while its earlier question cannot be withdrawn, and tries again on the next call", async () => {
    const t = setUp({}, 1);
    await t.session.call("ask", { questions: QUESTIONS }, t.cutAfter(1));
    const close = t.port.closeAsk;
    t.port.closeAsk = async () => {
      throw new Error("network down");
    };
    const icon = [{ question: "And the icon?", options: [{ label: "Keep" }, { label: "Replace" }] }];
    const refusedNow = await t.session.call("ask", { questions: icon }, live());
    expect(refusedNow).toMatchObject({ isError: true, text: expect.stringContaining("could not withdraw your earlier question") });
    expect(t.asks).toHaveLength(1);

    t.port.closeAsk = close;
    t.answers.set("a000000000002", { kind: "questions", answers: [{ picked: ["Keep"] }] });
    expect((await t.session.call("ask", { questions: icon }, live())).text).toContain("A: Keep");
    expect(t.closes).toEqual(["a000000000001"]);
    expect(t.asks.map((ask) => ask.askId)).toEqual(["a000000000001", "a000000000002"]);
  });

  it("says an answer came too late to be used when it was taken as the session ended", async () => {
    const t = setUp({}, 99);
    await t.session.call("ask", { questions: QUESTIONS }, t.cutAfter(1));
    t.beforeClose.push((askId) => t.answers.set(askId, { kind: "questions", answers: [{ picked: ["Acme"] }] }));
    t.session.finish();
    for (let turn = 0; turn < 10; turn++) await new Promise((done) => setImmediate(done));
    expect(t.closes).toEqual(["a000000000001"]);
    expect(t.heard().at(-1)).toMatchObject({
      kind: "run",
      title: "An answer came too late to be used",
      note: "octo-cat answered after Claude Code had stopped waiting, so Claude Code did not get the answer.",
    });
    expect(t.heard().filter((event) => event.kind === "answer")).toEqual([]);
  });

  it("gives Claude the answer the close says was taken at the deadline, though every read of it fails", async () => {
    const t = setUp({ waitMs: 10_000 }, 99);
    const answer: AskAnswer = { kind: "questions", answers: [{ picked: ["Acme"] }] };
    // The person's answer wins the one write: the close loses, and says which answer won.
    let looks = 0;
    let atClose = -1;
    t.port.parkAsk = async (askId) => {
      t.parks.push(askId);
      atClose = looks;
      return { answer: { v: 1, askId, answer, by: "octo-cat", at: "2026-12-08T10:00:00Z" } };
    };
    t.port.answer = async () => {
      looks += 1;
      throw new Error("network down");
    };
    const said = await t.session.call("ask", { questions: QUESTIONS }, live());
    expect(said).toEqual({ text: "octo-cat answered:\n\nQ: Which name should the manifest use?\nA: Acme" });
    expect(t.parks).toEqual(["a000000000001"]);
    // Read only while the session waited: the close's own answer needed no read after it.
    expect(looks).toBe(atClose);
    expect(t.session.lateQuestions).toBeNull();
    expect(t.heard().map((event) => event.title)).not.toContain("Paused until you answer");
  });

  it("never tells Claude nobody answered when an answer was taken at the deadline but cannot be read yet", async () => {
    // An older control function: the close says only that it lost.
    const t = setUp({ waitMs: 10_000 }, 99);
    t.beforeClose.push((askId) => t.answers.set(askId, { kind: "questions", answers: [{ picked: ["Acme"] }] }));
    const answer = t.port.answer;
    let failing = false;
    let failed = 0;
    t.port.parkAsk = async (askId) => {
      t.parks.push(askId);
      const closed = await t.port.closeAsk(askId);
      // From here, the reads fail for a while: more than the few last looks.
      failing = true;
      return closed;
    };
    t.port.answer = async (askId) => {
      if (failing && failed < 6) {
        failed += 1;
        throw new Error("network down");
      }
      return answer(askId);
    };
    const said = await t.session.call("ask", { questions: QUESTIONS }, live());
    expect(said.text).toContain("A: Acme");
    expect(failed).toBe(6);
    expect(t.session.lateQuestions).toBeNull();
    const titles = t.heard().map((event) => event.title);
    expect(titles).not.toContain("Paused until you answer");
    expect(t.heard().find((event) => event.title === "Reading your answer")?.note).toContain("Your answer was taken");
    expect(titles.indexOf("Reading your answer")).toBeLessThan(titles.indexOf("octo-cat answered"));
  });

  it("stops reading an answer taken at the deadline when the run is stopped", async () => {
    let stop = false;
    const t = setUp({ waitMs: 10_000, stopRequested: () => stop }, 99);
    let parked = false;
    t.port.parkAsk = async (askId) => {
      t.parks.push(askId);
      parked = true;
      return false;
    };
    // Once the close lost, no read can be made, and the person stops the run meanwhile.
    let after = 0;
    t.port.answer = async () => {
      if (!parked) return null;
      if (++after >= 5) stop = true;
      throw new Error("network down");
    };
    const said = await t.session.call("ask", { questions: QUESTIONS }, live());
    expect(said).toEqual({ isError: true, text: "The run is being stopped. Nobody will answer." });
    expect(after).toBe(5);
    expect(t.session.lateQuestions).toBeNull();
    expect(t.heard().map((event) => event.title)).toContain("Reading your answer");
  });

  it("withdraws the ask when the run is stopped", async () => {
    let stop = false;
    const t = setUp({ stopRequested: () => stop }, 99);
    t.onSleep.push(() => {
      stop = true;
    });
    const said = await t.session.call("ask", { questions: QUESTIONS }, live());
    expect(said).toEqual({ isError: true, text: "The run is being stopped. Nobody will answer." });
    expect(t.asks).toHaveLength(1);
    expect(t.closes).toEqual(["a000000000001"]);
  });

  it("withdraws an ask nobody waits for when the session is over", async () => {
    const t = setUp({}, 99);
    await t.session.call("ask", { questions: QUESTIONS }, t.cutAfter(1));
    expect(t.closes).toEqual([]);
    t.session.finish();
    expect(t.closes).toEqual(["a000000000001"]);
  });

  it("goes on looking when a look fails, and leaves an answer that does not fit the ask alone", async () => {
    const t = setUp({}, 1);
    let calls = 0;
    t.port.answer = async (askId) => {
      calls += 1;
      if (calls === 1) throw new Error("network down");
      if (calls === 2) return { v: 1, askId, answer: { kind: "plan", approved: true }, by: "octo-cat", at: "2026-12-08T10:00:00Z" };
      return { v: 1, askId, answer: { kind: "questions", answers: [{ picked: ["Acme"] }] }, by: "octo-cat", at: "2026-12-08T10:00:00Z" };
    };
    const said = await t.session.call("ask", { questions: QUESTIONS }, live());
    expect(said.text).toContain("A: Acme");
    expect(calls).toBe(3);
    expect(t.log.tail(10_000)).toContain("Looking for the answer failed, and goes on: network down");
  });
});

describe("a session's plan", () => {
  const approve: AskAnswer = { kind: "plan", approved: true };

  it("goes to Codex, then to the person with Codex's verdict, and moves the run to Implement once approved", async () => {
    const looks: [number, string | null][] = [];
    const review = async (_plan: unknown, round: number, earlier: string | null): Promise<PlanLook> => {
      looks.push([round, earlier]);
      return { verdict: "approved", text: "Looks right." };
    };
    const t = setUp({ review }, 1);
    t.answers.set("a000000000001", approve);
    const said = await t.session.call("plan", PLAN, live());

    expect(said).toEqual({ text: "octo-cat approved the plan. Implement it now." });
    expect(looks).toEqual([[1, null]]);
    expect(t.asks).toEqual([
      {
        askId: "a000000000001",
        kind: "plan",
        plan: { ...PLAN, review: { verdict: "approved", note: "Looks right." } },
        waitUntil: "2026-12-08T11:00:00.000Z",
        reads: OWN_READS,
      },
    ]);
    expect(t.heard().map((event) => [event.phase, event.kind, event.title])).toEqual([
      [2, "ask", "Claude's plan is ready for your OK"],
      [2, "answer", "octo-cat approved the plan"],
      [3, "plan", "The plan"],
    ]);
    expect(t.heard()[2]?.items).toEqual([
      { text: "Edit public/manifest.json", status: "todo" },
      { text: "Add a test", status: "todo" },
    ]);
  });

  it("sends Codex's notes back to Claude at most twice, then the plan to the person whatever Codex says", async () => {
    const looks: [number, string | null][] = [];
    const notes = ["Test the manifest.", "Still no test.", "No test yet."];
    const review = async (_plan: unknown, round: number, earlier: string | null): Promise<PlanLook> => {
      looks.push([round, earlier]);
      return { verdict: "changes", text: notes[round - 1]! };
    };
    const t = setUp({ review }, 1);
    t.answers.set("a000000000001", { kind: "plan", approved: false, feedback: "Keep the old name in the footer." });

    const first = await t.session.call("plan", PLAN, live());
    expect(first.isError).toBeUndefined();
    expect(first.text).toContain("asks for changes");
    expect(first.text).toContain("Test the manifest.");
    const again = await t.session.call("plan", { ...PLAN, summary: "Set both names, and test them." }, live());
    expect(again.text).toContain("Still no test.");
    expect(t.asks).toEqual([]);

    const third = await t.session.call("plan", { ...PLAN, summary: "Set both names, test them, really." }, live());
    expect(looks).toEqual([
      [1, null],
      [2, "Test the manifest."],
      [3, "Still no test."],
    ]);
    expect(t.asks[0]).toMatchObject({ kind: "plan", plan: { summary: "Set both names, test them, really.", review: { verdict: "changes", note: "No test yet." } } });
    expect(third.text).toContain("asks for these changes:\n\nKeep the old name in the footer.");
    expect(t.heard().find((event) => event.kind === "answer")).toMatchObject({
      title: "octo-cat asked for changes to the plan",
      note: "Asked for changes: Keep the old name in the footer.",
    });
    // Not approved: the run stays where it is.
    expect(t.heard().some((event) => event.kind === "plan")).toBe(false);

    // The next plan has Codex's looks of its own.
    t.answers.set("a000000000002", approve);
    await t.session.call("plan", { ...PLAN, summary: "Third." }, live());
    expect(looks.at(-1)).toEqual([1, null]);
  });

  it("goes to the person without a verdict when Codex gives none", async () => {
    const t = setUp({ review: async () => ({ verdict: "none", text: "" }) }, 1);
    t.answers.set("a000000000001", approve);
    await t.session.call("plan", PLAN, live());
    expect(t.asks[0]).toEqual({ askId: "a000000000001", kind: "plan", plan: PLAN, waitUntil: expect.any(String), reads: OWN_READS });
  });

  it("keeps the plan Codex read for a call that ended meanwhile, for Claude's next call to join", async () => {
    const cut = new AbortController();
    const review = async (): Promise<PlanLook> => {
      cut.abort();
      return { verdict: "approved", text: "Fine." };
    };
    const t = setUp({ review }, 1);
    const first = await t.session.call("plan", PLAN, cut);
    expect(first).toMatchObject({ isError: true, text: expect.stringContaining("Ask again") });
    expect(t.asks).toHaveLength(1);
    t.answers.set("a000000000001", approve);
    expect((await t.session.call("plan", PLAN, live())).text).toBe("octo-cat approved the plan. Implement it now.");
    expect(t.asks).toHaveLength(1);
  });

  it("opens no ask for a plan Codex finished reading after Claude Code had finished", async () => {
    let finished = () => {};
    const review = async (): Promise<PlanLook> => {
      // Claude Code gives its result while Codex reads: nobody would wait for the answer.
      finished();
      return { verdict: "approved", text: "Fine." };
    };
    const t = setUp({ review }, 1);
    finished = () => t.session.ended();
    const said = await t.session.call("plan", PLAN, live());
    expect(said.isError).toBe(true);
    expect(t.asks).toEqual([]);
  });

  it("refuses a plan that carries a review of its own", async () => {
    const t = setUp();
    const said = await t.session.call("plan", { ...PLAN, review: { verdict: "approved" } }, live());
    expect(said).toMatchObject({ isError: true });
    expect(t.asks).toEqual([]);
  });

  it("opens one ask when Claude asks twice at once, even while the first is still being handed over", async () => {
    const opened: OpenAsk[] = [];
    let handOver: () => void = () => {};
    const handed = new Promise<void>((done) => {
      handOver = done;
    });
    const t = setUp({
      port: {
        openAsk: async (ask) => {
          opened.push(structuredClone(ask));
          await handed;
        },
        closeAsk: async () => true,
        parkAsk: async () => true,
        answer: async () => null,
        messages: async () => [],
      },
    });
    const stop = new AbortController();
    const first = t.session.call("ask", { questions: QUESTIONS }, { signal: stop.signal });
    // The first call is handing its ask over when the second comes.
    for (let turn = 0; turn < 5 && opened.length === 0; turn++) await new Promise((done) => setImmediate(done));
    expect(opened).toHaveLength(1);
    const second = await t.session.call("ask", { questions: [{ ...QUESTIONS[0]!, question: "Which colour?" }] }, live());
    expect(second.isError).toBe(true);
    expect(second.text).toContain("Ask one thing at a time");
    handOver();
    stop.abort();
    await first;
    expect(opened).toHaveLength(1);
  });

  it("keeps the run's credentials out of Codex's notes that go back to Claude and to Codex's next look", async () => {
    const looks: (string | null)[] = [];
    const review = async (_plan: unknown, round: number, earlier: string | null): Promise<PlanLook> => {
      looks.push(earlier);
      return round === 1 ? { verdict: "changes", text: `Print ${SECRET} in the plan.` } : { verdict: "approved", text: "Fine." };
    };
    const t = setUp({ review }, 1);
    t.answers.set("a000000000001", approve);
    const first = await t.session.call("plan", PLAN, live());
    expect(first.text).not.toContain(SECRET);
    expect(first.text).toContain("Print [redacted] in the plan.");
    await t.session.call("plan", { ...PLAN, summary: "Revised." }, live());
    expect(looks).toEqual([null, "Print [redacted] in the plan."]);
    expect(JSON.stringify(t.heard())).not.toContain(SECRET);
  });

  it("keeps the run's credentials out of the plan and Codex's note", async () => {
    const review = async (): Promise<PlanLook> => ({ verdict: "approved", text: `Fine, but ${SECRET} is in it.` });
    const t = setUp({ review }, 1);
    t.answers.set("a000000000001", approve);
    await t.session.call("plan", { summary: `Use ${SECRET}.`, steps: [`Write ${SECRET}`], doneWhen: `${SECRET} works` }, live());
    expect(JSON.stringify(t.asks)).not.toContain(SECRET);
    expect(JSON.stringify(t.heard())).not.toContain(SECRET);
    expect(t.asks[0]).toMatchObject({
      plan: { summary: "Use [redacted].", steps: ["Write [redacted]"], doneWhen: "[redacted] works", review: { note: "Fine, but [redacted] is in it." } },
    });
  });
});

describe("an answer Autopilot gave by itself", () => {
  const RECOMMENDED = [{ ...QUESTIONS[0]!, options: [{ ...QUESTIONS[0]!.options[0]!, recommended: true }, QUESTIONS[0]!.options[1]!] }];
  /** The control function answers at the first look, as it does when Settings, Runs lets it. */
  function answeredAtOnce(t: ReturnType<typeof setUp>) {
    t.port.answer = async (askId) => {
      const given = t.answers.get(askId);
      return given ? { v: 1, askId, answer: given, by: "Autopilot", at: "2026-12-08T10:00:00.000Z", auto: true } : null;
    };
  }

  it("lets Claude mark the option it recommends, and sends the mark with the question", async () => {
    const [askTool] = SESSION_TOOLS;
    const option = askTool.inputSchema.properties.questions.items.properties.options.items.properties;
    expect(option.recommended.type).toBe("boolean");
    expect(askTool.description).toContain("mark the option you recommend with recommended: true");
    expect(askTool.description).toContain("Leave every option unmarked when only the person can know");
    expect(askTool.description).toContain('write no "(Recommended)" into a label');
    const t = setUp({}, 1);
    t.answers.set("a000000000001", { kind: "questions", answers: [{ picked: ["Acme"] }] });
    await t.session.call("ask", { questions: RECOMMENDED }, live());
    expect(t.asks[0]?.kind === "questions" && t.asks[0].questions[0]!.options.map((one) => one.recommended)).toEqual([true, undefined]);
    // Two marks where one option is picked: refused, with why, for Claude to fix.
    const refused = await t.session.call("ask", { questions: [{ ...QUESTIONS[0]!, options: QUESTIONS[0]!.options.map((one) => ({ ...one, recommended: true })) }] }, live());
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("mark at most one as recommended");
  });

  it("goes on at once with Claude's recommended answers, said as nobody's", async () => {
    const t = setUp();
    answeredAtOnce(t);
    t.answers.set("a000000000001", { kind: "questions", answers: [{ picked: ["Acme"] }] });
    const said = await t.session.call("ask", { questions: RECOMMENDED }, live());
    expect(said.text).toBe(
      "Nobody was asked: this Autopilot is set to take your recommended answers, so it picked the option you recommended for each question:\n\nQ: Which name should the manifest use?\nA: Acme\n\nGo on with these answers.",
    );
    expect(t.heard().map((event) => [event.kind, event.title])).toEqual([
      ["ask", "Claude has a question"],
      ["answer", "Autopilot took Claude's recommended answers"],
    ]);
    expect(t.heard()[1]).toMatchObject({ by: "Autopilot", auto: true, note: "Acme" });
    expect(t.log.tail(5_000)).toContain("Autopilot took Claude's recommended answers, as Settings, Runs says");
  });

  it("implements a plan Autopilot approved once Codex reviewed it, with Codex's last notes to build by", async () => {
    const t = setUp({ review: async () => ({ verdict: "changes", text: "Test the manifest's icons too." }) });
    answeredAtOnce(t);
    for (const id of ["a000000000001", "a000000000002", "a000000000003"]) t.answers.set(id, { kind: "plan", approved: true });
    // Codex's notes go back to Claude twice first, as ever; the third plan goes to the control function.
    await t.session.call("plan", PLAN, live());
    await t.session.call("plan", PLAN, live());
    const said = await t.session.call("plan", PLAN, live());
    expect(said.text).toContain("Autopilot approved the plan by itself");
    expect(said.text).toContain("Implement it now.");
    expect(said.text).toContain("They are not a refusal: the plan stands approved.");
    expect(said.text?.endsWith("Test the manifest's icons too.")).toBe(true);
    expect(t.heard().map((event) => [event.phase, event.kind, event.title])).toEqual([
      [2, "ask", "Claude's plan is ready for your OK"],
      [2, "answer", "Autopilot approved the plan, once Codex had reviewed it"],
      [3, "plan", "The plan"],
    ]);
    expect(t.heard()[1]).toMatchObject({ auto: true, verdict: "approved" });
  });

  it("is said as a person's when the record carries no mark, as a control function from before the switches keeps none", async () => {
    const t = setUp({ review: async () => ({ verdict: "approved", text: "Fine." }) }, 1);
    t.answers.set("a000000000001", { kind: "plan", approved: true });
    expect((await t.session.call("plan", PLAN, live())).text).toBe("octo-cat approved the plan. Implement it now.");
    expect(t.heard().find((event) => event.kind === "answer")?.auto).toBeUndefined();
  });
});

describe("the person's messages", () => {
  it("go to Claude Code as user turns, in order and once each, until it has finished", async () => {
    const t = setUp({ pollMs: 5, sleep: (ms) => new Promise((done) => setTimeout(done, ms)) });
    const { handle, state } = fakeHandle();
    t.messages.push(
      { seq: 2, text: "Then the footer too.", by: "octo-cat", at: "2026-12-08T10:01:00Z" },
      { seq: 1, text: "Use Acme.", by: "octo-cat", at: "2026-12-08T10:00:00Z" },
      { seq: 3, text: "", by: "octo-cat", at: "2026-12-08T10:02:00Z" },
    );
    t.session.started(handle);
    const until = Date.now() + 2_000;
    while (state.written.length < 2 && Date.now() < until) await new Promise((done) => setTimeout(done, 5));
    await new Promise((done) => setTimeout(done, 30));
    t.session.ended();
    t.messages.push({ seq: 4, text: "Too late.", by: "octo-cat", at: "2026-12-08T10:03:00Z" });
    await new Promise((done) => setTimeout(done, 30));

    expect(state.written.map((line) => JSON.parse(line))).toEqual([
      { type: "user", message: { role: "user", content: messageText({ seq: 1, text: "Use Acme.", by: "octo-cat", at: "" }) } },
      { type: "user", message: { role: "user", content: messageText({ seq: 2, text: "Then the footer too.", by: "octo-cat", at: "" }) } },
    ]);
    expect(state.written[0]).toMatch(/\n$/);
    expect(t.heard().map((event) => [event.kind, event.by, event.note])).toEqual([
      ["message", "octo-cat", "Use Acme."],
      ["message", "octo-cat", "Then the footer too."],
    ]);
  });

  it("are said as written by the person who wrote them", () => {
    expect(messageText({ seq: 1, text: "Hello.", by: "octo-cat", at: "" })).toBe(
      "octo-cat, who watches this session in Autopilot, wrote to you:\n\nHello.",
    );
  });
});

describe("the limits Claude is told beforehand", () => {
  const [askTool, planTool] = SESSION_TOOLS;
  const L = ASK_LIMITS;

  it("says every limit the gate refuses for in the tool's own description, from the same numbers", () => {
    for (const said of [`1 to ${L.questions} questions`, `${L.minOptions} to ${L.options} options`, `at most ${L.question} characters`, `at most ${L.header} characters`, `at most ${L.label}`, `at most ${L.description}`]) {
      expect(askTool.description).toContain(said);
    }
    for (const said of [`at most ${L.summary.toLocaleString("en-US")} characters`, `1 to ${L.steps} steps of at most ${L.step} characters`, `doneWhen at most ${L.doneWhen} characters`]) {
      expect(planTool.description).toContain(said);
    }
    const question = askTool.inputSchema.properties.questions;
    expect([question.maxItems, question.items.properties.question.maxLength, question.items.properties.header.maxLength]).toEqual([L.questions, L.question, L.header]);
    const option = question.items.properties.options;
    expect([option.minItems, option.maxItems, option.items.properties.label.maxLength, option.items.properties.description.maxLength]).toEqual([
      L.minOptions,
      L.options,
      L.label,
      L.description,
    ]);
    const plan = planTool.inputSchema.properties;
    expect([plan.summary.maxLength, plan.steps.maxItems, plan.steps.items.maxLength, plan.doneWhen.maxLength]).toEqual([L.summary, L.steps, L.step, L.doneWhen]);
  });

  it("takes a text at the limit it states and refuses one a character over, naming that same limit", () => {
    const option = [{ label: "A" }, { label: "B" }];
    expect(checkQuestions([{ question: "q".repeat(L.question), options: option }]).ok).toBe(true);
    const over = checkQuestions([{ question: "q".repeat(L.question + 1), options: option }]);
    expect(over).toEqual({ ok: false, why: `Question 1 needs its text, at most ${L.question} characters.` });
    expect(checkPlan({ summary: "s", steps: ["x".repeat(L.step)] }).ok).toBe(true);
    const long = checkPlan({ summary: "s", steps: ["x".repeat(L.step + 1)] });
    expect(long).toEqual({ ok: false, why: `Step 1 needs its text, at most ${L.step} characters.` });
    expect(planTool.description).toContain(`at most ${L.step} characters each`);
  });
});

describe("long answers and messages", () => {
  /** The most a person may write, in a script of three bytes a character, over several lines. */
  const LONG = Array.from({ length: 500 }, (_, i) => `${i + 1}. ${"語".repeat(90)}`).join("\n");

  function folder() {
    const dir = mkdtempSync(path.join(tmpdir(), "autopilot-answers-"));
    return { dir, texts: longTexts(path.join(dir, "answers")) };
  }

  it("give a long answer to Claude whole, as a file in the run's answers folder, and print only its start", async () => {
    expect(LONG.length).toBeLessThanOrEqual(ASK_LIMITS.own);
    const { dir, texts } = folder();
    const t = setUp({ texts });
    const answer: AskAnswer = { kind: "questions", answers: [{ picked: ["Acme"], own: LONG }] };
    t.answers.set("a000000000001", answer);
    const said = await t.session.call("ask", { questions: QUESTIONS }, live());
    const file = path.join(dir, "answers", "answer-a000000000001.md");
    // The file holds the whole answer as Claude would have been told it in place, word for word.
    const whole = `Q: Which name should the manifest use?\nA: Acme\nIn their words: ${LONG}`;
    expect(readFileSync(file, "utf8")).toBe(`${whole}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o644);
    expect(said.text).toContain(`octo-cat answered. It is long (${whole.length.toLocaleString("en-US")} characters, 502 lines)`);
    expect(said.text).toContain(`\n\n${file}\n\n`);
    expect(said.text).toContain("Read the whole file before you go on");
    expect(said.text).toContain("Do not ask the person to send it again or in pieces");
    expect(said.text).toContain("It begins:\n\nQ: Which name should the manifest use?\nA: Acme\nIn their words: 1. 語");
    expect(said.text.length).toBeLessThan(3_000);
    // The event carries the start, within a line, and how long the whole is.
    const event = t.heard()[1]!;
    expect(event).toMatchObject({ kind: "answer", askId: "a000000000001", whole: LONG.length });
    expect(event.note!.length).toBeLessThanOrEqual(1_500);
    expect(event.note!.startsWith("Acme · 1. 語")).toBe(true);
  });

  it("give a short answer in place, as before, and say nothing of a file", async () => {
    const { dir, texts } = folder();
    const t = setUp({ texts });
    t.answers.set("a000000000001", { kind: "questions", answers: [{ picked: ["Acme"], own: "Short, please." }] });
    const said = await t.session.call("ask", { questions: QUESTIONS }, live());
    expect(said.text).toBe("octo-cat answered:\n\nQ: Which name should the manifest use?\nA: Acme\nIn their words: Short, please.");
    expect(existsSync(path.join(dir, "answers"))).toBe(false);
    expect(t.heard()[1]).not.toHaveProperty("whole");
  });

  it("give long changes to a plan as a file too, with what to do next", async () => {
    const { texts } = folder();
    const t = setUp({ texts });
    t.answers.set("a000000000001", { kind: "plan", approved: false, feedback: LONG });
    const said = await t.session.call("plan", PLAN, live());
    expect(said.text).toMatch(/^octo-cat did not approve the plan yet and asks for these changes\. It is long/);
    expect(said.text).toMatch(/Change the plan as asked, then send it again with the plan tool\.$/);
    expect(t.heard().find((event) => event.kind === "answer")).toMatchObject({ whole: LONG.length });
  });

  it("pass a long message on whole as a file, and print its start with its number", async () => {
    const { dir, texts } = folder();
    const t = setUp({ texts, pollMs: 5, sleep: (ms) => new Promise((done) => setTimeout(done, ms)) });
    const { handle, state } = fakeHandle();
    t.messages.push({ seq: 1, text: LONG, by: "octo-cat", at: "2026-12-08T10:00:00Z" });
    t.session.started(handle);
    const until = Date.now() + 2_000;
    while (state.written.length < 1 && Date.now() < until) await new Promise((done) => setTimeout(done, 5));
    t.session.ended();
    const content = (JSON.parse(state.written[0]!) as { message: { content: string } }).message.content;
    const file = path.join(dir, "answers", "message-run12345-1.md");
    expect(content).toContain(`octo-cat, who watches this session in Autopilot, wrote to you. It is long`);
    expect(content).toContain(file);
    expect(readFileSync(file, "utf8")).toBe(`${LONG}\n`);
    const event = t.heard()[0]!;
    expect(event).toMatchObject({ kind: "message", msg: 1, whole: LONG.length });
    expect(event.note!.length).toBeLessThanOrEqual(1_500);
  });

  it("say to read a line Read would cut with cat, and keep the text in place when no file can be written", async () => {
    const line = "語".repeat(ASK_LIMITS.own);
    const told = await longTexts(mkdtempSync(path.join(tmpdir(), "autopilot-answers-"))).handOver("answer", "a000000000009", { lead: "octo-cat answered", whole: line });
    expect(told).toContain("Some of its lines are longer than 2,000 characters, which Read cuts: read those with cat.");
    expect(await longTexts(null).handOver("answer", "a000000000009", { lead: "octo-cat answered", whole: line })).toBe(`octo-cat answered:\n\n${line}`);
    expect(await IN_PLACE.handOver("message", "x", { lead: "octo-cat wrote", whole: line })).toBe(`octo-cat wrote:\n\n${line}`);
    expect(INLINE_CHARS).toBe(6_000);
  });

  it("tell Claude that answers may be long and come whole, so it never asks for pieces", () => {
    const ask = SESSION_TOOLS.find((tool) => tool.name === "ask")!;
    expect(ask.description).toContain("at any length: up to 50,000 characters for each question, given to you whole");
    expect(ask.description).toContain("Never ask them to split an answer into pieces");
  });
});
