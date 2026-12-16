/**
 * What the web tests share: made-up data and a stand-in for the server.
 * Nothing here is a real ticket, person or address.
 */
import { vi } from "vitest";
import type {
  ActivityEvent,
  BacklogRow,
  Gate,
  HomeData,
  SessionGate,
  TicketGate,
  RepoReadiness,
  Session,
  SetupItem,
  ShellData,
  ShellRepo,
  TicketRow,
} from "../src/api/types";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** The moment the made-up data is measured from. */
export const NOW = Date.parse("2026-03-02T12:00:00Z");

export function ago(ms: number): string {
  return new Date(NOW - ms).toISOString();
}

/** A token of the shape the server sends. It opens nothing. */
export const TOKEN = "test-token_0123456789.abcdefghij~XYZ";

/** The localStorage key the app keeps its token under. */
export const TOKEN_KEY = "autopilot.session";

/** What sign-in leaves in the address, in the shape the server sends. It opens nothing. */
export const HANDOFF = "test-hand-off_0123456789.abcdefghij~XYZ";

/** The localStorage key the app keeps its secret under while the browser is away. */
export const SECRET_KEY = "autopilot.sign-in";

/** A secret in the shape the app makes: 32 bytes in base64url. */
export const SECRET = "test-secret_0123456789-abcdefghijklmnopqrst";

/** What the server is shown of that secret: its SHA-256, as Node writes it in base64url. */
export const CHALLENGE = "g2lBIRwBMNJOkfNysrU9Ie_19qj8kF9ISwVE2_C33Cs";

/**
 * The hash of a secret, worked out here rather than by the app, to hold the app's against.
 * `CHALLENGE` above ties it to what the server works out.
 */
