/**
 * Made-up answers for Home and for Send.
 * Every ticket, person and address here is invented.
 *
 * `?sample=` in the address picks a case: `empty`, `error`, `slow` or `paused`. `empty` is
 * day 0: connected, with no run yet.
 */
import type { SampleRoute } from "./registry";
import { needsYouCount } from "@autopilot/core/web";
import { sampleHomeSecurity } from "./security";
import { SESSION_RUN, SESSION_TICKET, SESSION_TITLE, SESSION_URL, sessionWaiting } from "./session";
import type {
  ActivityEvent,
  BacklogRow,
  CardFacts,
  Gate,
  HeldBlocker,
  HeldWord,
  HomeScreen,
  InFlightRun,
  ProductionSummary,
  PullRef,
  RepoKey,
  RepoReadiness,
  SearchHit,
  SetupItem,
  Status,
  TicketPart,
  TicketRow,
} from "../api/types";
import { sampleOwnerName } from "./mine";
import { REPO_CHECK_ASKS, REPO_CHECKING, sampleRepoAsk } from "./repo-check";
import { sampleWaitsForToken } from "./team";
import { waitsForTickets } from "../screens/queue/layout";
import { STACK, sampleAsidesOf, sampleWaitsOf, setAsideOf, withKeptWaits } from "./waits";
import { sampleAutoRows } from "./queue-auto";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SLOW_MS = 3000;

const STATUSES: Status[] = [
  "queued",
  "agent_working",
  "needs_you",
  "failed",
  "blocked",
  "merged",
  "done",
  "cancelled",
];

/**
 * The moment the sample answers at: set once per answer (server.ts), so the rows of one list made
 * the same time ago are the same moment, and the list's order does not hang on the clock's ticks.
 */
let answeringAt: number | null = null;
export function holdSampleNow(at: number): void {
  answeringAt = at;
}

export function ago(ms: number): string {
  return new Date((answeringAt ?? Date.now()) - ms).toISOString();
}

export function ticketUrl(key: string): string {
  return `https://example.com/linear/${key}`;
}

export function pullUrl(repo: string, number: number): string {
  return `https://example.com/github/${repo}/pull/${number}`;
}

function pull(repo: RepoKey, number: number, state: PullRef["state"]): PullRef {
  return { repo, number, url: pullUrl(repo, number), state };
}

/** A ticket's parts as the server sends them: one for a row with a repository, none without. */
function partsOf(row: TicketRow): TicketPart[] {
  return row.repo === null ? [] : [{ repo: row.repo, pull: row.pull }];
}

/** Tickets started anyway from their page in this sample: they are held no more. */
export const sampleStartedAnyway = new Set<string>();

/**
 * Tickets started over from their page in this sample, and when: each shows as a newly sent
 * ticket does, its run still to start, as the server has it once its note is written.
 */
export const sampleStartedOver = new Map<string, number>();

/** The tickets that block each held sample ticket, as the server words them. */
const blocker = (key: string, title: string, waits: HeldBlocker["waits"]): HeldBlocker => ({ key, title, url: ticketUrl(key), waits });

/**
 * A ticket Linear has as blocked by ENG-902, not yet sent: once sent (its run page's Send sheet),
 * the start job holds it a few seconds later, as the server does. Its run page then says it is
 * held, in place of a run starting.
 */
export const SAMPLE_BLOCKED = { key: "ENG-934", title: "Filter the audit log by person and date", repo: "backend" as RepoKey };
/** How long after a send the sample's start job holds the blocked ticket. */
const HOLD_AFTER_MS = 3_000;
/** When the blocked ticket was sent, in ms; null before. */
let blockedSentAt: number | null = null;

/** Where the sample's blocked ticket stands: not sent, sent and on its way to the hold, or held. */
export function sampleBlockedStands(): "unsent" | "sent" | "held" {
  if (blockedSentAt === null) return "unsent";
  return Date.now() - blockedSentAt < HOLD_AFTER_MS ? "sent" : "held";
}

/**
 * Tickets Autopilot holds because Linear has them as blocked (held.ts on the server): ENG-930
 * waits for ENG-902 to merge; ENG-931 and ENG-932 wait for each other; nothing blocks ENG-933 any
 * more, and it waits for a free agent slot; ENG-934 waits for ENG-902 too, once it was sent; ENG-936
 * waits for mobile-dev's own Claude token (Team, step 3).
 */
