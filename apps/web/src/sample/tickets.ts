/**
 * Made-up answers for New task, drafts and Linear. Every ticket, person and address here is invented;
 * an address is on example.com.
 *
 * A draft takes a few seconds here, where the real one takes minutes. `?sample=error` makes
 * drafting fail, and `?sample=slow` makes it take longer. `/new?draft=5e6f7a8b9c0d&sample=member`
 * is another person's draft: the member is refused it, as the server refuses it.
 */
import { NOT_YOUR_RUN } from "@autopilot/core/screens";
import type {
  CreatedTickets,
  DraftFields,
  DraftRequest,
  DraftState,
  LinearUsage,
  RepoKey,
  RunEventsPage,
  TicketDraft,
  TicketView,
} from "../api/types";
import type { SampleRoute } from "./registry";
import { SAMPLE_OWN_DRAFTS } from "./run-log";
import { sampleRole, sampleSignedInAs } from "./team";

const LINEAR = "https://example.com/linear";

/** How long a made-up draft takes to write, in ms. */
const DRAFT_MS = 6_000;

interface SampleDraft {
  id: string;
  startedAt: number;
  request: DraftRequest;
  slow: boolean;
  created: CreatedTickets | null;
  /** What the first save sent: the draft cannot change after it. */
  savedFields: DraftFields | null;
}

const drafts = new Map<string, SampleDraft>();
let made = 640;

const TICKETS: Record<string, Omit<TicketView, "generatedAt">> = {
  // Linear has it as blocked by ENG-902 (home.ts, SAMPLE_BLOCKED): once sent, it is held.
  "ENG-934": {
    key: "ENG-934",
    title: "[BE] Filter the audit log by person and date",
    description:
      "Admins need to find who changed what. Add filters for the person and a date range to the audit log endpoint.\n\nDone when:\n- [ ] GET /audit-log takes actor, from and to\n- [ ] Tests cover each filter",
    url: `${LINEAR}/ENG-934`,
    repo: "backend",
    readiness: "ready",
    reason: "Has acceptance criteria",
    closed: false,
    labelled: false,
  },
  "ENG-616": {
    key: "ENG-616",
    title: "[FE-RN] Merge the two notification services",
    description:
      "The app has two notification services that do the same job. Keep one and move every caller to it.\n\nDone when:\n- [ ] One service is left\n- [ ] Every import uses it",
    url: `${LINEAR}/ENG-616`,
    repo: "mobile",
    readiness: "ready",
    reason: "Has acceptance criteria",
    closed: false,
    labelled: false,
  },
  "ENG-931": {
    key: "ENG-931",
    title: "[FE-web] Show the empty state on the projects page",
    description: "The projects page is blank when there are no projects.",
    url: `${LINEAR}/ENG-931`,
    repo: "web",
    readiness: "needs_input",
    reason: "Too short to act on",
    closed: false,
    labelled: false,
  },
  // Sent with Start after: it waits in the Queue for the saved-views stack (waits.ts).
  "ENG-970": {
    key: "ENG-970",
    title: "[FE-web] Let an admin pin a shared view for the whole team",
    description:
      "An admin can pin one shared view so everyone in the workspace opens it first.\n\nDone when:\n- [ ] An admin can pin and unpin a shared view\n- [ ] Everyone opens the pinned view first",
    url: `${LINEAR}/ENG-970`,
    repo: "web",
    readiness: "ready",
    reason: "Has acceptance criteria",
    closed: false,
    labelled: false,
  },
  // Nobody's yet: sending it assigns it to the sender (mine.ts).
  "ENG-935": {
    key: "ENG-935",
    title: "[BE] Return 404 for a project that was deleted",
    description:
      "GET /projects/:id answers 500 for a project that was deleted.\n\nDone when:\n- it answers 404 with a clear message\n- it is tested",
    url: `${LINEAR}/ENG-935`,
    repo: "backend",
    readiness: "ready",
    reason: "Has acceptance criteria",
    closed: false,
    labelled: false,
  },
};

