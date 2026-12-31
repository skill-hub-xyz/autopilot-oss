/**
 * Made-up answers for a live session: a coding run on ENG-918 that asks the person a question,
 * then waits for its plan to be approved, and carries on once it is. A message sent to it shows
 * in its stream a moment later. Every ticket, person and address here is invented; an address
 * is on example.com.
 *
 * The session waits on each ask as a real one does: nothing more comes until it is answered
 * on its page. Asking for changes to the plan has Claude send it again, with the change in it.
 *
 * `?sample=parked`: nobody answers in time, so the run pauses a moment after it asks, with
 * Claude's work saved and the question left open. Answering it then starts the ticket's next run.
 *
 * `?sample=kept`: as `parked`, and the question was answered once the run was over, but the run
 * that answer starts did not start (Autopilot was paused then): the card shows the kept answer
 * and Start the run.
 *
 * `?sample=long`: the question was answered already, with a long specification pasted in the
 * person's own words: the page shows its start, and Show all fetches the whole. The plan waits.
 *
 * `?sample=auto-all`: Settings, Runs' two switches are on. Claude recommended an answer to each
 * question, so Autopilot takes them a moment after it asks, and approves the plan once Codex has
 * reviewed it (Codex's last look still asked for changes): nobody is asked. `?sample=auto`: only
 * "Approve plans automatically" is on, so the question waits for a person, with Claude's
 * recommended options marked, and the plan is approved by itself after the answer.
 *
 * A long answer or message is printed as the worker prints it: its start in the note, how long it
 * is in `whole`, and the whole kept for GET /api/runs/:id/said.
 */
import { AUTO_BY, EVENT_LIMITS, answerExcerpt, autoAnswerOf, checkAnswer, checkMessage, excerpt } from "@autopilot/core/screens";
import type {
  AnswerAskResult,
  AnswerRecord,
  Ask,
  AskAnswer,
  AskPlan,
  PendingAsk,
  RunEvent,
  RunEventsPage,
  RunSummary,
  SessionMessage,
  SessionMessageResult,
  SessionSaid,
  StopRunResult,
} from "../api/types";
import type { SampleAnswer } from "./registry";
import { sampleRunAuto } from "./settings";

const SECOND = 1000;
const HOUR = 60 * 60 * SECOND;
/** How long the session waits on an ask, as docs/sessions.md caps it. */
const WAIT_MS = 2 * HOUR;

export const SESSION_TICKET = "ENG-918";
export const SESSION_RUN = "6c4d2f1e0a93";
export const SESSION_TITLE = "Sign in with a passkey";
export const SESSION_URL = `https://example.com/linear/${SESSION_TICKET}`;
const BRANCH = "autopilot/eng-918-sign-in-with-a-passkey";
const PULL = "https://example.com/pulls/web/16";
const PERSON = "sample-approver";
const DOING = "Claude Code is working on the ticket";

type Step = Omit<RunEvent, "v" | "seq" | "ts" | "runId">;

const QUESTION: Ask = {
  askId: "a3f9c2e1b7d40",
  kind: "questions",
  questions: [
    {
      header: "Sign-in page",
      // It says what the run looked up and read before it asked (docs/how-it-works.md, "What a run can look up and read").
      question: "I looked up ENG-914 and read its pull request #31 (backend: src/auth/webauthn.ts): the API takes either way. How should the sign-in page offer a passkey?",
      options: [
        {
          label: "In the email field's suggestions",
          description: "The browser offers saved passkeys as the person types; the password stays.",
          recommended: true,
        },
        { label: "A Sign in with a passkey button", description: "Above the form, as a choice of its own." },
        { label: "Passkey only, once one is saved", description: "The password field goes for that account." },
      ],
    },
    {
      header: "Browsers",
      question: "Which browsers must it work in for this release?",
      multiSelect: true,
      options: [{ label: "Chrome and Edge", recommended: true }, { label: "Safari", recommended: true }, { label: "Firefox" }],
    },
  ],
};

