/**
 * Made-up answers for the Queue, in the control function's shapes (web/queue on the server).
 * Every ticket and person here is invented.
 *
 * The Queue holds every ticket that waits to start, every ticket one of them waits for whatever
 * its state, the runs going and the tickets waiting on a person. For the picture the sample keeps
 * to a few of Home's in flight: the stack (waits.ts), ENG-930 behind ENG-902, two runs side by
 * side, a ticket that needs its person, and one whose turn it is. `?sample=empty` has none;
 * `?sample=each-other` adds two that wait for each other.
 */
import type { QueueStands, QueueTicket, QueueWait, RepoKey, TicketRow, WaitCandidate } from "../api/types";
import { backlog, sampleStartedAnyway, tickets } from "./home";
import type { SampleRoute } from "./registry";
import { SKILL_LINE_SAMPLES } from "./skill-line";
import { STACK, fromOf, sampleAsidesOf, sampleFinished, sampleKeepAsides, sampleKeepWaits, sampleWaitsOf, setAsideOf, type KeptWait } from "./waits";

/** In flight beside the stack, for the picture: two runs side by side and a ticket that needs its person. */
const ALSO_IN_FLIGHT = ["ENG-906", "ENG-907", "ENG-904"];

/** The step each sample run is in, as the run page's phase bar names it. */
const STEP: Readonly<Record<string, string>> = {
  [STACK.working.key]: "Implementing",
  "ENG-906": "Plan review",
  "ENG-907": "CI checks",
};

/** What a ticket that needs its person needs. */
const NEEDS: Readonly<Record<string, string>> = { "ENG-904": "Answer 3 questions" };

/** Tickets sent with Start after here, and their repositories: held in the Queue. */
const sentWithWaits = new Map<string, { title: string; repo: RepoKey | null }>();

const listed = (keys: readonly string[]) => (keys.length <= 1 ? (keys[0] ?? "") : `${keys.slice(0, -1).join(", ")} and ${keys[keys.length - 1]}`);

/** One list of what a ticket starts after: Linear's blocks less those not waited for, and Autopilot's waits, each ticket once. */
function afterOf(row: TicketRow): QueueWait[] {
  const aside = new Set(sampleAsidesOf(row.key).map((one) => one.on));
  const kept: QueueWait[] = sampleWaitsOf(row.key)
    .filter((wait) => wait.where === "autopilot" || !aside.has(wait.on))
    .map((wait) => ({ key: wait.on, from: fromOf(wait) }));
  const linear: QueueWait[] = (row.held?.blockers ?? [])
    .filter((blocker) => !kept.some((wait) => wait.key === blocker.key))
    .map((blocker) => ({ key: blocker.key, from: blocker.from ?? { where: "linear" } }));
  return [...linear, ...kept];
}

function turnWords(turn: "paused" | "busy" | "token"): string {
  if (turn === "paused") return "Starts once Autopilot is resumed";
  if (turn === "token") return "Needs its person's Claude token";
  return "Starts when an agent slot is free";
}

const loopOf = (row: TicketRow) => {
  const { circle: loop } = row.held ?? { circle: null };
  return { circle: (loop ?? []).length > 1 };
};

function boxOf(row: TicketRow): QueueTicket {
  const after = afterOf(row);
  const base = {
    key: row.key,
    title: row.title,
    url: row.url,
    repo: row.repo,
    after,
    setAside: row.held === undefined ? [] : setAsideOf(row.key, (key) => `https://example.com/linear/${key}`),
    canChange: row.held !== undefined,
    // Waits in a loop with others, as the held word lists them.
    ...loopOf(row),
  };
  const box = (stands: QueueStands, detail: string): QueueTicket => ({ ...base, stands, detail });
  if (row.held !== undefined) {
    if (row.held.turn !== null) return box("turn", turnWords(row.held.turn));
    const open = after.filter((wait) => !sampleFinished(wait.key)).map((wait) => wait.key);
    return box("held", `Waits for ${listed(open)}`);
  }
  switch (row.status) {
    case "merged":
      return box("merged", row.pull === null ? "Merged" : `${row.pull.repo} #${row.pull.number}`);
    case "done":
      return box("done", "Done in Linear");
    case "agent_working":
      return box("working", STEP[row.key] ?? "Working");
    case "queued":
      return box("working", "Starting");
    case "needs_you":
      return row.pull?.state === "open" ? box("ready", `${row.pull.repo} #${row.pull.number}`) : box("needs_you", NEEDS[row.key] ?? "Waits for your answer");
    default:
      return box("needs_you", "Stopped: see why");
  }
}

