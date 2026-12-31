/**
 * Made-up answers for "Let Autopilot decide", in the control function's shapes (batches.ts and
 * web/queue on the server). Every ticket and person here is invented.
 *
 * Five tickets sent together: ENG-971 adds a billing address to the account API, and needs the
 * table ENG-960 adds (in flight already, ready to merge); ENG-972 (web) and ENG-973 (mobile) call
 * the endpoint ENG-971 adds; ENG-974 changes the billing page ENG-972 changes; ENG-975, a crash fix,
 * needs nothing and starts at once.
 *
 * `?sample=auto-working`: Autopilot is working out their order. `?sample=auto-ordered`: the order
 * is known. `?sample=auto-ticket`: the same, with a wait a person added on ENG-973 (its page shows
 * both). `?sample=auto-failed`: the order could not be worked out, and none has started. Those
 * cases keep the rest of the Queue to a few tickets, each with every ticket it names, so the five
 * read at a glance. In any other case, a send with Let Autopilot decide is worked out for 30
 * seconds, then ordered.
 */
import type { HeldBlocker, QueueOrdering, QueueTicket, QueueWait, RepoKey, TicketRow } from "../api/types";
import { ago, backlog, pullUrl, sampleStartedAnyway, ticketUrl } from "./home";
import { QUEUE_SAMPLES, sampleQueue } from "./queue";
import type { SampleCall, SampleRoute } from "./registry";

const MINUTE = 60_000;
/** How long the sample takes to work out an order sent from the sheet: the real task takes a couple of minutes. */
const WORK_MS = 30_000;

interface Made {
  key: string;
  title: string;
  repo: RepoKey | null;
}

/** In flight already: the table the endpoint needs, its pull request ready to merge. */
const EARLIER = { key: "ENG-960", title: "Store a billing address for each account", repo: "backend" as RepoKey, pull: 40 };

/** The five sent together, as Tickets lists them (home.ts's backlog). */
export const SENT_TOGETHER: readonly Made[] = [
  { key: "ENG-971", title: "Add a billing address to the account API", repo: "backend" },
  { key: "ENG-972", title: "Edit the billing address on the web", repo: "web" },
  { key: "ENG-973", title: "Edit the billing address in the mobile app", repo: "mobile" },
  { key: "ENG-974", title: "Show the plan's price on the billing page", repo: "web" },
  { key: "ENG-975", title: "Fix the crash when a photo upload is cancelled", repo: "mobile" },
];

/**
 * What the short task finds, strongest first as it reads them (links in Linear, a ticket that names
 * another, then the code each would change): which must wait for which, and why in a few words.
 */
const FOUND: Readonly<Record<string, readonly { on: string; why: string }[]>> = {
  "ENG-971": [{ on: EARLIER.key, why: `Needs ${EARLIER.key}'s new table` }],
  "ENG-972": [{ on: "ENG-971", why: "Calls ENG-971's new endpoint" }],
  "ENG-973": [{ on: "ENG-971", why: "Calls ENG-971's new endpoint" }],
  "ENG-974": [{ on: "ENG-972", why: "Both change the billing page" }],
};

/** In a case of its own, the rest of the Queue is these few, with every ticket they name: a ticket held behind another, and a run going. */
const KEEP = ["ENG-902", "ENG-930", "ENG-906"];

interface Batch {
  id: string;
  keys: string[];
  by: string;
  sentAt: number;
  state: "sending" | "working" | "ordered" | "failed" | "together";
  /** Working: it turns ordered after WORK_MS (a send or a Try again here, not a case's fixed picture). */
  moves: boolean;
  why?: string;
}

/** A send from the sheet, in no case of its own. */
let sent: Batch | null = null;
/** What was done in a case (Try again, Start them together), kept while the page is open. */
const acted = new Map<string, Partial<Batch>>();
/** Waits a person took off or added on the five, in any case. */
const removed = new Set<string>();
const added = new Map<string, { on: string; at: number }[]>();

const CASES = ["auto-working", "auto-ordered", "auto-ticket", "auto-failed"];
const isCase = (scenario: string | null): scenario is string => scenario !== null && CASES.includes(scenario);
const scenarioNow = () => (typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("sample"));