const PLAN: AskPlan = {
  summary: "Let a person save a passkey in account settings, and offer it in the email field's suggestions on the sign-in page.",
  steps: [
    "Add a Passkeys section to account settings that registers one through the API's WebAuthn routes.",
    "On the sign-in page, ask the browser for a passkey with conditional mediation, so saved ones show as suggestions.",
    "Fall back to the password form when the browser has no passkey support.",
    "Tests for each path, then Codex reviews the change.",
  ],
  doneWhen: "A person who saved a passkey signs in by picking it from the email field, and a browser without passkeys still shows the password form.",
  review: { verdict: "approved", note: "The plan uses the WebAuthn routes the API already has. No backend change is needed." },
};

/** What the session prints, each at its time, in the order it printed them. */
const printedSteps: { at: number; step: Step }[] = [];
/** When the session began: the first time anything asked about it. */
let began: number | null = null;
/** The ask the session waits on, from when its event is printed. */
let waiting: { ask: Ask; at: number } | null = null;
let plans = 0;
let messageSeq = 0;
let stoppedAt: number | null = null;
/** What the person sent, whole, as the bucket keeps it: for Show all. */
const answers = new Map<string, AnswerRecord>();
const messages = new Map<number, SessionMessage>();

const iso = (ms: number) => new Date(ms).toISOString();

/** The `parked` case, by the page's address. */
const parkedCase = () => ["parked", "kept"].includes(new URLSearchParams(window.location.search).get("sample") ?? "");
/** The `kept` case: the question left for later was answered, and that answer's run did not start. */
const keptCase = () => new URLSearchParams(window.location.search).get("sample") === "kept";
/** The `long` case: the question answered with a long specification. */
const longCase = () => new URLSearchParams(window.location.search).get("sample") === "long";
/** Settings, Runs' switches in this page (`auto`, `auto-all`): what Autopilot answers by itself. */
const autoOn = () => sampleRunAuto(new URLSearchParams(window.location.search).get("sample"));

/** The plan when Autopilot approves it by itself: Codex's last look still asked for changes, as most do. */
const PLAN_STILL_CHANGES: AskPlan["review"] = {
  verdict: "changes",
  note: "F3 (medium): the fallback to the password form should also cover a passkey the browser offers but the person cancels. Say how that case is tested.",
};

/** A specification as a person pastes it as an answer: a record's fields, and the rules for each. */
export function longSpecification(): string {
  const fields: [string, string][] = [
    ["id", "A UUID made by the server when the passkey is saved. Never shown in full: the settings page shows its last six characters."],
    ["user_id", "The account it belongs to. A passkey belongs to one account only; deleting the account deletes its passkeys."],
    ["credential_id", "The authenticator's credential id, base64url, as the browser gives it. Unique across all accounts."],
    ["public_key", "The COSE public key, stored as bytes. Checked on every sign-in; never sent back to the browser."],
    ["sign_count", "The authenticator's counter. A sign-in whose counter is not larger than the stored one is refused and logged."],
    ["transports", "What the browser reported (usb, nfc, ble, internal, hybrid). Used to order the suggestions, nothing else."],
    ["name", "What the person calls it, at most 60 characters. Defaults to the device and browser, such as \"Laptop, Chrome\"."],
    ["created_at", "When it was saved, in UTC. Shown as a date on the settings page."],
    ["last_used_at", "When it last signed someone in. Empty until then. Shown as \"Last used 3 days ago\"."],
    ["backed_up", "Whether the authenticator says the credential is synced. Shown as \"Synced\" beside the name."],
  ];
  const parts = [
    "Here is the specification we agreed with the security team. Please follow it as written.",
    "",
    "Part 1: the passkey record",
    "",
    ...fields.map(([name, rule]) => `- ${name}: ${rule}`),
    "",
    "Part 2: sign-in",
    "",
    "1. The email field asks the browser for passkeys with conditional mediation, so saved ones show as suggestions as the person types.",
    "2. Picking one signs the person in without a password. A failure falls back to the password form, with a short line that says the passkey did not work.",
    "3. Five failed passkey sign-ins in ten minutes lock passkey sign-in for that account for fifteen minutes. The password still works.",
    "",
    "Part 3: browsers",
    "",
    "Chrome, Edge and Safari for this release. Firefox only when its conditional mediation is on by default; until then it shows the password form.",
  ];
  const once = parts.join("\n");
  // The notes from each review round, as the person pasted them all.
  const rounds = Array.from({ length: 6 }, (_, i) =>
    [
      "",
      `Review notes, round ${i + 1}`,
      "",
      ...fields.map(([name, rule]) => `- ${name}: checked. ${rule}`),
    ].join("\n"),
  );
  return [once, ...rounds].join("\n");
}