function heldTickets(): TicketRow[] {
  const row = (key: string, title: string, repo: RepoKey | null, since: number, held: Omit<HeldWord, "since">): TicketRow => ({
    key,
    title,
    url: ticketUrl(key),
    repo,
    status: "queued",
    updatedAt: ago(since),
    actor: "agent",
    pull: null,
    held: { ...held, since: ago(since) },
  });
  return [
    row("ENG-930", "Export the audit log as CSV", "backend", 40 * MINUTE, {
      blockers: [blocker("ENG-902", "Paginate the audit log", "merge")],
      circle: null,
      turn: null,
    }),
    // Two tickets that wait for each other: `?sample=each-other` (the Queue draws them with no line).
    ...(sampleEachOther()
      ? [
          row("ENG-931", "Show pending invites on the members page", "web", 2 * HOUR, {
            blockers: [blocker("ENG-932", "Let an admin resend or revoke an invite", "done")],
            circle: ["ENG-931", "ENG-932"],
            turn: null,
          }),
          row("ENG-932", "Let an admin resend or revoke an invite", "web", 2 * HOUR, {
            blockers: [blocker("ENG-931", "Show pending invites on the members page", "done")],
            circle: ["ENG-932", "ENG-931"],
            turn: null,
          }),
        ]
      : []),
    // The Queue's stack (waits.ts): each starts after tickets set in Autopilot, in Linear, or both.
    ...[STACK.web, STACK.mobile, STACK.last].map(({ key, title }) =>
      row(key, title, key === STACK.mobile.key ? "mobile" : key === STACK.web.key ? "web" : "backend", key === STACK.last.key ? 40 * MINUTE : 3 * HOUR, {
        blockers: [],
        circle: null,
        turn: null,
      }),
    ),
    row("ENG-933", "Retry invoices that failed to charge, and tell the account's owner", "backend", 3 * HOUR, {
      blockers: [],
      circle: null,
      turn: "busy",
    }),
    // Runs on mobile-dev's tickets use their own Claude plan, and they have not added their token
    // (team.ts, `?sample=no-token`): it waits, and starts once they add it.
    ...(sampleWaitsForToken()
      ? [
          row("ENG-936", "Show each signed-in device in the app's settings", "mobile", 25 * MINUTE, {
            blockers: [],
            circle: null,
            turn: "token",
            token: { login: "mobile-dev" },
          }),
        ]
      : []),
    ...(sampleBlockedStands() === "held"
      ? [
          row(SAMPLE_BLOCKED.key, SAMPLE_BLOCKED.title, SAMPLE_BLOCKED.repo, Date.now() - blockedSentAt! - HOLD_AFTER_MS, {
            blockers: [blocker("ENG-902", "Paginate the audit log", "merge")],
            circle: null,
            turn: null,
          }),
        ]
      : []),
  ]
    .map((ticket) => (sampleStartedAnyway.has(ticket.key) ? { ...ticket, held: undefined } : ticket))
    .map((ticket) => {
      // Autopilot's own waits join Linear's blocks in one list (waits.ts); its turn is said apart.
      if (ticket.held === undefined || !waitsForTickets(ticket.held)) return ticket;
      const setAside = setAsideOf(ticket.key, ticketUrl);
      return { ...ticket, held: { ...ticket.held, blockers: withKeptWaits(ticket.key, ticket.held.blockers, ticketUrl), ...(setAside.length > 0 ? { setAside } : {}) } };
    })
    // A ticket whose last wait was taken off starts by itself, as one whose block went in Linear.
    .map((ticket) =>
      ticket.held !== undefined &&
      waitsForTickets(ticket.held) &&
      ticket.held.blockers.length === 0 &&
      (sampleWaitsOf(ticket.key).length > 0 || sampleAsidesOf(ticket.key).length > 0)
        ? { ...ticket, held: undefined }
        : ticket,
    );
}

/** `?sample=each-other`: two held tickets wait for each other. */
function sampleEachOther(): boolean {
  return typeof window !== "undefined" && new URLSearchParams(window.location.search).get("sample") === "each-other";
}

/** A held sample ticket's row, as Home, the ticket's page and its run page read it: one record. */
export function sampleHeldRow(key: string): (TicketRow & { held: HeldWord }) | undefined {
  const row = heldTickets().find((ticket) => ticket.key === key);
  return row?.held === undefined ? undefined : (row as TicketRow & { held: HeldWord });
}

/** Two tickets that were planned: each is done in more than one repository. */
function plannedTickets(): TicketRow[] {
  return [
    {
      key: "ENG-911",
      title: "Limit sign-in attempts per account and per address",
      url: ticketUrl("ENG-911"),
      repo: "web",
      status: "needs_you",
      updatedAt: ago(40 * MINUTE),
      actor: "agent",
      pull: pull("web", 14, "open"),
      parts: [
        { repo: "backend", pull: pull("backend", 35, "merged") },
        { repo: "web", pull: pull("web", 14, "open") },
      ],
    },
    {
      key: "ENG-912",
      title: "Keep edits made offline and send them once back online",
      url: ticketUrl("ENG-912"),
      repo: "mobile",
      status: "agent_working",
      updatedAt: ago(8 * MINUTE),
      actor: "agent",
      pull: null,
      parts: [
        { repo: "backend", pull: pull("backend", 36, "open") },
        { repo: "mobile", pull: null },
        { repo: "web", pull: null },
      ],
    },
  ];
}