const ticketOf = (key: string): TicketView | null => {
  const ticket = TICKETS[key];
  return ticket === undefined ? null : { ...ticket, generatedAt: new Date().toISOString() };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

function draftFor(sample: SampleDraft): TicketDraft {
  const picked = sample.request.repos;
  const all: { repo: RepoKey; reason: string }[] = [
    { repo: "backend", reason: "the project handler answers 500 for a project that was deleted" },
    { repo: "mobile", reason: "the project screen needs its not-found state" },
  ];
  const repos = picked.length === 0 ? all : all.filter((part) => picked.includes(part.repo));
  return {
    title: "Return 404, not 500, for a project that was deleted",
    description:
      "When someone opens a project that was deleted, GET /projects/:id answers 500 because the handler reads a field of the missing row. It should answer 404 with a clear message, and the app should show its existing not-found state instead of an error.",
    repos: repos.length > 0 ? repos : [{ repo: picked[0] ?? "web", reason: "the change lives here" }],
    doneWhen: [
      "A deleted or unknown project id answers 404 with an error message, not 500",
      "The app shows the existing not-found state for a missing project",
      "A test covers each case; CI passes",
    ],
    figmaUrl: sample.request.figmaUrl ?? null,
    readiness: "ready",
    reason: "Has acceptance criteria",
    gaps: sample.request.figmaUrl
      ? []
      : [
          {
            text: "No Figma link.",
            fix: "Fine if the app reuses its existing empty state; add a link if the screen needs a new design.",
          },
        ],
  };
}

function stateOf(sample: SampleDraft): DraftState {
  const done = Date.now() - sample.startedAt >= (sample.slow ? DRAFT_MS * 4 : DRAFT_MS);
  const ticket = sample.request.ticketKey ? ticketOf(sample.request.ticketKey) : null;
  return {
    draftId: sample.id,
    state: done ? "ready" : "drafting",
    draft: done ? draftFor(sample) : null,
    error: null,
    asked: {
      text: sample.request.text,
      figmaUrl: sample.request.figmaUrl ?? null,
      repos: sample.request.repos.length === 0 ? ["backend", "mobile", "web"] : sample.request.repos,
      picked: sample.request.repos.length > 0,
    },
    ticket:
      ticket === null
        ? null
        : { key: ticket.key, title: ticket.title, url: ticket.url, stateType: "backlog", children: 0 },
    created: sample.created,
    savedFields: sample.savedFields,
    startedAt: new Date(sample.startedAt).toISOString(),
    generatedAt: new Date().toISOString(),
  };
}

/** How long a made-up draft task shows no record of its steps, as a real one just asked for may. */
const UNLISTED_MS = 1_500;

/** What the draft task says it is doing, by how long it has been at it. */
function eventsOf(sample: SampleDraft): RunEventsPage & { missing?: string } {
  if (Date.now() - sample.startedAt < UNLISTED_MS) {
    return { runId: sample.id, events: [], next: null, done: true, missing: "no_log" };
  }
  const steps = [
    "Cloning the repositories",
    "Claude Code is reading the code",
    "Claude Code is writing the draft",
  ];
  const share = Math.min(0.99, (Date.now() - sample.startedAt) / (sample.slow ? DRAFT_MS * 4 : DRAFT_MS));
  const step = steps[Math.floor(share * steps.length)] ?? steps[0]!;
  return {
    runId: sample.id,
    events: [
      {
        v: 1,
        seq: 1,
        ts: new Date().toISOString(),
        runId: sample.id,
        phase: 0,
        kind: "run",
        title: step,
        doing: step,
      },
    ],
    next: share >= 0.99 ? null : "1",
    done: false,
  };
}

/**
 * Saves as the server does: the tickets are made once, by the first save, and a save that
 * starts sends each one that was not sent.
 */
function save(sample: SampleDraft, body: unknown, ticketKey: string | null): CreatedTickets {
  const start = isRecord(body) && body.start === true;
  // The first save's fields stand; a later save may leave them out.
  if (sample.savedFields === null && isRecord(body) && isRecord(body.draft)) {
    sample.savedFields = body.draft as unknown as DraftFields;
  }
  const draft: Record<string, unknown> = sample.savedFields ? { ...sample.savedFields } : {};
  const repos = Array.isArray(draft.repos)
    ? draft.repos.flatMap((part: unknown) =>
        isRecord(part) && typeof part.repo === "string" ? [part.repo as RepoKey] : [],
      )
    : [];
  const ticket = (repo: RepoKey | null) => {
    made += 1;
    return { key: `ENG-${made}`, url: `${LINEAR}/ENG-${made}`, repo, sent: false };
  };
  const kept: CreatedTickets =
    sample.created ??
    (ticketKey !== null
      ? {
          parent: null,
          tickets: [{ key: ticketKey, url: `${LINEAR}/${ticketKey}`, repo: repos.length === 1 ? repos[0]! : null, sent: false }],
          notSent: null,
        }
      : repos.length > 1
        ? { parent: ticket(null), tickets: repos.map(ticket), notSent: null }
        : { parent: null, tickets: [ticket(repos[0] ?? null)], notSent: null });
  const created: CreatedTickets = start
    ? { ...kept, tickets: kept.tickets.map((one) => ({ ...one, sent: true })), notSent: null }
    : kept;
  sample.created = created;
  return created;
}

const USAGE = (empty: boolean): LinearUsage => ({
  used: empty ? 0 : 173,
  more: false,
  limit: 250,
  creator: "Sample Owner",
  generatedAt: new Date().toISOString(),
});

export const TICKETS_SAMPLES: readonly SampleRoute[] = [
  {
    method: "POST",
    path: "/api/drafts",
    answer({ body, scenario }) {
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "AWS" } };
      if (!isRecord(body) || typeof body.draftId !== "string" || !/^[0-9a-f]{12}$/.test(body.draftId)) {
        return { status: 400, body: { error: "name the draft by 12 lowercase hex digits" } };
      }
      if (typeof body.text !== "string" || !Array.isArray(body.repos)) {
        return { status: 400, body: { error: "say what you want done" } };
      }
      // Sent again, the draft that is there answers.
      const id = body.draftId;
      if (drafts.has(id)) return { status: 200, body: { draftId: id } };
      const request: DraftRequest = {
        draftId: id,
        text: body.text,
        repos: body.repos.filter((repo): repo is RepoKey => typeof repo === "string") as RepoKey[],
        ...(typeof body.ticketKey === "string" ? { ticketKey: body.ticketKey } : {}),
        ...(typeof body.figmaUrl === "string" ? { figmaUrl: body.figmaUrl } : {}),
      };
      drafts.set(id, { id, startedAt: Date.now(), request, slow: scenario === "slow", created: null, savedFields: null });
      return { status: 200, body: { draftId: id } };
    },
  },
  {
    method: "GET",
    path: "/api/drafts/:id",
    answer({ params, scenario }) {
      const asker = SAMPLE_OWN_DRAFTS[params.id ?? ""];
      if (asker !== undefined && sampleRole(scenario) !== "admin" && asker !== sampleSignedInAs(scenario)) {
        return { status: 403, body: { error: NOT_YOUR_RUN } };
      }
      const sample = drafts.get(params.id ?? "");
      if (sample === undefined) return { status: 404, body: { error: "no such draft" } };
      return { status: 200, body: stateOf(sample) };
    },
  },
  {
    method: "GET",
    path: "/api/runs/:id/events",
    answer({ params }) {
      const sample = drafts.get(params.id ?? "");
      if (sample === undefined) return { status: 404, body: null };
      return { status: 200, body: eventsOf(sample) };
    },
  },
  {
    method: "POST",
    path: "/api/tickets",
    answer({ body }) {
      const sample = isRecord(body) && typeof body.draftId === "string" ? drafts.get(body.draftId) : undefined;
      if (sample === undefined) return { status: 404, body: { error: "no such draft" } };
      return { status: 200, body: save(sample, body, null) };
    },
  },
  {
    method: "GET",
    path: "/api/tickets/:key",
    answer({ params }) {
      const ticket = ticketOf(params.key ?? "");
      return ticket === null ? { status: 404, body: { error: "no such ticket" } } : { status: 200, body: ticket };
    },
  },
  {
    method: "GET",
    path: "/api/repos/:repo/skills",
    answer({ params }) {
      const repo = params.repo ?? "";
      if (!["backend", "mobile", "web"].includes(repo)) return { status: 404, body: { error: "no such repository" } };
      // Made up: two skills in each repository, as the skill picker lists them.
      return {
        status: 200,
        body: {
          repo,
          skills: [
            { name: "feature-task", description: "Implement one ticket end to end: read it, plan, change the code, test it." },
            { name: "ui-review", description: "Check a screen against the design before it is called done." },
          ],
          generatedAt: new Date().toISOString(),
        },
      };
    },
  },
  {
    method: "POST",
    path: "/api/tickets/:key",
    answer({ params, body }) {
      const sample = isRecord(body) && typeof body.draftId === "string" ? drafts.get(body.draftId) : undefined;
      if (sample === undefined) return { status: 404, body: { error: "no such draft" } };
      return { status: 200, body: save(sample, body, params.key ?? null) };
    },
  },
  {
    method: "GET",
    path: "/api/linear/usage",
    answer: ({ scenario }) => ({ status: 200, body: USAGE(scenario === "empty") }),
  },
];