function print(from: number, steps: [seconds: number, Step][]): number {
  let last = from;
  for (const [seconds, step] of steps) {
    last = from + seconds * SECOND;
    printedSteps.push({ at: last, step });
  }
  return last;
}

function askAt(at: number, ask: Ask): void {
  const step: Step =
    ask.kind === "plan"
      ? { phase: 2, kind: "ask", title: "Sent its plan for your OK", ask, doing: "Waiting for your answer" }
      : { phase: 1, kind: "ask", title: "Asked you a question", ask, doing: "Waiting for your answer" };
  printedSteps.push({ at, step });
  // Settings, Runs lets Autopilot answer it: taken a moment later, as the worker reads it at its next look.
  const auto = autoAnswerOf(ask, autoOn());
  if (auto !== null) {
    autoAnswered(ask, auto, at + 3 * SECOND);
    carryOn(auto, at + 3 * SECOND);
    return;
  }
  waiting = { ask, at };
}

/** An answer Autopilot gave by itself, printed as the worker prints one. */
function autoAnswered(ask: Ask, answer: AskAnswer, at: number): void {
  answers.set(ask.askId, { v: 1, askId: ask.askId, answer, by: AUTO_BY, at: iso(at), auto: true });
  printedSteps.push({
    at,
    step: {
      phase: ask.kind === "plan" ? 2 : 1,
      kind: "answer",
      title: ask.kind === "plan" ? "Autopilot approved the plan, once Codex had reviewed it" : "Autopilot took Claude's recommended answers",
      askId: ask.askId,
      by: AUTO_BY,
      auto: true,
      ...(answer.kind === "plan" ? { verdict: "approved" as const } : {}),
      note: answerExcerpt(ask, answer, EVENT_LIMITS.note).note,
      doing: answer.kind === "plan" ? "Claude Code is implementing the plan" : DOING,
    },
  });
}

function begin(): number {
  if (began !== null) return began;
  began = Date.now();
  const end = print(began, [
    [2, { phase: 0, kind: "run", title: "Cloned web", meta: "main at 4d5e6f7", doing: "Preparing the agent's copy" }],
    // The ticket's own pictures and files, fetched before Claude Code starts: one too large to fetch.
    [
      3,
      {
        phase: 0,
        kind: "read",
        title: "Fetched 9 pictures and 1 file from the ticket",
        meta: "4.2 MB",
        note: "sign-in.png; sign-in-passkey.png; sign-in-error.png; sign-in-phone.png; passkey-prompt.png; passkey-saved.png; settings-passkeys.png; settings-remove.png; empty-state.png; copy.pdf",
        doing: "Fetching the ticket's pictures and files",
      },
    ],
    [3, { phase: 0, kind: "read", title: "Could not fetch design.zip from the ticket: larger than 25 MB", bad: true, doing: "Fetching the ticket's pictures and files" }],
    [4, { phase: 0, kind: "run", title: "Started Claude Code", doing: DOING }],
    [5, { phase: 0, kind: "run", title: "Loaded the feature-task skill", skill: "feature-task", doing: DOING }],
    [7, { phase: 0, kind: "read", title: "Read src/screens/sign-in/SignInPage.tsx", meta: "lines 1–88", doing: DOING }],
    [9, { phase: 0, kind: "search", title: 'Searched with rg -n "webauthn"', meta: "5 found", doing: DOING }],
    // Before it asks, the run finds out what lies beyond its repository: the linked ticket, then the code.
    [10, { phase: 0, kind: "read", title: "Looked up ENG-914", note: "Passkey routes in the API", doing: DOING }],
    // The design the ticket names is on the ticket it is a part of: fetched there, and unpacked.
    [10, { phase: 0, kind: "read", title: "Fetched 1 file from ENG-900: design-concept.zip, unpacked, 214 files", meta: "18 MB", doing: DOING }],
    [
      11,
      {
        phase: 0,
        kind: "read",
        title: "Read backend at pull request #31, read-only: to find what the WebAuthn routes take and return",
        meta: "pull/31 at 7c1d2e3",
        doing: DOING,
      },
    ],
    [12, { phase: 0, kind: "read", title: "Read backend, read-only: to find how the API starts a session after a sign-in", meta: "main at 2b4c6d8", doing: DOING }],
    [
      14,
      {
        phase: 1,
        kind: "note",
        title: "Claude",
        note: "ENG-914 adds the API's WebAuthn routes, and its pull request #31 is still open. At #31, backend: src/auth/webauthn.ts registers a passkey and checks one, and starts the session as a password sign-in does. Nothing on the web calls them yet. The ticket does not say how the sign-in page should offer a passkey, or which browsers matter: two questions before I plan.",
        doing: DOING,
      },
    ],
  ]);
  if (longCase()) {
    const answer: AskAnswer = {
      kind: "questions",
      answers: [{ picked: ["In the email field's suggestions"], own: longSpecification() }, { picked: ["Chrome and Edge", "Safari"] }],
    };
    printedSteps.push({ at: end + SECOND, step: { phase: 1, kind: "ask", title: "Asked you a question", ask: QUESTION, doing: "Waiting for your answer" } });
    answered(QUESTION, answer, end + 3 * SECOND);
    askAt(end + 6 * SECOND, planAsk(null));
    return began;
  }
  askAt(end + 2 * SECOND, QUESTION);
  if (parkedCase()) {
    print(end + 4 * SECOND, [
      [
        0,
        {
          phase: 1,
          kind: "run",
          title: "Paused until you answer",
          meta: "2 h of waiting",
          note: "Nobody answered yet, so Autopilot saves Claude's work to the branch and frees the worker. The question stays open: answer it any time, and the session picks up where it stopped.",
          doing: "Saving Claude's work",
        },
      ],
      [1, { phase: 1, kind: "run", title: `Saved Claude's work to ${BRANCH}`, meta: "9a8b7c6", note: "The ticket's next run goes on from here.", doing: "Saving Claude's work" }],
      [2, { phase: 1, kind: "end", title: "Paused for your answers", status: "needs_input", doing: "" }],
    ]);
  }
  return began;
}