/** The rows the Queue reads: Home's, and the tickets sent here with Start after, held. */
function rows(): TicketRow[] {
  const all = tickets();
  const sent: TicketRow[] = [...sentWithWaits]
    .filter(([key]) => !all.some((row) => row.key === key) && !sampleStartedAnyway.has(key))
    .map(([key, { title, repo }]) => ({
      key,
      title,
      url: `https://example.com/linear/${key}`,
      repo,
      status: "queued",
      updatedAt: new Date().toISOString(),
      actor: "agent",
      pull: null,
      // With a wait not finished it is held; with none, it is starting.
      ...(sampleWaitsOf(key).some((wait) => !sampleFinished(wait.on)) ? { held: { blockers: [], circle: null, turn: null, since: new Date().toISOString() } } : {}),
    }));
  return [...all, ...sent];
}

export function sampleQueue(scenario: string | null): QueueTicket[] {
  if (scenario === "empty") return [];
  const all = rows();
  const byKey = new Map(all.map((row) => [row.key, row]));
  const order: string[] = [];
  const add = (key: string) => {
    if (!order.includes(key) && byKey.has(key)) order.push(key);
  };
  // One whose person has no Claude token of their own is left out of the picture but for `?sample=no-token`.
  const held = all.filter((row) => row.held !== undefined && (row.held.turn !== "token" || scenario === "no-token"));
  // The stack first; then each held ticket after what it waits for; then the runs going and the
  // ticket that needs its person; then the held ones nothing holds but their turn.
  for (const { key } of Object.values(STACK)) add(key);
  for (const row of held.filter((one) => one.held!.turn === null)) {
    for (const wait of afterOf(row)) add(wait.key);
    add(row.key);
  }
  for (const key of ALSO_IN_FLIGHT) add(key);
  for (const row of held) add(row.key);
  // A ticket one shown starts after, merged since: drawn as done, with its line. A block not
  // waited for is not drawn.
  for (const key of [...order]) for (const wait of afterOf(byKey.get(key)!)) add(wait.key);
  return order.map((key) => boxOf(byKey.get(key)!));
}

/** The keys a ticket starts after, directly or through others. */
function chainOf(key: string, all: readonly TicketRow[]): string[][] {
  const byKey = new Map(all.map((row) => [row.key, row]));
  const paths: string[][] = [];
  const walk = (at: string, path: string[]) => {
    const row = byKey.get(at);
    const next = row === undefined ? sampleWaitsOf(at).map((wait) => wait.on) : afterOf(row).map((wait) => wait.key);
    for (const on of next) {
      if (path.includes(on)) continue;
      paths.push([...path, on]);
      walk(on, [...path, on]);
    }
  };
  walk(key, [key]);
  return paths;
}

/** Where a ticket stands, in the picker's few words. */
function stateWords(row: TicketRow): string {
  if (row.held !== undefined) return "Held";
  if (row.status === "agent_working") return "Agent working";
  if (row.status === "queued") return "Starting";
  if (row.status === "needs_you") return row.pull?.state === "open" ? "Ready to merge" : "Needs you";
  if (row.status === "failed" || row.status === "blocked") return "Stopped";
  return "With Autopilot";
}

const ORDER: Readonly<Record<string, number>> = { "Agent working": 0, Held: 1, "Ready to merge": 2, "Needs you": 3, Starting: 4, Stopped: 5, "With Autopilot": 6, "Not sent": 7 };