export function tickets(): TicketRow[] {
  const single: TicketRow[] = [
    // Two tickets with no prefix: the quick repository check asks which repository one needs, and
    // is looking over the repositories for the other.
    {
      key: REPO_CHECK_ASKS.key,
      title: REPO_CHECK_ASKS.title,
      url: ticketUrl(REPO_CHECK_ASKS.key),
      repo: null,
      status: "needs_you",
      updatedAt: ago(8 * MINUTE),
      actor: "agent",
      pull: null,
    },
    {
      key: REPO_CHECKING.key,
      title: REPO_CHECKING.title,
      url: ticketUrl(REPO_CHECKING.key),
      repo: null,
      status: "agent_working",
      updatedAt: ago(1 * MINUTE),
      actor: "agent",
      pull: null,
    },
    {
      // Merge was pressed on its pull request, which conflicted: Claude fixes the conflicts, then it is merged.
      key: "ENG-913",
      title: "Stop the orders list making one query per row",
      url: ticketUrl("ENG-913"),
      repo: "backend",
      status: "agent_working",
      updatedAt: ago(5 * MINUTE),
      actor: "agent",
      pull: { repo: "backend", number: 37, url: pullUrl("backend", 37), state: "open" },
      conflicts: { state: "fixing", repo: "example-org/backend", number: 37, line: "Fixing merge conflicts in #37", at: ago(3 * MINUTE) },
    },
    {
      key: "ENG-907",
      title: "Add rate limits to the search endpoint",
      url: ticketUrl("ENG-907"),
      repo: "backend",
      status: "agent_working",
      updatedAt: ago(4 * MINUTE),
      actor: "agent",
      pull: { repo: "backend", number: 33, url: pullUrl("backend", 33), state: "open" },
    },
    {
      key: "ENG-906",
      title: "Keep a table's filters in the address so a view can be shared",
      url: ticketUrl("ENG-906"),
      repo: "web",
      status: "agent_working",
      updatedAt: ago(12 * MINUTE),
      actor: "agent",
      pull: null,
    },
    // The Queue's stack (waits.ts): ENG-941 started after ENG-940 merged.
    {
      key: STACK.working.key,
      title: STACK.working.title,
      url: ticketUrl(STACK.working.key),
      repo: "backend",
      status: "agent_working",
      updatedAt: ago(6 * MINUTE),
      actor: "agent",
      pull: null,
    },
    {
      key: STACK.merged.key,
      title: STACK.merged.title,
      url: ticketUrl(STACK.merged.key),
      repo: "backend",
      status: "merged",
      updatedAt: ago(5 * HOUR),
      actor: "person",
      pull: { repo: "backend", number: 38, url: pullUrl("backend", 38), state: "merged" },
    },
    {
      key: "ENG-896",
      title: "Validate phone numbers on sign-up",
      url: ticketUrl("ENG-896"),
      repo: "backend",
      status: "merged",
      updatedAt: ago(25 * MINUTE),
      actor: "person",
      pull: { repo: "backend", number: 29, url: pullUrl("backend", 29), state: "merged" },
    },
    {
      key: "ENG-904",
      title: "Move CSV exports to a queue",
      url: ticketUrl("ENG-904"),
      repo: "backend",
      status: "needs_you",
      updatedAt: ago(50 * MINUTE),
      actor: "person",
      pull: null,
    },
    {
      key: "ENG-908",
      title: "Empty state for the notifications tab",
      url: ticketUrl("ENG-908"),
      repo: "mobile",
      status: "queued",
      updatedAt: ago(1 * HOUR),
      actor: "agent",
      pull: null,
    },
    {
      key: "ENG-909",
      title: "Cancel a search that a newer one has replaced",
      url: ticketUrl("ENG-909"),
      repo: "web",
      status: "queued",
      updatedAt: ago(2 * HOUR),
      actor: "agent",
      pull: null,
    },
    {
      key: "ENG-901",
      title: "Show the plan name on the billing page",
      url: ticketUrl("ENG-901"),
      repo: "web",
      status: "needs_you",
      updatedAt: ago(3 * HOUR),
      actor: "person",
      pull: { repo: "web", number: 12, url: pullUrl("web", 12), state: "open" },
    },
    {
      key: "ENG-905",
      title: "Stop the keyboard covering the message box on small Android phones",
      url: ticketUrl("ENG-905"),
      repo: "mobile",
      status: "failed",
      updatedAt: ago(3 * HOUR),
      actor: "agent",
      pull: null,
    },
    {
      key: "ENG-902",
      title: "Paginate the audit log",
      url: ticketUrl("ENG-902"),
      repo: "backend",
      status: "needs_you",
      updatedAt: ago(5 * HOUR),
      actor: "person",
      pull: { repo: "backend", number: 31, url: pullUrl("backend", 31), state: "open" },
    },
    {
      key: "ENG-910",
      title: "Rename the Spaces tab to Projects",
      url: ticketUrl("ENG-910"),
      repo: null,
      status: "failed",
      updatedAt: ago(7 * HOUR),
      actor: "agent",
      pull: null,
    },
    {
      key: "ENG-893",
      title: "Cache the project list response",
      url: ticketUrl("ENG-893"),
      repo: "backend",
      status: "merged",
      updatedAt: ago(1 * DAY),
      actor: "person",
      pull: { repo: "backend", number: 27, url: pullUrl("backend", 27), state: "merged" },
    },
    {
      key: "ENG-899",
      title: "Dark mode for the settings screen",
      url: ticketUrl("ENG-899"),
      repo: "mobile",
      status: "blocked",
      updatedAt: ago(2 * DAY),
      actor: "person",
      pull: null,
    },
    {
      key: "ENG-890",
      title: "Upgrade the image upload library",
      url: ticketUrl("ENG-890"),
      repo: "web",
      status: "cancelled",
      updatedAt: ago(4 * DAY),
      actor: "person",
      pull: null,
    },
  ];
  // Newest first, and by key at the same moment, as the server orders them (apps/api/src/home.ts).
  const sent = (row: TicketRow): TicketRow => {
    const at = sampleStartedOver.get(row.key);
    return at === undefined ? row : { ...row, status: "queued", actor: "agent", updatedAt: new Date(at).toISOString() };
  };
  return [...plannedTickets(), ...[...single, ...heldTickets(), ...sampleAutoRows()].map((row) => sent({ ...row, parts: partsOf(row) }))].sort(
    (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.key.localeCompare(b.key, "en", { numeric: true }),
  );
}

export function gates(): Gate[] {
  // A ticket started over waits on nobody: its run is starting.
  return allGates().filter((gate) => !sampleStartedOver.has(gate.ticketKey));
}

function allGates(): Gate[] {
  return [
    {
      id: "gate-899",
      kind: "blocked",
      ticketKey: "ENG-899",
      ticketTitle: "Dark mode for the settings screen",
      ticketUrl: ticketUrl("ENG-899"),
      repo: "mobile",
      detail: "The agent ran out of retries",
      action: { label: "Open ticket", href: ticketUrl("ENG-899") },
      waitingSince: ago(2 * DAY),
    },
    {
      id: "gate-902",
      kind: "ready_to_merge",
      ticketKey: "ENG-902",
      ticketTitle: "Paginate the audit log",
      ticketUrl: ticketUrl("ENG-902"),
      repo: "backend",
      detail: "1 pull request",
      action: { label: "Review and merge", href: pullUrl("backend", 31) },
      waitingSince: ago(5 * HOUR),
    },
    {
      id: "gate-901",
      kind: "ready_to_merge",
      ticketKey: "ENG-901",
      ticketTitle: "Show the plan name on the billing page",
      ticketUrl: ticketUrl("ENG-901"),
      repo: "web",
      detail: "1 pull request",
      action: { label: "Review and merge", href: pullUrl("web", 12) },
      waitingSince: ago(3 * HOUR),
    },
    {
      id: "gate-911",
      kind: "ready_to_merge",
      ticketKey: "ENG-911",
      ticketTitle: "Limit sign-in attempts per account and per address",
      ticketUrl: ticketUrl("ENG-911"),
      repo: "web",
      parts: plannedTickets()[0]?.parts,
      detail: "web part still to merge",
      action: { label: "Review pull request", href: pullUrl("web", 14) },
      waitingSince: ago(40 * MINUTE),
    },
    {
      id: "gate-904",
      kind: "questions",
      ticketKey: "ENG-904",
      ticketTitle: "Move CSV exports to a queue",
      ticketUrl: ticketUrl("ENG-904"),
      repo: "backend",
      detail: "3 questions",
      action: { label: "Answer", href: ticketUrl("ENG-904") },
      waitingSince: ago(50 * MINUTE),
    },
  ];
}

/** The sample session's question or plan, while it waits on one: Home's Needs you shows it. */
function sessionGates(): Gate[] {
  const pending = sessionWaiting();
  // The repository check's question, as the server gives it: Claude asks, with the repositories as choices.
  const repoAsk = sampleRepoAsk();
  const repoGate: Gate = {
    id: `session:${repoAsk.runId}:${repoAsk.askId}`,
    kind: "session",
    ticketKey: REPO_CHECK_ASKS.key,
    ticketTitle: REPO_CHECK_ASKS.title,
    ticketUrl: ticketUrl(REPO_CHECK_ASKS.key),
    repo: null,
    detail: `Claude asks: ${repoAsk.kind === "questions" ? repoAsk.questions[0]!.question : ""}`,
    action: { label: "Answer", href: ticketUrl(REPO_CHECK_ASKS.key) },
    waitingSince: repoAsk.askedAt,
    runId: repoAsk.runId,
    ask: { askId: repoAsk.askId, kind: "questions", questions: repoAsk.kind === "questions" ? repoAsk.questions : [] },
  };
  if (pending === null) return [repoGate];
  const ask = pending.kind === "plan"
    ? { askId: pending.askId, kind: pending.kind, plan: pending.plan }
    : { askId: pending.askId, kind: pending.kind, questions: pending.questions };
  return [
    {
      id: `gate-session-${pending.askId}`,
      kind: "session",
      ticketKey: SESSION_TICKET,
      ticketTitle: SESSION_TITLE,
      ticketUrl: SESSION_URL,
      repo: "web",
      detail: pending.kind === "plan" ? "Plan ready for your OK" : "Claude asks",
      action: { label: pending.kind === "plan" ? "Review the plan" : "Answer", href: SESSION_URL },
      waitingSince: pending.askedAt,
      runId: SESSION_RUN,
      ask,
    },
    repoGate,
  ];
}

function event(
  id: string,
  at: string,
  who: string | null,
  text: string,
  url: string | null,
): ActivityEvent {
  return { id, at, actor: who === null ? "agent" : "person", who, text, url };
}

function activity(): ActivityEvent[] {
  const approver = "sample-approver";
  const admin = "sample-admin";
  const pull902 = pullUrl("backend", 31);
  return [
    event("event-12", ago(1 * MINUTE), null, `Finding which repository ${REPO_CHECKING.key} needs`, ticketUrl(REPO_CHECKING.key)),
    event("event-10", ago(4 * MINUTE), null, "Pushed a fix for ENG-907", pullUrl("backend", 33)),
    event("event-11", ago(8 * MINUTE), null, `Asked which repository ${REPO_CHECK_ASKS.key} needs`, ticketUrl(REPO_CHECK_ASKS.key)),
    event("event-9", ago(12 * MINUTE), null, "Started work on ENG-906", ticketUrl("ENG-906")),
    event("event-8", ago(25 * MINUTE), approver, "Merged ENG-896", pullUrl("backend", 29)),
    event("event-7", ago(50 * MINUTE), null, "Asked 3 questions on ENG-904", ticketUrl("ENG-904")),
    event("event-6", ago(1 * HOUR), admin, "Labelled ENG-908 for Autopilot", ticketUrl("ENG-908")),
    event("event-5", ago(2 * HOUR), admin, "Labelled ENG-909 for Autopilot", ticketUrl("ENG-909")),
    event("event-4", ago(3 * HOUR), null, "Opened a pull request for ENG-901", pullUrl("web", 12)),
    event("event-3", ago(3 * HOUR), null, "The run for ENG-905 failed", null),
    event("event-2", ago(5 * HOUR), null, "Opened a pull request for ENG-902", pull902),
    event("event-1", ago(1 * DAY), approver, "Merged ENG-893", pullUrl("backend", 27)),
  ];
}

/** The team's open tickets that do not carry the label, as the rules judge them. */
export function backlog(): BacklogRow[] {
  const ready = "Has acceptance criteria";
  const row = (
    key: string,
    title: string,
    repo: RepoKey | null,
    priority: number,
    age: number,
    readiness: BacklogRow["readiness"],
    reason: string,
  ): BacklogRow => ({
    key,
    title,
    url: ticketUrl(key),
    repo,
    priority,
    // Whose it is in Linear, as the sample's team has it (mine.ts).
    assignee: sampleOwnerName(key),
    updatedAt: ago(age),
    readiness,
    reason,
  });
  return [
    row("ENG-931", "Show unread mentions on the home screen", "mobile", 2, 30 * MINUTE, "ready", ready),
    row("ENG-932", "Load the dashboard's sections from the API", null, 3, 90 * MINUTE, "ready", ready),
    row("ENG-933", "Add a refund page", "web", 2, 3 * HOUR, "needs_input", "No acceptance criteria"),
    row("ENG-935", "Return 404 for a project that was deleted", "backend", 3, 4 * HOUR, "ready", ready),
    // To send after the Queue's stack (Start after), and three to send in order.
    row("ENG-970", "Let an admin pin a shared view for the whole team", "web", 2, 4 * HOUR + 10 * MINUTE, "ready", ready),
    row("ENG-971", "Add a billing address to the account API", "backend", 2, 4 * HOUR + 20 * MINUTE, "ready", ready),
    row("ENG-972", "Edit the billing address on the web", "web", 2, 4 * HOUR + 25 * MINUTE, "ready", ready),
    row("ENG-973", "Edit the billing address in the mobile app", "mobile", 2, 4 * HOUR + 30 * MINUTE, "ready", ready),
    // With ENG-971 to ENG-973, five to send with Let Autopilot decide (queue-auto.ts).
    row("ENG-974", "Show the plan's price on the billing page", "web", 3, 4 * HOUR + 35 * MINUTE, "ready", ready),
    row("ENG-975", "Fix the crash when a photo upload is cancelled", "mobile", 2, 4 * HOUR + 40 * MINUTE, "ready", ready),
    row("ENG-924", "Right-to-left layouts for 23 screens", "mobile", 3, 5 * HOUR, "needs_input", "Many tasks: split it"),
    row("ENG-925", "Investigate slow sign-in", "backend", 2, 8 * HOUR, "needs_input", "Asks a question"),
    row("ENG-926", "Live comments on tasks", null, 2, 26 * HOUR, "not_suitable", "Split into 3 tickets"),
    row("ENG-927", "Add WAF to the load balancer", null, 1, 2 * DAY, "not_suitable", "Infrastructure work"),
    row("ENG-928", "Apply the new legal words", "web", 4, 3 * DAY, "not_suitable", "In progress in Linear"),
  ];
}

function repos(): RepoReadiness[] {
  const checkedAt = ago(3 * MINUTE);
  return [
    {
      repo: "backend",
      name: "example-org/backend",
      checkedAt,
      checks: [
        { key: "pr_checks", ok: false, detail: "No workflow runs on pull requests" },
        { key: "tests", ok: true, detail: "214 test files" },
        { key: "deploy", ok: true, detail: "ecs-deployment.yaml" },
        { key: "agent_notes", ok: true, detail: "CLAUDE.md" },
      ],
    },
    {
      repo: "mobile",
      name: "example-org/mobile",
      checkedAt,
      checks: [
        { key: "pr_checks", ok: true, detail: "test.yml runs on pull requests" },
        { key: "tests", ok: true, detail: "445 test files" },
        { key: "deploy", ok: true, detail: "android-release.yml" },
        { key: "agent_notes", ok: true, detail: "CLAUDE.md" },
      ],
    },
    {
      repo: "web",
      name: "example-org/web",
      checkedAt,
      checks: [
        { key: "pr_checks", ok: false, detail: "No workflows" },
        { key: "tests", ok: true, detail: "84 test files" },
        { key: "deploy", ok: true, detail: "Amplify builds it" },
        { key: "agent_notes", ok: true, detail: "CLAUDE.md" },
      ],
    },
  ];
}

/** `?sample=empty` is day zero; `?sample=docker` an install without AWS, its workers on this machine's Docker. */
function setup(dayZero: boolean, docker = false): SetupItem[] {
  return [
    { key: "linear", state: "connected", detail: "Team ENG" },
    { key: "github", state: "connected", detail: "3 repositories" },
    dayZero
      ? { key: "claude", state: "unchecked", detail: "Checked at the first run" }
      : { key: "claude", state: "connected", detail: "Last worked on ENG-907", at: ago(4 * MINUTE) },
    dayZero
      ? { key: "codex", state: "unchecked", detail: "Checked at the first pull request" }
      : { key: "codex", state: "connected", detail: "Reviewed ENG-901's PR", at: ago(3 * HOUR) },
    { key: "figma", state: "missing", detail: "Not connected to Autopilot" },
    docker
      ? { key: "aws", name: "Docker", state: "connected", detail: "Workers run in containers on this machine" }
      : { key: "aws", state: "connected", detail: "Workers run on ECS" },
  ];
}

/** Pull requests people merged in the repositories, as Home lists them. */
function merges(): ActivityEvent[] {
  const merged = (id: string, age: number, who: string, text: string, repo: RepoKey, n: number) =>
    event(id, ago(age), who, text, pullUrl(repo, n));
  return [
    merged("merge-1", 2 * HOUR, "sample-admin", "ENG-919 · Web #88 merged: Fix the total", "web", 88),
    merged("merge-2", 26 * HOUR, "sample-approver", "Backend #41 merged: Faster search", "backend", 41),
    merged("merge-3", 3 * DAY, "sample-admin", "Mobile #97 merged: Calendar sync", "mobile", 97),
  ];
}

/** The runs going now, with what each says it is doing. */
function inFlight(): InFlightRun[] {
  return [
    {
      runId: REPO_CHECKING.runId,
      ticketKey: REPO_CHECKING.key,
      ticketTitle: REPO_CHECKING.title,
      ticketUrl: ticketUrl(REPO_CHECKING.key),
      repo: null,
      kind: "plan",
      part: null,
      startedAt: ago(1 * MINUTE),
      phase: null,
      doing: "Claude Code is looking over the repositories",
      command: null,
      filesChanged: null,
    },
    {
      runId: "a1b2c3d4e5f6",
      ticketKey: "ENG-912",
      ticketTitle: "Keep edits made offline and send them once back online",
      ticketUrl: ticketUrl("ENG-912"),
      repo: "mobile",
      kind: "code",
      part: { part: 2, of: 3 },
      startedAt: ago(6 * MINUTE),
      phase: 3,
      doing: "Checking the types",
      command: "npx tsc --project tsconfig.check.json --noEmit",
      filesChanged: 14,
    },
    {
      runId: "0f1e2d3c4b5a",
      ticketKey: "ENG-907",
      ticketTitle: "Add rate limits to the search endpoint",
      ticketUrl: ticketUrl("ENG-907"),
      repo: "backend",
      kind: "code",
      part: null,
      startedAt: ago(22 * MINUTE),
      phase: null,
      doing: null,
      command: null,
      filesChanged: null,
    },
  ];
}

/** What each card knows besides the gate: the pull requests' checks and reviews, Claude's questions. */
function cards(): Record<string, CardFacts> {
  return {
    "gate-899": { line: null, questions: [] },
    "gate-902": { line: "Checks passed · Codex approved", questions: [] },
    "gate-901": { line: "Checks running · Not reviewed yet", questions: [] },
    "gate-911": { line: "Checks passed · Codex approved", questions: [] },
    "gate-904": {
      line: null,
      questions: [
        "How long should an export be kept?",
        "Should a failed export email the person who asked?",
        "May members export, or admins only?",
      ],
    },
  };
}

function production(): ProductionSummary {
  return {
    services: [
      { key: "api", name: "API", host: "api.example.com", health: "healthy", state: "1 of 1 tasks" },
      { key: "website", name: "Website", host: "example.com", health: "healthy", state: "Amplify · main" },
      { key: "ios", name: "iOS · TestFlight", host: null, health: "unknown", state: "Build 212" },
    ],
    generatedAt: ago(40_000),
  };
}

/** Autopilot's tickets that are merged, done or cancelled: they are not open any more. */
const OVER: readonly Status[] = ["merged", "done", "cancelled"];

/** Tickets sent with the Send button while this page has been open. */
const sent = new Set<string>();

/** Whether a backlog ticket has been sent while this page has been open. */
export const sampleWasSent = (key: string): boolean => sent.has(key);

function home(scenario: string | null): HomeScreen {
  const dayZero = scenario === "empty";
  const waiting = backlog().filter((row) => !sent.has(row.key));
  const sentRows: TicketRow[] = backlog()
    .filter((row) => sent.has(row.key))
    .map((row) => ({
      key: row.key,
      title: row.title,
      url: row.url,
      repo: row.repo,
      status: "queued",
      updatedAt: new Date().toISOString(),
      actor: "agent",
      pull: null,
      parts: row.repo === null ? [] : [{ repo: row.repo, pull: null }],
    }));
  const rows = [...sentRows, ...(dayZero ? [] : tickets())];
  const events = [...(dayZero ? [] : activity()), ...merges()].sort(
    (a, b) => Date.parse(b.at) - Date.parse(a.at),
  );
  const ready = waiting.filter((row) => row.readiness === "ready");
  const openTickets = waiting.length + rows.filter((row) => !OVER.includes(row.status)).length;
  return {
    running: scenario !== "paused",
    gates: dayZero ? [] : [...sessionGates(), ...gates()],
    pipeline: STATUSES.map((status) => ({
      status,
      count: rows.filter((row) => row.status === status).length,
    })),
    tickets: rows,
    activity: events.slice(0, 10),
    generatedAt: new Date().toISOString(),
    backlog: waiting,
    summary: {
      openTickets,
      more: false,
      ready: ready.length,
      openPulls: 7,
      merged30: 23,
    },
    // Urgent first, as Linear ranks it: 1 to 4, and 0, no priority, last.
    suggested: [...ready].sort((a, b) => (a.priority || 5) - (b.priority || 5))[0]?.key ?? null,
    githubAt: ago(20_000),
    repos: repos(),
    setup: setup(dayZero, scenario === "docker"),
    inFlight: dayZero ? [] : inFlight(),
    cards: dayZero ? {} : cards(),
    shippedWeek: dayZero ? 0 : 4,
    // A week of days kept: each number with what it was seven days ago, and what the open pull requests are.
    ...(dayZero
      ? {}
      : {
          weekAgo: { openTickets: openTickets - 3, ready: ready.length + 2, openPulls: 5, shippedWeek: 6 },
          openPullsDetail: { drafts: 2, oldestAt: ago(95 * 86_400_000) },
        }),
    production: production(),
    // Stopping a run is the live run's: its endpoint is not in this sample yet.
    canStop: false,
  };
}

/** What Home's search finds among the sample's tickets and pull requests. */
function searchHits(words: string): SearchHit[] {
  const wanted = words.toLowerCase();
  const has = (...texts: string[]) => texts.some((text) => text.toLowerCase().includes(wanted));
  const mine: SearchHit[] = tickets()
    .filter((row) => has(row.key, row.title))
    .map((row) => ({ kind: "ticket", title: row.title, label: row.key, repo: row.repo, path: `/features/${row.key}`, url: row.url }));
  const others: SearchHit[] = backlog()
    .filter((row) => has(row.key, row.title))
    .map((row) => ({ kind: "ticket", title: row.title, label: row.key, repo: row.repo, path: `/run/${row.key}`, url: row.url }));
  const pulls: SearchHit[] = tickets()
    .flatMap((row) => (row.parts ?? []).flatMap((part) => (part.pull ? [{ row, pull: part.pull }] : [])))
    .filter(({ row, pull }) => has(`#${pull.number}`, row.title))
    .map(({ row, pull }) => ({
      kind: "pull",
      title: row.title,
      label: `#${pull.number}`,
      repo: pull.repo as RepoKey,
      path: `/features/${row.key}`,
      url: pull.url,
    }));
  const commits: SearchHit[] = /^[0-9a-f]{7,40}$/.test(wanted)
    ? [{ kind: "commit", title: "Limit search to 30 requests a minute", label: wanted.slice(0, 7), repo: "backend", path: null, url: "https://example.com/github/backend/commit/" + wanted }]
    : [];
  return [...mine, ...others].slice(0, 8).concat(pulls.slice(0, 8), commits);
}

export const HOME_SAMPLES: readonly SampleRoute[] = [
  {
    method: "GET",
    path: "/api/search",
    answer({ query, scenario }) {
      const words = (query.get("q") ?? "").trim();
      if (words.length < 2) return { status: 400, body: { error: "say what to look for" } };
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "Linear" } };
      return { status: 200, body: { hits: searchHits(words) } };
    },
  },
  {
    method: "GET",
    path: "/api/home",
    async answer({ scenario }) {
      if (scenario === "slow") await new Promise((resolve) => window.setTimeout(resolve, SLOW_MS));
      if (scenario === "error") return { status: 500, body: null };
      return { status: 200, body: homeWithSecurity(scenario) };
    },
  },
  {
    method: "POST",
    path: "/api/send",
    answer({ body, scenario }) {
      const key = typeof body === "object" && body !== null ? (body as { ticket?: unknown }).ticket : 0;
      const blocked = key === SAMPLE_BLOCKED.key;
      if (typeof key !== "string" || (!blocked && !backlog().some((row) => row.key === key))) {
        return { status: 404, body: { error: "no such ticket" } };
      }
      if (scenario === "error") {
        return { status: 502, body: { error: "upstream", connector: "Linear" } };
      }
      if (scenario === "paused") return { status: 409, body: { error: "Autopilot is paused" } };
      if (blocked) {
        // Held a moment later, as the start job does: the send itself goes through.
        blockedSentAt ??= Date.now();
        return { status: 200, body: { ok: true } };
      }
      const already = sent.has(key);
      sent.add(key);
      return { status: 200, body: already ? { ok: true, already: true } : { ok: true } };
    },
  },
];

/** How many decisions wait in the sample, for the frame's count. */
export function sampleNeedsYou(scenario: string | null, own: (home: HomeScreen) => HomeScreen = (home) => home): number {
  return needsYouCount(own(homeWithSecurity(scenario)));
}

/** Home as the sample answers it, with Security's card when there is one. */
function homeWithSecurity(scenario: string | null): HomeScreen {
  const security = sampleHomeSecurity(scenario);
  return security ? { ...home(scenario), security } : home(scenario);
}