function caseBatch(scenario: string): Batch {
  const keys = SENT_TOGETHER.map((one) => one.key);
  const base = { id: "0a1b2c3d4e5f", keys, by: "sample-approver", moves: false };
  if (scenario === "auto-working") return { ...base, sentAt: Date.now() - 40_000, state: "working" };
  if (scenario === "auto-failed") return { ...base, sentAt: Date.now() - 3 * MINUTE, state: "failed", why: "it could not read the Mobile repository just now." };
  return { ...base, sentAt: Date.now() - 4 * MINUTE, state: "ordered" };
}

/** The batch the page shows now, if any: a case's, with what was done to it, or the one sent here. */
function batchOf(scenario: string | null): Batch | null {
  const batch = isCase(scenario) ? { ...caseBatch(scenario), ...acted.get(scenario) } : sent;
  if (batch === null) return null;
  if (batch.state === "working" && batch.moves && Date.now() - batch.sentAt > WORK_MS) return { ...batch, state: "ordered" };
  return batch;
}

/** One of the five, the one in flight, or any other ticket not sent yet (sent from the sheet, it starts once ordered). */
const made = (key: string): Made | undefined =>
  key === EARLIER.key ? EARLIER : (SENT_TOGETHER.find((one) => one.key === key) ?? backlog().find((one) => one.key === key));

/** What a ticket of the batch waits for once ordered: Autopilot's waits, less those taken off, and a person's. */
function waitsOf(key: string, batch: Batch, scenario: string | null): QueueWait[] {
  const orderedAt = new Date(batch.sentAt + 2 * MINUTE).toISOString();
  const found: QueueWait[] = (FOUND[key] ?? [])
    .filter((one) => (batch.keys.includes(one.on) || one.on === EARLIER.key) && !removed.has(`${key}>${one.on}`))
    .map((one) => ({ key: one.on, from: { where: "ordered", why: one.why, at: orderedAt } }));
  // On ENG-973's page, a person has also made it wait for the web one: told apart from Autopilot's.
  const person = [...(scenario === "auto-ticket" && key === "ENG-973" ? [{ on: "ENG-972", at: Date.now() - MINUTE }] : []), ...(added.get(key) ?? [])]
    .filter((one) => !removed.has(`${key}>${one.on}`) && !found.some((wait) => wait.key === one.on))
    .map((one): QueueWait => ({ key: one.on, from: { where: "autopilot", by: "sample-approver", at: new Date(one.at).toISOString() } }));
  return [...found, ...person];
}

/** Whether a ticket of the batch is held once ordered: a wait on one not merged, and not started anyway. */
const heldOnce = (key: string, batch: Batch, scenario: string | null) => !sampleStartedAnyway.has(key) && waitsOf(key, batch, scenario).length > 0;

const listed = (keys: readonly string[]) => (keys.length <= 1 ? (keys[0] ?? "") : `${keys.slice(0, -1).join(", ")} and ${keys[keys.length - 1]}`);

/** While its order is not known: being worked out, or it could not be. */
const unordered = (batch: Batch) => batch.state === "sending" || batch.state === "working" || batch.state === "failed";

function boxesOf(batch: Batch, scenario: string | null): QueueTicket[] {
  const earlier: QueueTicket = {
    key: EARLIER.key,
    title: EARLIER.title,
    url: ticketUrl(EARLIER.key),
    repo: EARLIER.repo,
    stands: "ready",
    detail: `api #${EARLIER.pull}`,
    after: [],
    setAside: [],
    canChange: false,
    circle: false,
  };
  const five = batch.keys.flatMap((key): QueueTicket[] => {
    const one = made(key);
    if (one === undefined) return [];
    const base = { key, title: one.title, url: ticketUrl(key), repo: one.repo, after: [] as QueueWait[], setAside: [], canChange: false, circle: false };
    if (sampleStartedAnyway.has(key)) return [{ ...base, stands: "working", detail: "Starting" }];
    if (batch.state === "sending" || batch.state === "working") return [{ ...base, stands: "ordering", detail: "Being ordered" }];
    if (batch.state === "failed") return [{ ...base, stands: "held", detail: "Not started" }];
    if (batch.state === "together" || !heldOnce(key, batch, scenario)) return [{ ...base, stands: "working", detail: batch.state === "together" ? "Starting" : "Implementing" }];
    const after = waitsOf(key, batch, scenario);
    return [{ ...base, stands: "held", detail: `Waits for ${listed(after.map((wait) => wait.key))}`, after, canChange: true }];
  });
  return [earlier, ...five];
}