export async function challengeFor(secret: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  const text = String.fromCharCode(...new Uint8Array(hash));
  return btoa(text).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

/** Puts the browser in the state a finished sign-in leaves it in. */
export function signedIn(token: string = TOKEN): void {
  window.localStorage.setItem(TOKEN_KEY, token);
}

/**
 * Another tab of this browser signs in (a token) or out (null). The browser changes what
 * all its tabs share, and tells this one, as it does for a page that is open. With
 * `tell: false` this page is told nothing: it was put away meanwhile, and the browser will
 * show it again as it was left.
 */
export function elsewhere(token: string | null, { tell = true } = {}): void {
  if (token === null) window.localStorage.removeItem(TOKEN_KEY);
  else window.localStorage.setItem(TOKEN_KEY, token);
  if (tell) window.dispatchEvent(new StorageEvent("storage", { key: TOKEN_KEY, newValue: token }));
}

/** Puts the browser in the state it is in while it is away signing in. */
export function awaySigningIn(secret: string = SECRET): void {
  window.localStorage.setItem(SECRET_KEY, secret);
}

export const SESSION: Session = {
  login: "sample-approver",
  name: "Sample Approver",
  avatarUrl: null,
  role: "admin",
};

/**
 * A gate: a merge that waits, unless `over` says otherwise. A test may give a session's gate
 * less than a server sends (an ask that does not read, no run): the screen must cope with what
 * arrives, so the shape is not held to the type here.
 */
export function gate(over: Partial<TicketGate> | Partial<SessionGate> = {}): Gate {
  return {
    id: "gate-1",
    kind: "ready_to_merge",
    ticketKey: "ENG-901",
    ticketTitle: "Show the plan name on the billing page",
    ticketUrl: "https://example.com/linear/ENG-901",
    repo: "web",
    detail: "1 pull request",
    action: { label: "Review and merge", href: "https://example.com/github/web/pull/12" },
    waitingSince: ago(3 * HOUR),
    ...over,
  } as Gate;
}

export function ticket(over: Partial<TicketRow> = {}): TicketRow {
  return {
    key: "ENG-901",
    title: "Show the plan name on the billing page",
    url: "https://example.com/linear/ENG-901",
    repo: "web",
    status: "queued",
    updatedAt: ago(5 * MINUTE),
    actor: "agent",
    pull: null,
    ...over,
  };
}

export function event(over: Partial<ActivityEvent> = {}): ActivityEvent {
  return {
    id: "event-1",
    at: ago(5 * MINUTE),
    actor: "agent",
    who: null,
    text: "Started work on ENG-901",
    url: "https://example.com/linear/ENG-901",
    ...over,
  };
}

/** Five tickets: two failed, and one each queued, worked on and waiting. Two gates. */
export function homeData(over: Partial<HomeData> = {}): HomeData {
  return {
    running: true,
    gates: [
      gate({ id: "gate-1", ticketKey: "ENG-903", waitingSince: ago(2 * DAY) }),
      gate({
        id: "gate-2",
        kind: "questions",
        ticketKey: "ENG-904",
        detail: "3 questions",
        action: { label: "Answer", href: "https://example.com/linear/ENG-904" },
      }),
    ],
    pipeline: [
      { status: "queued", count: 1 },
      { status: "agent_working", count: 1 },
      { status: "needs_you", count: 1 },
      { status: "failed", count: 2 },
      { status: "blocked", count: 0 },
      { status: "merged", count: 4 },
      { status: "cancelled", count: 0 },
    ],
    tickets: [
      ticket({ key: "ENG-901", status: "queued" }),
      ticket({ key: "ENG-902", status: "agent_working" }),
      ticket({ key: "ENG-903", status: "needs_you", actor: "person" }),
      ticket({ key: "ENG-905", status: "failed" }),
      ticket({ key: "ENG-906", status: "failed", repo: null }),
    ],
    activity: [
      event({ id: "event-2", who: "sample-admin", actor: "person", text: "Labelled ENG-902" }),
      event({ id: "event-1" }),
    ],
    generatedAt: ago(0),
    ...over,
  };
}

/** One of the team's open tickets without the label, as the rules judged it. */
export function backlogRow(over: Partial<BacklogRow> = {}): BacklogRow {
  const key = over.key ?? "ENG-921";
  return {
    key,
    title: "Show invoice reminders on the home screen",
    url: `https://example.com/linear/${key}`,
    repo: "mobile",
    priority: 2,
    updatedAt: ago(30 * MINUTE),
    readiness: "ready",
    reason: "Has acceptance criteria",
    ...over,
  };
}

const NO_CRITERIA = "No acceptance criteria";

/**
 * Six tickets, newest first as the server lists them: two ready, three that need input, one
 * not suitable.
 */
export const BACKLOG: BacklogRow[] = [
  backlogRow({ key: "ENG-930", repo: null, readiness: "not_suitable", reason: "Infrastructure work" }),
  backlogRow({ key: "ENG-931", repo: "web", readiness: "needs_input", reason: NO_CRITERIA }),
  backlogRow({ key: "ENG-921" }),
  backlogRow({ key: "ENG-932", repo: "backend", readiness: "needs_input", reason: NO_CRITERIA }),
  backlogRow({ key: "ENG-922", repo: null, title: "Load project hub sections from the API" }),
  backlogRow({ key: "ENG-933", readiness: "needs_input", reason: "Too long for one run" }),
];

export const REPOS: RepoReadiness[] = [
  {
    repo: "backend",
    name: "example-org/backend",
    checkedAt: ago(3 * MINUTE),
    checks: [
      { key: "pr_checks", ok: false, detail: "No workflow runs on pull requests" },
      { key: "tests", ok: true, detail: "214 test files" },
      { key: "deploy", ok: true, detail: "ecs-deployment.yaml" },
      { key: "agent_notes", ok: true, detail: "CLAUDE.md" },
    ],
  },
  { repo: "mobile", name: "example-org/mobile", checkedAt: null, checks: null },
];

export const SETUP: SetupItem[] = [
  { key: "linear", state: "connected", detail: "Team ENG" },
  { key: "github", state: "connected", detail: "3 repositories" },
  { key: "claude", state: "unchecked", detail: "Checked at the first run" },
  { key: "codex", state: "missing", detail: "Did not run on ENG-901: no key", at: ago(2 * HOUR) },
  { key: "figma", state: "missing", detail: "Not connected to Autopilot" },
  { key: "aws", state: "connected", detail: "Workers run on ECS" },
];

/** The frame's data: two decisions wait, as in `homeData`, and one of two agent slots is in use. */
/** The repositories of the tests' made-up organization, as the frame's data brings them. */
export const TEST_SHELL_REPOS: ShellRepo[] = [
  { key: "backend", repo: "acme/api", name: "api", kind: "backend", prefix: "[BE]" },
  { key: "mobile", repo: "acme/app", name: "app", kind: "mobile", prefix: "[FE-RN]" },
  { key: "web", repo: "acme/site", name: "site", kind: "web", prefix: "[FE-web]" },
];

export function shellData(over: Partial<ShellData> = {}): ShellData {
  return {
    generatedAt: ago(5_000),
    paused: false,
    needsYou: 2,
    slots: { used: 1, total: 2 },
    counts: {},
    attention: [],
    repos: TEST_SHELL_REPOS,
    ...over,
  };
}

/** Home before the first run: nothing carries the label, and the backlog is judged. */
export function dayZero(over: Partial<HomeData> = {}): HomeData {
  return homeData({
    gates: [],
    pipeline: homeData().pipeline.map((segment) => ({ ...segment, count: 0 })),
    tickets: [],
    activity: [],
    backlog: BACKLOG,
    summary: { openTickets: 6, more: false, ready: 2, openPulls: 7, merged30: 23 },
    suggested: "ENG-921",
    githubAt: ago(20_000),
    repos: REPOS,
    setup: SETUP,
    ...over,
  });
}

/** One call the app made to the stand-in server. */
export interface Call {
  method: string;
  url: string;
  authorization: string | null;
  credentials: RequestCredentials | undefined;
  /** What the token's place in localStorage held at the moment of the call. */
  storedToken: string | null;
  /** What was sent along, as text. Null for a call without a body. */
  body: string | null;
}

/**
 * An answer to give: a status with a JSON body, "unreachable" for a call that fails on the
 * way, or "pending" for one that never answers until it is dropped.
 */
export type Reply =
  | { status: number; body?: unknown }
  | "unreachable"
  | "pending"
  /** One that answers when the test says so: see `held`. */
  | { when: Promise<{ status: number; body?: unknown }> };

/** An answer that waits until the test gives it. */
export function held(): {
  reply: Reply;
  give: (answer: { status: number; body?: unknown }) => void;
} {
  let give: (answer: { status: number; body?: unknown }) => void = () => {};
  const when = new Promise<{ status: number; body?: unknown }>((resolve) => {
    give = resolve;
  });
  return { reply: { when }, give: (answer) => give(answer) };
}

function storedToken(): string | null {
  try {
    return window.localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

function respond(reply: Reply, signal: AbortSignal | null | undefined): Promise<Response> {
  if (reply === "unreachable") return Promise.reject(new TypeError("Failed to fetch"));
  if (reply === "pending") {
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
    });
  }
  if ("when" in reply) return reply.when.then((answer) => respond(answer, signal));
  const body = reply.body === undefined ? null : JSON.stringify(reply.body);
  return Promise.resolve(new Response(body, { status: reply.status }));
}

/**
 * What a route answers: one reply, a list of them, or a reply made from the call as it comes,
 * for a stand-in that keeps what it was told as a server does.
 */
export type Route = Reply | Reply[] | ((call: Call) => Reply);

/**
 * Replaces `fetch` with a stand-in that answers from `routes`, keyed like "GET /api/home".
 * A list of replies is given out in order, and the last one repeats. A route that is not
 * listed answers 404. Returns the calls made, in order.
 */
export function serve(routes: Record<string, Route>): Call[] {
  const calls: Call[] = [];
  const given = new Map<string, number>();
  const stand = (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const method = init.method ?? "GET";
    const url = String(input);
    // The sign-in screen asks quietly whether the install is still to be set up. Unless a test
    // answers it, it is set up, and the question is not counted: each test counts its own calls.
    if (method === "GET" && url === "/api/setup" && routes["GET /api/setup"] === undefined) {
      return respond({ status: 200, body: { setup: "closed" } }, init.signal);
    }
    const call: Call = {
      method,
      url,
      authorization: new Headers(init.headers).get("Authorization"),
      credentials: init.credentials,
      storedToken: storedToken(),
      body: typeof init.body === "string" ? init.body : null,
    };
    calls.push(call);
    const key = `${method} ${url}`;
    const route = routes[key] ?? { status: 404 };
    if (typeof route === "function") return respond(route(call), init.signal);
    if (!Array.isArray(route)) return respond(route, init.signal);
    const index = Math.min(given.get(key) ?? 0, route.length - 1);
    given.set(key, index + 1);
    return respond(route[index] ?? { status: 404 }, init.signal);
  };
  vi.stubGlobal("fetch", vi.fn(stand));
  return calls;
}

/** The browser shows the page again as it was left, as Back and Forward can. */
export function shownAgainAsLeft(): void {
  window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
}

/** Puts the address bar back, forgets the token, and takes the stand-ins away. */
export function resetBrowser(): void {
  vi.useRealTimers();
  // No press of the sign-in button is left standing for the next test.
  shownAgainAsLeft();
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
  document.title = "";
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
}