/** The tickets a wait may name for `forKey`: not merged or closed, never itself; one that would close a loop is greyed. */
export function sampleCandidates(forKey: string | null): WaitCandidate[] {
  const all = rows();
  const open = all.filter((row) => row.status !== "merged" && row.status !== "done" && row.status !== "cancelled");
  const listedRows: WaitCandidate[] = [
    ...open.map((row) => ({ key: row.key, title: row.title, repo: row.repo, state: stateWords(row) })),
    ...backlog()
      .filter((row) => !all.some((one) => one.key === row.key))
      .map((row) => ({ key: row.key, title: row.title, repo: row.repo, state: "Not sent" })),
  ].filter((ticket) => ticket.key !== forKey);
  const marked = listedRows.map((ticket): WaitCandidate => {
    if (forKey === null) return ticket;
    const loop = chainOf(ticket.key, all).find((path) => path[path.length - 1] === forKey);
    return loop === undefined ? ticket : { ...ticket, refused: `It starts after ${forKey} already${loop.length > 2 ? `, through ${loop.slice(1, -1).join(" and ")}` : ""}.` };
  });
  return marked.sort((a, b) => (ORDER[a.state] ?? 9) - (ORDER[b.state] ?? 9));
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

export const QUEUE_SAMPLES: readonly SampleRoute[] = [
  { method: "GET", path: "/api/queue", answer: ({ scenario }) => ({ status: 200, body: { tickets: sampleQueue(scenario), generatedAt: new Date().toISOString() } }) },
  {
    method: "GET",
    path: "/api/queue/candidates",
    answer: ({ query }) => ({ status: 200, body: { tickets: sampleCandidates(query.get("for")), generatedAt: new Date().toISOString() } }),
  },
  {
    // A change to what a waiting ticket waits for: the server's answers and refusals (web/queue/change.ts).
    method: "POST",
    path: "/api/features/:key/waits",
    answer({ params, body }) {
      const key = params.key ?? "";
      const all = rows();
      const row = all.find((one) => one.key === key);
      if (row?.held === undefined) return { status: 409, body: { error: "not waiting" } };
      const asked = isRecord(body) ? body : {};
      const verbs = (["add", "remove", "setAside", "takeBack"] as const).filter((verb) => typeof asked[verb] === "string");
      if (verbs.length !== 1) return { status: 400, body: { error: "say add, remove, setAside or takeBack, with one of the team's tickets" } };
      const verb = verbs[0]!;
      const on = asked[verb] as string;
      if (on === key) return { status: 400, body: { error: "itself" } };
      const other = all.find((one) => one.key === on) ?? backlog().find((one) => one.key === on);
      const kept: KeptWait[] = [...sampleWaitsOf(key)];
      const aside = [...sampleAsidesOf(key)];
      const linear = new Set([...(row.held.blockers ?? []).filter((one) => one.from?.where !== "autopilot").map((one) => one.key), ...kept.filter((one) => one.where === "linear").map((one) => one.on), ...aside.map((one) => one.on)]);
      const own = kept.find((wait) => wait.on === on && wait.where === "autopilot");
      const letGo = () => {
        // Nothing unfinished left: it starts by itself, as when a block goes in Linear.
        const left = afterOf({ ...row, held: { ...row.held!, blockers: row.held!.blockers.filter((one) => one.key !== on) } }).filter((wait) => !sampleFinished(wait.key));
        if (left.length > 0) return { status: 200, body: { ok: true } };
        sampleStartedAnyway.add(key);
        return { status: 200, body: { ok: true, letGo: true } };
      };
      switch (verb) {
        case "add": {
          if (other === undefined) return { status: 404, body: { error: "no such ticket" } };
          if (own !== undefined) return { status: 200, body: { ok: true } };
          const loop = chainOf(on, all).find((path) => path[path.length - 1] === key);
          if (loop !== undefined) return { status: 409, body: { error: `circle: ${[key, ...loop].join(" → ")}` } };
          sampleKeepWaits(key, [...kept.filter((wait) => wait.on !== on), { on, title: other.title, where: "autopilot", by: "sample-approver", at: Date.now() }]);
          sampleKeepAsides(key, aside.filter((one) => one.on !== on));
          return { status: 200, body: { ok: true } };
        }
        case "remove":
          if (own === undefined) return { status: 409, body: { error: linear.has(on) ? "linear" : "no such wait" } };
          sampleKeepWaits(key, kept.filter((wait) => wait !== own));
          return letGo();
        case "setAside":
          if (own !== undefined) return { status: 409, body: { error: "autopilot" } };
          if (!linear.has(on)) return { status: 409, body: { error: "not in linear" } };
          if (aside.some((one) => one.on === on)) return { status: 200, body: { ok: true } };
          sampleKeepAsides(key, [...aside, { on, title: other?.title ?? on, by: "sample-approver", at: Date.now() }]);
          return letGo();
        case "takeBack":
          sampleKeepAsides(key, aside.filter((one) => one.on !== on));
          return { status: 200, body: { ok: true } };
      }
    },
  },
  {
    // A Send with Start after: the waits are kept first, then it is held, as the server would.
    method: "POST",
    path: "/api/send",
    answer(call) {
      const { body } = call;
      const asked = isRecord(body) ? body : {};
      const after = Array.isArray(asked.after) ? asked.after.filter((one): one is string => typeof one === "string") : [];
      const key = typeof asked.ticket === "string" ? asked.ticket : "";
      const ticket = backlog().find((one) => one.key === key);
      // No waits: a Send as before (the skill line's samples, then Home's).
      if (after.length === 0 || ticket === undefined) {
        const next = SKILL_LINE_SAMPLES.find((route) => route.method === "POST" && route.path === "/api/send");
        return next ? next.answer(call) : { status: 404, body: null };
      }
      if (after.includes(key)) return { status: 400, body: { error: "itself" } };
      if (after.length > 20) return { status: 400, body: { error: "name at most 20 of the team's tickets to start after" } };
      const all = rows();
      for (const on of after) {
        const loop = chainOf(on, all).find((path) => path[path.length - 1] === key);
        if (loop !== undefined) return { status: 409, body: { error: `circle: ${[key, ...loop].join(" → ")}` } };
      }
      const titleOf = (on: string) => all.find((one) => one.key === on)?.title ?? backlog().find((one) => one.key === on)?.title ?? on;
      sampleKeepWaits(
        key,
        after.map((on) => ({ on, title: titleOf(on), where: "autopilot", by: "sample-approver", at: Date.now() })),
      );
      sentWithWaits.set(key, { title: ticket.title, repo: ticket.repo });
      return { status: 200, body: { ok: true, waits: after } };
    },
  },
];