function orderingOf(batch: Batch, boxes: readonly QueueTicket[]): QueueOrdering[] {
  if (batch.state === "together") return [];
  const five = boxes.filter((box) => batch.keys.includes(box.key));
  const live = unordered(batch) ? batch.keys.filter((key) => !sampleStartedAnyway.has(key)) : batch.keys;
  if (live.length === 0) return [];
  const waiting = five.filter((box) => box.stands === "held").length;
  if (batch.state === "ordered" && waiting === 0) return [];
  return [
    {
      id: batch.id,
      keys: live,
      state: batch.state === "sending" ? "working" : batch.state,
      by: batch.by,
      sentAt: new Date(batch.sentAt).toISOString(),
      ...(batch.state === "ordered" ? { started: five.length - waiting, waiting } : {}),
      ...(batch.why !== undefined ? { why: batch.why } : {}),
      canAct: true,
    },
  ];
}

/** The rest of the Queue in a case of its own: the few kept, and every ticket one of them names, so each line has both its ends. */
function kept(): QueueTicket[] {
  const all = sampleQueue(null);
  const byKey = new Map(all.map((box) => [box.key, box]));
  const keys = new Set(KEEP.filter((key) => byKey.has(key)));
  for (let grew = true; grew; ) {
    grew = false;
    for (const key of [...keys]) {
      for (const wait of byKey.get(key)?.after ?? []) {
        if (!keys.has(wait.key) && byKey.has(wait.key)) {
          keys.add(wait.key);
          grew = true;
        }
      }
    }
  }
  return all.filter((box) => keys.has(box.key));
}

/**
 * The five and the one in flight they need, as Home's tickets: held while their order is worked
 * out or could not be, then each as it stands once it is known, a held one with its waits, each
 * saying where it came from (home.ts).
 */