/** The plan Claude sends, the first time or again with the person's change in it. */
function planAsk(change: string | null): Ask {
  plans += 1;
  const askId = `a7c1d9e4b${plans.toString(16).padStart(4, "0")}`;
  if (change === null) return { askId, kind: "plan", plan: autoOn().approvePlans ? { ...PLAN, review: PLAN_STILL_CHANGES } : PLAN };
  const { review: _codex, ...own } = PLAN;
  return {
    askId,
    kind: "plan",
    plan: {
      ...own,
      steps: [...PLAN.steps.slice(0, 3), `Do as asked: ${change}`.slice(0, 300), ...PLAN.steps.slice(3)],
      review: { verdict: "approved", note: "The change fits the plan." },
    },
  };
}

/** What comes after an answer: the plan, the plan again, or the work. */
function carryOn(answer: AskAnswer, at: number): void {
  if (answer.kind === "questions") {
    const end = print(at, [
      [
        2,
        {
          phase: 2,
          kind: "note",
          title: "Claude",
          note: autoOn().approvePlans ? "Thanks. Here is the plan, for Codex to review." : "Thanks. Here is the plan. Nothing is written until you approve it.",
          doing: DOING,
        },
      ],
    ]);
    askAt(end + 2 * SECOND, planAsk(null));
    return;
  }
  if (!answer.approved) {
    const end = print(at, [
      [2, { phase: 2, kind: "note", title: "Claude", note: "Changing the plan as you asked.", doing: DOING }],
    ]);
    askAt(end + 2 * SECOND, planAsk(answer.feedback));
    return;
  }
  print(at, [
    [2, { phase: 3, kind: "edit", title: "Edited src/auth/passkey.ts", meta: "+14 −2", file: "src/auth/passkey.ts", add: 14, del: 2, doing: "Asking the browser for a passkey" }],
    [5, { phase: 3, kind: "edit", title: "Edited src/screens/account/PasskeysSection.tsx", meta: "+31 −0", file: "src/screens/account/PasskeysSection.tsx", add: 31, del: 0, doing: "Adding the Passkeys section" }],
    [8, { phase: 3, kind: "edit", title: "Edited src/screens/sign-in/SignInPage.tsx", meta: "+9 −1", file: "src/screens/sign-in/SignInPage.tsx", add: 9, del: 1, doing: "Offering saved passkeys on sign-in" }],
    [12, { phase: 4, kind: "run", title: "Ran pnpm test", meta: "finished in 7.2 s", code: "$ pnpm test", doing: "Running the tests" }],
    [16, { phase: 5, kind: "review", title: "Codex approved the change", verdict: "approved", round: 1, doing: "Pushing the branch" }],
    [19, { phase: 5, kind: "run", title: "Opened pull request #16", doing: "" }],
    [
      21,
      {
        phase: 5,
        kind: "end",
        title: "Opened a pull request",
        note: "A person can save a passkey in account settings and sign in by picking it from the email field. The password form stays for browsers without passkeys.",
        status: "done",
        doing: "",
      },
    ],
  ]);
}