export function sampleAutoRows(): TicketRow[] {
  const scenario = scenarioNow();
  const batch = batchOf(scenario);
  if (batch === null) return [];
  const since = ago(Date.now() - batch.sentAt);
  const rows: TicketRow[] = [
    {
      key: EARLIER.key,
      title: EARLIER.title,
      url: ticketUrl(EARLIER.key),
      repo: EARLIER.repo,
      status: "needs_you",
      updatedAt: ago(20 * MINUTE),
      actor: "agent",
      pull: { repo: EARLIER.repo, number: EARLIER.pull, url: pullUrl(EARLIER.repo, EARLIER.pull), state: "open" },
    },
  ];
  for (const key of batch.keys) {
    const one = made(key);
    if (one === undefined) continue;
    const base = { key, title: one.title, url: ticketUrl(key), repo: one.repo, updatedAt: since, actor: "agent" as const, pull: null };
    if (unordered(batch) && !sampleStartedAnyway.has(key)) {
      rows.push({ ...base, status: "queued", held: { blockers: [], circle: null, turn: null, since, ordering: batch.state === "failed" ? "failed" : "working" } });
      continue;
    }
    if (batch.state === "together" || !heldOnce(key, batch, scenario)) {
      rows.push({ ...base, status: "agent_working" });
      continue;
    }
    const blockers: HeldBlocker[] = waitsOf(key, batch, scenario).map((wait) => ({
      key: wait.key,
      title: made(wait.key)?.title ?? wait.key,
      url: ticketUrl(wait.key),
      waits: "merge",
      from: wait.from,
    }));
    rows.push({ ...base, status: "queued", held: { blockers, circle: null, turn: null, since } });
  }
  return rows;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The Queue's own answer for a route, when the batch has nothing to say. */
const next = (method: string, path: string, call: SampleCall) => {
  const route = QUEUE_SAMPLES.find((one) => one.method === method && one.path === path);
  return route ? route.answer(call) : { status: 404, body: null };
};

/** Changes a case's batch, or the one sent here. */
function change(scenario: string | null, to: Partial<Batch>): void {
  if (isCase(scenario)) acted.set(scenario, { ...acted.get(scenario), ...to });
  else if (sent !== null) sent = { ...sent, ...to };
}

/** Before the Queue's own (server.ts): they hand on whatever is not the batch's. */
export const QUEUE_AUTO_SAMPLES: readonly SampleRoute[] = [
  {
    method: "GET",
    path: "/api/queue",
    async answer(call) {
      const batch = batchOf(call.scenario);
      if (batch === null) return next("GET", "/api/queue", call);
      const theirs = new Set([...batch.keys, EARLIER.key]);
      const others = isCase(call.scenario) ? kept() : sampleQueue(call.scenario).filter((box) => !theirs.has(box.key));
      const boxes = boxesOf(batch, call.scenario);
      const orderings = orderingOf(batch, boxes);
      return { status: 200, body: { tickets: [...boxes, ...others], ...(orderings.length > 0 ? { orderings } : {}), generatedAt: new Date().toISOString() } };
    },
  },
  {
    // A batch for the tickets about to be sent with Let Autopilot decide.
    method: "POST",
    path: "/api/queue/batches",
    answer({ body, scenario }) {
      const keys = isRecord(body) && Array.isArray(body.tickets) ? body.tickets.filter((one): one is string => typeof one === "string") : [];
      if (keys.length < 2 || keys.length > 20) return { status: 400, body: { error: "name 2 to 20 of the team's tickets, each once" } };
      const batch: Batch = { id: Date.now().toString(16).padStart(12, "0").slice(-12), keys: [], by: "sample-approver", sentAt: Date.now(), state: "sending", moves: true };
      if (isCase(scenario)) acted.set(scenario, { ...batch });
      else sent = batch;
      return { status: 200, body: { id: batch.id } };
    },
  },
  {
    // One ticket sent into the batch: held for it, as each Send of the sheet names it.
    method: "POST",
    path: "/api/send",
    answer(call) {
      const asked = isRecord(call.body) ? call.body : {};
      const batch = batchOf(call.scenario);
      if (typeof asked.batch !== "string") return next("POST", "/api/send", call);
      if (batch === null || batch.id !== asked.batch) return { status: 404, body: { error: "no such batch" } };
      if (call.scenario === "paused") return { status: 409, body: { error: "Autopilot is paused" } };
      const key = typeof asked.ticket === "string" ? asked.ticket : "";
      if (made(key) === undefined) return { status: 404, body: { error: "no such ticket" } };
      change(call.scenario, { keys: [...batch.keys.filter((one) => one !== key), key] });
      return { status: 200, body: { ok: true, batch: batch.id } };
    },
  },
  {
    method: "POST",
    path: "/api/queue/batches/:id",
    answer({ body, scenario, params }) {
      const batch = batchOf(scenario);
      if (batch === null || batch.id !== params.id) return { status: 404, body: { error: "no such batch" } };
      const act = isRecord(body) ? body.act : null;
      if (act === "sent") {
        if (batch.state === "sending") change(scenario, { state: "working", sentAt: Date.now(), moves: true });
      } else if (act === "together") {
        if (batch.state === "ordered" || batch.state === "together") return { status: 409, body: { error: "ordered" } };
        change(scenario, { state: "together" });
      } else if (act === "again") {
        if (batch.state !== "failed") return { status: 409, body: { error: "not failed" } };
        change(scenario, { state: "working", sentAt: Date.now(), moves: true, why: undefined });
      } else return { status: 400, body: { error: "say sent, again or together" } };
      return { status: 200, body: { ok: true } };
    },
  },
  {
    // A wait taken off, or added, on one of the five: as on any held ticket.
    method: "POST",
    path: "/api/features/:key/waits",
    answer(call) {
      const key = call.params.key ?? "";
      const batch = batchOf(call.scenario);
      if (batch === null || !batch.keys.includes(key)) return next("POST", "/api/features/:key/waits", call);
      if (unordered(batch)) return { status: 409, body: { error: "being ordered" } };
      if (batch.state !== "ordered" || !heldOnce(key, batch, call.scenario)) return { status: 409, body: { error: "not waiting" } };
      const asked = isRecord(call.body) ? call.body : {};
      if (typeof asked.remove === "string") {
        removed.add(`${key}>${asked.remove}`);
        return { status: 200, body: { ok: true, ...(heldOnce(key, batch, call.scenario) ? {} : { letGo: true }) } };
      }
      if (typeof asked.add === "string") {
        if (asked.add === key) return { status: 400, body: { error: "itself" } };
        removed.delete(`${key}>${asked.add}`);
        added.set(key, [...(added.get(key) ?? []), { on: asked.add, at: Date.now() }]);
        return { status: 200, body: { ok: true } };
      }
      return { status: 400, body: { error: "say add or remove" } };
    },
  },
];