/** The steps printed so far, numbered. */
function printed(): RunEvent[] {
  begin();
  const now = Date.now();
  const shown = printedSteps.filter(({ at }) => at <= now && (stoppedAt === null || at <= stoppedAt));
  const steps = [...shown].sort((a, b) => a.at - b.at);
  if (stoppedAt !== null && stoppedAt <= now && !steps.some(({ step }) => step.kind === "end")) {
    steps.push({
      at: stoppedAt,
      step: { phase: steps.at(-1)?.step.phase ?? 0, kind: "end", title: "The run was stopped", note: "Stopped from the web app.", status: "cancelled", doing: "" },
    });
  }
  return steps.map(({ at, step }, index) => ({ v: 1, seq: index + 1, ts: iso(at), runId: SESSION_RUN, ...step }));
}

/** The ask the session waits on now, as the events page carries it. */
function pendingNow(events: readonly RunEvent[]): PendingAsk | null {
  if (waiting === null || waiting.at > Date.now()) return null;
  // A run that is over waits on nothing, unless it left its question for later.
  const end = events.find((event) => event.kind === "end");
  if (end !== undefined && !(parkedCase() && end.status === "needs_input")) return null;
  return {
    ...waiting.ask,
    v: 1,
    runId: SESSION_RUN,
    askedAt: iso(waiting.at),
    waitUntil: iso(waiting.at + WAIT_MS),
    ticket: SESSION_TICKET,
    ...(end !== undefined ? { parkedAt: end.ts } : {}),
    ...(end !== undefined && keptCase() && waiting.ask.askId === QUESTION.askId
      ? {
          kept: {
            v: 1 as const,
            askId: QUESTION.askId,
            answer: { kind: "questions" as const, answers: [{ picked: ["A Sign in with a passkey button"] }, { picked: ["Chrome and Edge", "Safari"], own: "Firefox can follow in the next release." }] },
            by: PERSON,
            at: iso(Date.parse(end.ts) + 20 * SECOND),
          },
        }
      : {}),
  };
}

export function sessionRun(): RunSummary {
  const events = printed();
  const last = events.at(-1);
  const end = events.find((event) => event.kind === "end");
  const files = new Set(events.flatMap((event) => (event.kind === "edit" && event.file ? [event.file] : [])));
  return {
    runId: SESSION_RUN,
    kind: "run",
    ticketKey: SESSION_TICKET,
    ticketTitle: SESSION_TITLE,
    ticketUrl: SESSION_URL,
    repo: "web",
    state: end?.status ?? (events.length === 0 ? "starting" : "running"),
    phase: last?.phase ?? 0,
    doing: last?.doing ?? "",
    command: null,
    filesChanged: files.size,
    startedAt: iso(began ?? Date.now()),
    endedAt: end?.ts ?? null,
    pullUrl: end?.status === "done" ? PULL : null,
    branch: BRANCH,
    planning: false,
    stoppedBy: stoppedAt === null ? null : PERSON,
    claude: { model: "claude-opus-5-6", effort: "max" },
  };
}

export function sessionEvents(after: string | null): SampleAnswer {
  const events = printed();
  const from = after === null ? 0 : Math.max(0, Number.parseInt(after, 10) || 0);
  const fresh = events.slice(from);
  const pending = pendingNow(events);
  if (events.length === 0) {
    const body: RunEventsPage = { runId: SESSION_RUN, events: [], next: "0", done: false, missing: "starting", pending };
    return { status: 200, body };
  }
  const ended = events.some((event) => event.kind === "end");
  const body: RunEventsPage = { runId: SESSION_RUN, events: fresh, next: ended ? null : String(events.length), done: ended, pending };
  return { status: 200, body };
}

/** The question or plan the session waits on, for Home's Needs you. Null when it waits on nothing. */
export function sessionWaiting(): PendingAsk | null {
  return pendingNow(printed());
}

/** The person's answer, printed as the worker prints it, and kept whole for Show all. */
function answered(ask: Ask, answer: AskAnswer, at: number): void {
  answers.set(ask.askId, { v: 1, askId: ask.askId, answer, by: PERSON, at: iso(at) });
  const said = answerExcerpt(ask, answer, EVENT_LIMITS.note);
  printedSteps.push({
    at,
    step: {
      phase: ask.kind === "plan" ? 2 : 1,
      kind: "answer",
      title: "Answered",
      askId: ask.askId,
      by: PERSON,
      note: said.note,
      ...(said.whole === undefined ? {} : { whole: said.whole }),
      doing: DOING,
    },
  });
}

/** GET /api/runs/:id/said: the whole of an answer or a message. */
export function saidInSession(query: URLSearchParams): SampleAnswer {
  begin();
  const ask = query.get("ask");
  const seq = Number(query.get("message"));
  const record = ask === null ? undefined : answers.get(ask);
  const message = Number.isInteger(seq) ? messages.get(seq) : undefined;
  if (record) {
    const body: SessionSaid = { kind: "answer", record };
    return { status: 200, body };
  }
  if (message) {
    const body: SessionSaid = { kind: "message", message };
    return { status: 200, body };
  }
  return { status: 404, body: { error: ask === null ? "no such message" : "no such answer" } };
}

export function answerSession(body: unknown): SampleAnswer {
  const events = printed();
  const pending = pendingNow(events);
  const request = typeof body === "object" && body !== null ? (body as { askId?: unknown; answer?: unknown }) : {};
  if (pending === null || request.askId !== pending.askId) {
    return { status: 409, body: { error: "This was answered already, or the session has ended." } };
  }
  const checked = checkAnswer(request.answer, pending);
  if (!checked.ok) return { status: 400, body: { error: checked.why } };
  if (pending.parkedAt !== undefined) {
    // The run is over: the answer starts the ticket's next run, which this sample leaves out.
    waiting = null;
    const resumed: AnswerAskResult = { ok: true, resumes: true };
    return { status: 200, body: resumed };
  }
  const at = Date.now();
  const ask = waiting?.ask ?? pending;
  waiting = null;
  answered(ask, checked.value, at);
  carryOn(checked.value, at);
  const result: AnswerAskResult = { ok: true };
  return { status: 200, body: result };
}

export function messageSession(body: unknown): SampleAnswer {
  const events = printed();
  if (events.some((event) => event.kind === "end")) return { status: 409, body: { error: "The run is over." } };
  const text = checkMessage(typeof body === "object" && body !== null ? (body as { text?: unknown }).text : null);
  if (!text.ok) return { status: 400, body: { error: text.why } };
  messageSeq += 1;
  messages.set(messageSeq, { seq: messageSeq, text: text.value, by: PERSON, at: iso(Date.now()) });
  const long = text.value.length > EVENT_LIMITS.note;
  // Claude reads it after its current step: the worker prints it then.
  printedSteps.push({
    at: Date.now() + 2 * SECOND,
    step: {
      phase: events.at(-1)?.phase ?? 0,
      kind: "message",
      title: "Message",
      by: PERSON,
      msg: messageSeq,
      note: long ? excerpt(text.value, EVENT_LIMITS.note) : text.value,
      ...(long ? { whole: text.value.length } : {}),
      doing: DOING,
    },
  });
  const result: SessionMessageResult = { ok: true, seq: messageSeq };
  return { status: 200, body: result };
}

export function stopSession(): SampleAnswer {
  const run = sessionRun();
  if (run.state !== "starting" && run.state !== "running") {
    const body: StopRunResult = { ok: false, alreadyOver: true };
    return { status: 200, body };
  }
  stoppedAt ??= Date.now();
  waiting = null;
  const body: StopRunResult = { ok: true, ticketTold: true };
  return { status: 200, body };
}
