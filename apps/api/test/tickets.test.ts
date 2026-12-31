import { describe, expect, it } from "vitest";
import {
  signSession,
  verifyTaskToken,
  type CreatedTickets,
  type DraftFields,
  type DraftInput,
  type DraftState,
  type LinearUsage,
  type SessionClaims,
  type TicketDraft,
  type TicketView,
} from "@autopilot/core";
import { createHash } from "node:crypto";
import type { LinearTicket, NewTicket, TicketCount } from "@autopilot/connectors/linear-write";
import type { ObjectStorePort } from "../src/ports";
import type { DraftObjects, TicketsPort } from "../src/web/tickets/port";
import { DRAFT_BUSY, type DraftRecord } from "../src/web/tickets/record";
import { SAVED_OTHERWISE, TICKET_CLOSED, TICKET_GONE, TOO_OLD, ticketId } from "../src/web/tickets/save";
import { BASE, ISSUE, NOW, RUN_KEY, checkedKey, http, httpEvent, noted, setup, taggedObjects, taskArn, teamPortWith, type World } from "./world";
import { PEOPLE_KEY } from "../src/web/team/people";
import { TEST_REPOS } from "../../../packages/core/test/repositories";

/**
 * New task, the Fix flow and the Send sheet, through the function's own door: the draft task
 * is started and answered as a worker would call, and Linear and the bucket are stand-ins
 * that keep what they were asked to do.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };

const DRAFT_ID = "0123456789ab";
const NEXT_ID = "0123456789ac";
/** The server's salt for the ready draft. */
const SALT = "5a175a175a175a175a175a175a175a17";
const MINUTE = 60_000;

const sessionFor = (change: Partial<SessionClaims> = {}) =>
  signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600, ...change }, RUN_KEY);

const asApp = (method: string, path: string, body: unknown = undefined) =>
  httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
    origin: ORIGIN,
    authorization: `Bearer ${sessionFor()}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  });

/** As another signed-in account, or the same one under another login. */
const asSomeone = (change: Partial<SessionClaims>, method: string, path: string, body: unknown = undefined) =>
  httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
    origin: ORIGIN,
    authorization: `Bearer ${sessionFor(change)}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  });

const asTask = (path: string, token: string, body: unknown = undefined) =>
  httpEvent("POST", path, body === undefined ? "" : JSON.stringify(body), {
    authorization: `Bearer ${token}`,
  });

const bodyOf = <T = unknown>(response: { body: string }) => JSON.parse(response.body) as T;

// --- stand-ins ---------------------------------------------------------------------------

/**
 * The bucket, as S3 keeps it: an object's ETag is the hash of what it holds, and a conditional
 * write that does not hold writes nothing (412, or 404 for If-Match with nothing at the key),
 * which ObjectStore gives as null.
 */
function memoryObjects() {
  const saved = new Map<string, unknown>();
  /** `failPut`: the write that fails once, counted from 1 from now. */
  const state: { failing: Error | null; failPut: number | null; puts: number } = { failing: null, failPut: null, puts: 0 };
  /** Conditional writes, as they were asked for, and whether S3 wrote them. */
  const conditional: { key: string; condition: string; written: boolean }[] = [];
  const hooks: {
    /** Runs after each tagged read, as if another request did something at that moment. */
    afterGet?: (key: string) => Promise<void> | void;
    /** Runs before each conditional write. */
    beforePut?: (key: string) => Promise<void> | void;
    /**
     * Two requests at once: the first conditional write waits until a second is asked for
     * too, so that both have read the object before either writes it.
     */
    together?: boolean;
  } = {};
  let waiting: (() => void) | null = null;
  const meet = async () => {
    if (waiting === null) return new Promise<void>((resolve) => (waiting = resolve));
    hooks.together = false;
    waiting();
  };
  const etagOf = (value: unknown) => `"${createHash("md5").update(JSON.stringify(value)).digest("hex")}"`;
  const write = (key: string, value: unknown) => {
    state.puts += 1;
    if (state.failPut !== null && --state.failPut === 0) {
      state.failPut = null;
      throw new Error("S3 did not answer");
    }
    saved.set(checkedKey(key), structuredClone(value));
  };
  const objects: ObjectStorePort & DraftObjects = {
    getJson: async (key) => {
      checkedKey(key);
      if (state.failing) throw state.failing;
      return structuredClone(saved.get(key) ?? null);
    },
    putJson: async (key, value) => {
      checkedKey(key);
      if (state.failing) throw state.failing;
      write(key, value);
    },
    getJsonTagged: async (key) => {
      checkedKey(key);
      if (state.failing) throw state.failing;
      const found = saved.has(key) ? { value: structuredClone(saved.get(key)), etag: etagOf(saved.get(key)) } : null;
      await hooks.afterGet?.(key);
      return found;
    },
    putJsonIf: async (key, value, condition) => {
      checkedKey(key);
      if (state.failing) throw state.failing;
      if (hooks.together) await meet();
      await hooks.beforePut?.(key);
      const holds =
        "ifMatch" in condition ? saved.has(key) && etagOf(saved.get(key)) === condition.ifMatch : !saved.has(key);
      conditional.push({
        key,
        condition: "ifMatch" in condition ? "if-match" : "if-none-match *",
        written: holds,
      });
      if (!holds) return null;
      write(key, value);
      return etagOf(value);
    },
    uploadUrl: async () => {
      throw new Error("a draft uploads nothing");
    },
    downloadUrl: async () => {
      throw new Error("a draft downloads nothing");
    },
  };
  return { objects, saved, state, conditional, hooks };
}

interface LinearWorld {
  tickets: Record<string, LinearTicket>;
  teamId: string | null;
  labelId: string | null;
  count: TicketCount;
  /** Every call fails. */
  error?: Error;
  /** The nth ticket made, counted from 1, fails once. */
  failCreate?: number;
  /** The nth label added, counted from 1, fails once. */
  failLabel?: number;
  /** The label that fails goes on all the same: Linear's answer was lost on the way. */
  labelLands?: boolean;
  /**
   * Two saves at once: the first ticket asked for waits until a second is asked for too, so
   * that both saves are sure to reach Linear for the same ticket.
   */
  together?: boolean;
  /** The tickets Linear made, as they were asked for. */
  created: NewTicket[];
  /** Tickets refused because Linear had one under the id already. */
  refused: number;
  updated: { id: string; title: string; description: string }[];
  labelled: { id: string; labelId: string }[];
  asked: string[];
}

const ticketOf = (change: Partial<LinearTicket> = {}): LinearTicket => ({
  id: "issue-uuid-310",
  identifier: "ENG-310",
  title: "Add a refund page",
  description: "Show the refund form.",
  url: "https://linear.app/acme/issue/ENG-310/add-a-refund-page",
  teamKey: "ENG",
  stateType: "backlog",
  labels: [],
  children: 0,
  trashed: false,
  archived: false,
  ...change,
});

function linearWorld(change: Partial<LinearWorld> = {}): LinearWorld {
  return {
    tickets: { "ENG-310": ticketOf() },
    teamId: "team-uuid",
    labelId: "label-autopilot",
    count: { used: 173, more: false, viewer: "Sample Owner" },
    created: [],
    refused: 0,
    updated: [],
    labelled: [],
    asked: [],
    ...change,
  };
}

function ticketsPort(lw: LinearWorld, drafts: DraftObjects | null): TicketsPort {
  const check = (what: string) => {
    lw.asked.push(what);
    if (lw.error) throw lw.error;
  };
  let labels = 0;
  // The first caller waits for the second; after that, nobody waits.
  let waiting: (() => void) | null = null;
  let met = false;
  const meet = async () => {
    if (met) return;
    if (waiting === null) return new Promise<void>((resolve) => (waiting = resolve));
    met = true;
    waiting();
  };
  return {
    linear: async () => ({
      ticket: async (key) => {
        check(`ticket ${key}`);
        const found = lw.tickets[key] ?? Object.values(lw.tickets).find((ticket) => ticket.id === key);
        return structuredClone(found ?? null);
      },
      teamId: async (key) => {
        check(`team ${key}`);
        return lw.teamId;
      },
      labelId: async (team, name) => {
        check(`label ${team} ${name}`);
        return lw.labelId;
      },
      // As Linear does it: one ticket for an id. A second ticket under it is refused.
      create: async (ticket) => {
        check("create");
        if (lw.together) await meet();
        if (lw.failCreate === lw.created.length + 1) {
          lw.failCreate = undefined;
          throw new Error("Linear answered 503: Unavailable");
        }
        if (ticket.id && Object.values(lw.tickets).some((known) => known.id === ticket.id)) {
          lw.refused += 1;
          throw new Error("Linear: Entity already exists");
        }
        lw.created.push(structuredClone(ticket));
        const number = 900 + lw.created.length;
        const made = ticketOf({
          id: ticket.id ?? `issue-uuid-${number}`,
          identifier: `ENG-${number}`,
          title: ticket.title,
          description: ticket.description,
          url: `https://linear.app/acme/issue/ENG-${number}/x`,
        });
        lw.tickets[made.identifier] = made;
        return { id: made.id, identifier: made.identifier, url: made.url };
      },
      update: async (id, change) => {
        check("update");
        lw.updated.push({ id, ...change });
      },
      addLabel: async (id, labelId) => {
        check("add label");
        labels += 1;
        const fails = lw.failLabel === labels;
        if (fails) lw.failLabel = undefined;
        if (fails && !lw.labelLands) throw new Error("Linear answered 503: Unavailable");
        lw.labelled.push({ id, labelId });
        const ticket = Object.values(lw.tickets).find((known) => known.id === id);
        if (ticket && !ticket.labels.includes("autopilot")) ticket.labels.push("autopilot");
        if (fails) throw new Error("Linear: the request timed out");
      },
      ticketCount: async () => {
        check("count");
        return structuredClone(lw.count);
      },
    }),
    drafts,
  };
}

function ready(change: Partial<World> = {}, lw: LinearWorld = linearWorld()) {
  const world = setup({ web: WEB_ON, person: null, ...change });
  const store = memoryObjects();
  world.deps.ui.objects = store.objects;
  world.deps.ui.tickets = ticketsPort(lw, store.objects);
  return { ...world, ...store, lw };
}

/** A draft asked for as the page asks: under an id it made. */
const asking = (change: Record<string, unknown> = {}) => ({
  draftId: DRAFT_ID,
  text: "A missing order gives a 500.",
  repos: [],
  ...change,
});

const recordIn = (saved: Map<string, unknown>, id = DRAFT_ID) => saved.get(`drafts/${id}.json`) as DraftRecord;

// --- a draft that is ready ---------------------------------------------------------------

const LONG =
  "When a user opens an order that no longer exists, the API answers 500. It should answer 404 " +
  "with a clear message, and the app should show its class-not-found state instead of a crash.";

const FIELDS: DraftFields = {
  title: "Return 404 for a missing class",
  description: LONG,
  repos: [
    { repo: "backend", reason: "the order handler returns the 500" },
    { repo: "mobile", reason: "the order screen needs the not-found state" },
  ],
  doneWhen: ["A missing class id answers 404, not 500", "The app shows the not-found state"],
  figmaUrl: null,
};

function readyRecord(change: Partial<DraftRecord> = {}, draft: Partial<TicketDraft> = {}): DraftRecord {
  return {
    v: 1,
    id: DRAFT_ID,
    state: "ready",
    by: "octo-cat",
    salt: SALT,
    startedAt: NOW - 2 * MINUTE,
    endedAt: NOW - MINUTE,
    request: {
      text: "A missing order gives a 500.",
      figmaUrl: null,
      repos: ["backend", "mobile", "web"],
      picked: false,
      ticket: null,
    },
    draft: { ...FIELDS, readiness: "ready", reason: "Has acceptance criteria", gaps: [], ...draft },
    ...change,
  };
}

const save = (change: Record<string, unknown> = {}, fields: Partial<DraftFields> = {}) => ({
  draftId: DRAFT_ID,
  start: false,
  draft: { ...FIELDS, ...fields },
  ...change,
});

// --- tests -------------------------------------------------------------------------------

describe("drafting a ticket", () => {
  it("starts one draft task that may read every repository when the person picked none", async () => {
    const { deps, launches, saved } = ready();
    const response = await http(asApp("POST", "/api/drafts", asking()), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf(response)).toEqual({ draftId: DRAFT_ID });

    expect(launches).toHaveLength(1);
    const env = launches[0]!.environment;
    expect(launches[0]).toMatchObject({ task: "draft" });
    expect(env.AUTOPILOT_TASK_KIND).toBe("draft");
    expect(env.AUTOPILOT_RUN_ID).toBe(DRAFT_ID);
    expect(env.AUTOPILOT_CONTROL_URL).toBe(BASE);
    expect(env.AUTOPILOT_DEADLINE_MINUTES).toBe("10");
    expect(verifyTaskToken(env.AUTOPILOT_RUN_TOKEN, RUN_KEY, NOW / 1000)).toMatchObject({
      kind: "draft",
      runId: DRAFT_ID,
      repos: ["acme/api", "acme/app", "acme/site"],
    });

    expect(recordIn(saved)).toEqual({
      v: 1,
      id: DRAFT_ID,
      state: "drafting",
      by: "octo-cat",
      byId: ADMIN.id,
      salt: expect.stringMatching(/^[0-9a-f]{32}$/),
      startedAt: NOW,
      request: {
        text: "A missing order gives a 500.",
        figmaUrl: null,
        repos: ["backend", "mobile", "web"],
        picked: false,
        ticket: null,
      },
      taskArn: taskArn(1),
    });
    expect(noted(deps).at(-1)).toBe(`POST /api/drafts | octo-cat started draft ${DRAFT_ID}`);
  });

  it("starts nothing more when the same request comes again: the draft that is there answers", async () => {
    const { deps, launches, saved } = ready();
    const first = await http(asApp("POST", "/api/drafts", asking()), deps);
    const kept = recordIn(saved);
    const again = await http(asApp("POST", "/api/drafts", asking()), deps);
    expect(again.statusCode).toBe(200);
    expect(bodyOf(again)).toEqual(bodyOf(first));
    expect(launches).toHaveLength(1);
    expect(recordIn(saved)).toEqual(kept);

    // Two at the same moment: ECS keeps one task for the draft's client token.
    const both = ready();
    const answers = await Promise.all([
      http(asApp("POST", "/api/drafts", asking({ draftId: NEXT_ID })), both.deps),
      http(asApp("POST", "/api/drafts", asking({ draftId: NEXT_ID })), both.deps),
    ]);
    expect(answers.map((answer) => answer.statusCode)).toEqual([200, 200]);
    expect(both.launches).toHaveLength(1);
    expect(recordIn(both.saved, NEXT_ID).taskArn).toBe(taskArn(1));
  });

  it("keeps one draft and asks for one task when two requests make it at the same moment", async () => {
    const { deps, launches, saved, hooks, conditional } = ready();
    // Both find no draft, and both write one: the bucket keeps the first, and refuses the other.
    hooks.together = true;
    const answers = await Promise.all([
      http(asApp("POST", "/api/drafts", asking()), deps),
      http(asApp("POST", "/api/drafts", asking()), deps),
    ]);
    expect(answers.map((answer) => [answer.statusCode, bodyOf(answer)])).toEqual([
      [200, { draftId: DRAFT_ID }],
      [200, { draftId: DRAFT_ID }],
    ]);
    const made = conditional.filter((write) => write.condition === "if-none-match *");
    expect(made.map((write) => write.written).sort()).toEqual([false, true]);
    // The request refused follows the draft: it asks ECS for nothing.
    expect(launches).toHaveLength(1);
    expect(recordIn(saved)).toMatchObject({ state: "drafting", by: "octo-cat", taskArn: taskArn(1) });
    expect(noted(deps).filter((line) => line.includes("started draft"))).toHaveLength(1);
  });

  it("asks ECS for nothing for a draft whose first request is still counting the agent slots", async () => {
    const { deps, launches, saved } = ready({ running: 2 });
    // The first request counts the running tasks, and waits there until the second has its answer.
    const count = deps.launcher.countRunning;
    let counting!: () => void;
    let release!: () => void;
    const isCounting = new Promise<void>((resolve) => (counting = resolve));
    const counted = new Promise<void>((resolve) => (release = resolve));
    deps.launcher.countRunning = async () => {
      counting();
      await counted;
      return await count();
    };
    const first = http(asApp("POST", "/api/drafts", asking()), deps);
    await isCounting;
    expect(recordIn(saved)).toMatchObject({ state: "drafting", launching: true });
    // The same draft asked for again meanwhile: a double click, or a second tab.
    const second = await http(asApp("POST", "/api/drafts", asking()), deps);
    expect(second.statusCode).toBe(200);
    expect(bodyOf(second)).toEqual({ draftId: DRAFT_ID });
    release();
    const one = await first;
    expect(one.statusCode).toBe(409);
    expect(bodyOf(one)).toEqual({ error: "every agent slot is in use", running: 2, limit: 2 });
    // Every slot was in use: no task, from either request.
    expect(launches).toEqual([]);
    const record = recordIn(saved);
    expect(record).toMatchObject({ state: "failed", unstarted: true });
    expect(record.launching).toBeUndefined();
  });

  it("refuses a draft id that somebody else asked under", async () => {
    const { deps, launches, saved } = ready();
    saved.set(`drafts/${DRAFT_ID}.json`, readyRecord({ by: "someone-else" }));
    const response = await http(asApp("POST", "/api/drafts", asking()), deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "that draft is somebody else's" });
    expect(launches).toEqual([]);
  });

  it("starts its person's unstarted draft by their GitHub account after they renamed it, and nobody else's under the old name", async () => {
    // Two admins, so both are let in: even an admin starts no draft that is not theirs.
    const { deps, launches, saved, world } = ready({ running: 2, web: { state: "on", config: { origin: ORIGIN, adminIds: [ADMIN.id, 5151] } } });
    expect((await http(asApp("POST", "/api/drafts", asking()), deps)).statusCode).toBe(409);
    expect(recordIn(saved)).toMatchObject({ by: "octo-cat", byId: ADMIN.id, state: "failed", unstarted: true });
    world.running = 1;
    // Another account that took the name the draft was asked under: not theirs.
    const other = await http(asSomeone({ id: 5151, login: "octo-cat" }, "POST", "/api/drafts", asking()), deps);
    expect(other.statusCode).toBe(409);
    expect(bodyOf(other)).toEqual({ error: "that draft is somebody else's" });
    expect(launches).toEqual([]);
    // The same account under its new name: theirs, and it starts.
    const renamed = await http(asSomeone({ login: "octo-cat-renamed" }, "POST", "/api/drafts", asking()), deps);
    expect(renamed.statusCode).toBe(200);
    expect(launches).toHaveLength(1);
    expect(recordIn(saved)).toMatchObject({ state: "drafting", by: "octo-cat", byId: ADMIN.id, taskArn: taskArn(1) });
  });

  it("goes by login for a draft kept before the account's id was, as the other doors do", async () => {
    const { deps, launches, saved, world } = ready({ running: 2 });
    expect((await http(asApp("POST", "/api/drafts", asking()), deps)).statusCode).toBe(409);
    const { byId: _byId, ...older } = recordIn(saved);
    saved.set(`drafts/${DRAFT_ID}.json`, { ...older, by: "Octo-Cat" });
    world.running = 1;
    const started = await http(asApp("POST", "/api/drafts", asking()), deps);
    expect(started.statusCode).toBe(200);
    expect(launches).toHaveLength(1);
  });

  it("leaves the draft open when it cannot tell whether ECS started the task, and asks again under the same token", async () => {
    const { deps, launches, saved } = ready();
    // ECS starts the task, and its answer is lost on the way.
    const launch = deps.launcher.launch;
    let lost = false;
    deps.launcher.launch = async (input) => {
      const arn = await launch(input);
      if (!lost) {
        lost = true;
        throw new Error("socket hang up");
      }
      return arn;
    };
    const first = await http(asApp("POST", "/api/drafts", asking()), deps);
    expect(first.statusCode).toBe(502);
    expect(bodyOf(first)).toEqual({ error: "upstream", connector: "AWS" });
    expect(recordIn(saved)).toMatchObject({ state: "drafting" });
    expect(recordIn(saved).taskArn).toBeUndefined();
    expect(bodyOf<DraftState>(await http(asApp("GET", `/api/drafts/${DRAFT_ID}`), deps))).toMatchObject({
      state: "drafting",
      error: null,
    });

    // The page sends the same request again: the same task, and its id is kept now.
    const again = await http(asApp("POST", "/api/drafts", asking()), deps);
    expect(again.statusCode).toBe(200);
    expect(launches).toHaveLength(1);
    expect(recordIn(saved).taskArn).toBe(taskArn(1));
    expect(noted(deps).at(-1)).toBe(`POST /api/drafts | octo-cat asked again for draft ${DRAFT_ID}`);
  });

  it("follows the draft asked for again while every agent slot is in use: its own task may hold one", async () => {
    const { deps, launches, saved, world } = ready();
    const launch = deps.launcher.launch;
    let lost = false;
    deps.launcher.launch = async (input) => {
      const arn = await launch(input);
      if (!lost) {
        lost = true;
        throw new Error("socket hang up");
      }
      return arn;
    };
    expect((await http(asApp("POST", "/api/drafts", asking()), deps)).statusCode).toBe(502);
    // The task the first ask started holds a slot, and the other slot is taken too.
    world.running = 2;
    const again = await http(asApp("POST", "/api/drafts", asking()), deps);
    expect(again.statusCode).toBe(200);
    expect(bodyOf(again)).toEqual({ draftId: DRAFT_ID });
    expect(launches).toHaveLength(1);
    expect(recordIn(saved)).toMatchObject({ state: "drafting", taskArn: taskArn(1) });
  });

  it("starts a draft afresh, under its id, when it never got a slot", async () => {
    const { deps, launches, saved, world } = ready({ running: 2 });
    expect((await http(asApp("POST", "/api/drafts", asking()), deps)).statusCode).toBe(409);
    // Still full: still nothing, and the page may keep asking under the same id.
    const still = await http(asApp("POST", "/api/drafts", asking()), deps);
    expect(still.statusCode).toBe(409);
    expect(bodyOf(still)).toEqual({ error: "every agent slot is in use", running: 2, limit: 2 });
    expect(launches).toEqual([]);
    expect(recordIn(saved)).toMatchObject({ state: "failed", unstarted: true });

    world.running = 1;
    const started = await http(asApp("POST", "/api/drafts", asking()), deps);
    expect(started.statusCode).toBe(200);
    expect(launches).toHaveLength(1);
    const record = recordIn(saved);
    expect(record).toMatchObject({ state: "drafting", taskArn: taskArn(1), startedAt: NOW });
    expect(record.unstarted).toBeUndefined();
    expect(record.error).toBeUndefined();
  });

  it("does not ask again for a task that may have run its course", async () => {
    const { deps, launches, saved } = ready();
    saved.set(`drafts/${DRAFT_ID}.json`, { ...readyRecord(), state: "drafting", draft: undefined, startedAt: NOW - 5 * MINUTE });
    const response = await http(asApp("POST", "/api/drafts", asking()), deps);
    expect(response.statusCode).toBe(200);
    expect(launches).toEqual([]);
  });

  it("reads only the repositories the person picked, and keeps the Figma link as text", async () => {
    const { deps, launches, saved } = ready();
    const figmaUrl = "https://www.figma.com/design/abc123/Orders?node-id=1-2";
    const response = await http(
      asApp("POST", "/api/drafts", asking({ text: "Add the empty state.", repos: ["web", "backend"], figmaUrl })),
      deps,
    );
    expect(response.statusCode).toBe(200);
    expect(verifyTaskToken(launches[0]!.environment.AUTOPILOT_RUN_TOKEN, RUN_KEY, NOW / 1000)).toMatchObject({
      repos: ["acme/api", "acme/site"],
    });
    expect(recordIn(saved).request).toMatchObject({ repos: ["backend", "web"], picked: true, figmaUrl });
  });

  it("starts from a ticket in Linear: the Fix flow", async () => {
    const { deps, saved, lw } = ready();
    const response = await http(asApp("POST", "/api/drafts", asking({ text: "", ticketKey: "ENG-310" })), deps);
    expect(response.statusCode).toBe(200);
    expect(lw.asked).toEqual(["ticket ENG-310"]);
    expect(recordIn(saved).request.ticket).toEqual({
      id: "issue-uuid-310",
      key: "ENG-310",
      title: "Add a refund page",
      description: "Show the refund form.",
      url: "https://linear.app/acme/issue/ENG-310/add-a-refund-page",
      stateType: "backlog",
      children: 0,
    });
    // The screen judges the draft as the backlog judges the ticket: with its state and children.
    const shown = bodyOf<DraftState>(await http(asApp("GET", `/api/drafts/${DRAFT_ID}`), deps));
    expect(shown.ticket).toEqual({
      key: "ENG-310",
      title: "Add a refund page",
      url: "https://linear.app/acme/issue/ENG-310/add-a-refund-page",
      stateType: "backlog",
      children: 0,
    });
    expect(shown.asked).toEqual({ text: "", figmaUrl: null, repos: ["backend", "mobile", "web"], picked: false });
  });

  it("keeps no credential the person pasted, in their words or in the ticket", async () => {
    const secret = `lin_api_${"d".repeat(32)}`;
    const token = `ghp_${"e".repeat(36)}`;
    const lw = linearWorld({
      tickets: { "ENG-310": ticketOf({ title: `Rotate ${token}`, description: `The key is ${secret}.` }) },
    });
    const { deps, saved, launches } = ready({}, lw);
    const response = await http(
      asApp(
        "POST",
        "/api/drafts",
        asking({
          text: `It fails with ${secret} set.`,
          ticketKey: "ENG-310",
          figmaUrl: `https://www.figma.com/design/abc123/Orders?token=${token}`,
        }),
      ),
      deps,
    );
    expect(response.statusCode).toBe(200);
    expect(recordIn(saved).request.figmaUrl).toBe("https://www.figma.com/design/abc123/Orders?token=[redacted]");
    const kept = JSON.stringify(recordIn(saved));
    expect(kept).not.toContain(secret);
    expect(kept).not.toContain(token);
    expect(recordIn(saved).request.text).toBe("It fails with [redacted] set.");
    expect(recordIn(saved).request.ticket).toMatchObject({ title: "Rotate [redacted]", description: "The key is [redacted]." });

    // The task is given what the bucket keeps, and nothing else.
    const input = await http(asTask("/runs/input", launches[0]!.environment.AUTOPILOT_RUN_TOKEN!), deps);
    expect(input.body).not.toContain(secret);
    expect(input.body).not.toContain(token);
  });

  it("starts nothing for a ticket that is gone, another team's, or closed", async () => {
    const lw = linearWorld({
      tickets: {
        "ENG-311": ticketOf({ identifier: "ENG-311", teamKey: "OPS" }),
        "ENG-312": ticketOf({ identifier: "ENG-312", stateType: "completed" }),
      },
    });
    const { deps, launches } = ready({}, lw);
    const ask = (ticketKey: string) => http(asApp("POST", "/api/drafts", asking({ text: "", ticketKey })), deps);
    expect((await ask("ENG-310")).statusCode).toBe(404);
    expect((await ask("ENG-311")).statusCode).toBe(404);
    const closed = await ask("ENG-312");
    expect(closed.statusCode).toBe(409);
    expect(bodyOf(closed)).toEqual({ error: "the ticket is closed" });
    lw.error = new Error("Linear answered 503: Unavailable");
    const down = await ask("ENG-310");
    expect(down.statusCode).toBe(502);
    expect(bodyOf(down)).toEqual({ error: "upstream", connector: "Linear" });
    expect(launches).toEqual([]);
  });

  it("refuses a request it cannot draft from", async () => {
    const { deps, launches } = ready();
    const refused = async (body: unknown) => {
      const response = await http(asApp("POST", "/api/drafts", body), deps);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      return bodyOf<{ error: string }>(response).error;
    };
    expect(await refused({ text: "Fix it", repos: [] })).toBe("name the draft by 12 lowercase hex digits");
    expect(await refused(asking({ draftId: "0123456789AB" }))).toBe("name the draft by 12 lowercase hex digits");
    expect(await refused(asking({ draftId: "../drafts/x" }))).toBe("name the draft by 12 lowercase hex digits");
    expect(await refused(asking({ text: "   " }))).toBe("say what you want done");
    expect(await refused(asking({ text: undefined }))).toBe("say what you want done");
    expect(await refused(asking({ text: "x".repeat(4_001) }))).toBe("say it in at most 4000 characters");
    expect(await refused(asking({ text: "Fix it", ticketKey: "OPS-1" }))).toBe("name one of the team's tickets");
    expect(await refused(asking({ text: "Fix it", figmaUrl: "https://example.com/design" }))).toBe(
      "a Figma link is an https address on figma.com",
    );
    expect(await refused(asking({ text: "Fix it", figmaUrl: "http://www.figma.com/design/a" }))).toBe(
      "a Figma link is an https address on figma.com",
    );
    expect(await refused(asking({ text: "Fix it", repos: ["iac"] }))).toBe("name each repository once, by its key");
    expect(await refused(asking({ text: "Fix it", repos: ["web", "web"] }))).toBe("name each repository once, by its key");
    expect(await refused(asking({ text: "Fix it", repos: undefined }))).toBe("name each repository once, by its key");
    expect(launches).toEqual([]);
  });

  it("says so when there is no bucket to keep the draft in", async () => {
    const { deps, launches } = ready();
    deps.ui.objects = null;
    deps.ui.tickets.drafts = null;
    const response = await http(asApp("POST", "/api/drafts", asking()), deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "Autopilot has no bucket to keep drafts in yet" });
    expect(launches).toEqual([]);
  });

  it("waits its turn: with every agent slot in use nothing starts, and the draft says why", async () => {
    const { deps, launches, saved } = ready({ running: 2 });
    const response = await http(asApp("POST", "/api/drafts", asking()), deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "every agent slot is in use", running: 2, limit: 2 });
    expect(launches).toEqual([]);
    expect(recordIn(saved)).toMatchObject({
      state: "failed",
      error: "Every agent slot was in use: 2 of 2.",
      unstarted: true,
    });
  });

  it("is not held back by pause: a draft changes nothing", async () => {
    const { deps, config, launches } = ready();
    config.saved.pause = { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() };
    expect((await http(asApp("POST", "/api/drafts", asking()), deps)).statusCode).toBe(200);
    expect(launches).toHaveLength(1);
  });

  it("says AWS could not be reached when ECS or the bucket fails", async () => {
    const ecs = ready({ launchError: new Error("ECS is down") });
    const response = await http(asApp("POST", "/api/drafts", asking()), ecs.deps);
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "AWS" });
    // Whether it started is not known, so the draft is not marked failed.
    expect(recordIn(ecs.saved)).toMatchObject({ state: "drafting" });
    expect(recordIn(ecs.saved).error).toBeUndefined();

    const s3 = ready();
    s3.state.failing = new Error("S3 is down");
    const kept = await http(asApp("POST", "/api/drafts", asking()), s3.deps);
    expect(kept.statusCode).toBe(502);
    expect(s3.launches).toEqual([]);
  });
});

describe("a draft, looked at", () => {
  const look = (deps: ReturnType<typeof ready>["deps"], id = DRAFT_ID) =>
    http(asApp("GET", `/api/drafts/${id}`), deps);

  it("is drafting while its task works, then ready with the draft", async () => {
    const { deps, saved } = ready();
    saved.set(`drafts/${DRAFT_ID}.json`, { ...readyRecord(), state: "drafting", draft: undefined, taskArn: taskArn(1) });
    const working = await look(deps);
    expect(working.statusCode).toBe(200);
    expect(bodyOf<DraftState>(working)).toEqual({
      draftId: DRAFT_ID,
      state: "drafting",
      draft: null,
      error: null,
      asked: { text: "A missing order gives a 500.", figmaUrl: null, repos: ["backend", "mobile", "web"], picked: false },
      ticket: null,
      created: null,
      savedFields: null,
      startedAt: new Date(NOW - 2 * MINUTE).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
    });
    saved.set(`drafts/${DRAFT_ID}.json`, readyRecord());
    const done = bodyOf<DraftState>(await look(deps));
    expect(done.state).toBe("ready");
    expect(done.draft).toEqual(readyRecord().draft);
  });

  it("is over when its task stopped without a word, with ECS's reason", async () => {
    const { deps, saved, world } = ready();
    saved.set(`drafts/${DRAFT_ID}.json`, { ...readyRecord(), state: "drafting", draft: undefined, taskArn: taskArn(1) });
    world.taskState = { lastStatus: "STOPPED", stoppedReason: "Essential container in task exited" };
    expect(bodyOf<DraftState>(await look(deps))).toMatchObject({
      state: "failed",
      error: "The draft task stopped without a result: Essential container in task exited",
    });
  });

  it("is over when it has said nothing for longer than its task may take", async () => {
    const { deps, saved } = ready();
    saved.set(`drafts/${DRAFT_ID}.json`, {
      ...readyRecord(),
      state: "drafting",
      draft: undefined,
      startedAt: NOW - 16 * MINUTE,
    });
    expect(bodyOf<DraftState>(await look(deps))).toMatchObject({
      state: "failed",
      error: "The draft task stopped without a result.",
    });
  });

  it("is not there when it was never made, and says when the bucket cannot be read", async () => {
    const { deps, state } = ready();
    expect((await look(deps)).statusCode).toBe(404);
    expect((await look(deps, "not-an-id")).statusCode).toBe(404);
    state.failing = new Error("S3 is down");
    const down = await look(deps);
    expect(down.statusCode).toBe(502);
    expect(bodyOf(down)).toEqual({ error: "upstream", connector: "AWS" });
  });
});

describe("the draft task's calls", () => {
  /** Asks for a draft as the screen does, and hands back the token its task was given. */
  async function started(change: Partial<World> = {}, body: unknown = asking({ repos: ["backend", "web"] })) {
    const w = ready(change);
    const response = await http(asApp("POST", "/api/drafts", body), w.deps);
    expect(response.statusCode).toBe(200);
    const token = w.launches[0]!.environment.AUTOPILOT_RUN_TOKEN!;
    return { ...w, token };
  }

  const READY = {
    status: "ready",
    draft: {
      title: "[BE] Return 404 for a missing class",
      description: LONG,
      repos: [
        { repo: "web", reason: "the order page shows the error" },
        { repo: "backend", reason: "the order handler returns the 500" },
      ],
      doneWhen: ["A missing class id answers 404, not 500", "  ", "The page shows the not-found state"],
      gaps: [{ text: "No Figma link.", fix: "Add one if the page needs a new design." }],
    },
  };

  it("give the task the person's words and a token that reads the picked repositories only", async () => {
    const { deps, token, tokens } = await started();
    const response = await http(asTask("/runs/input", token), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf<DraftInput>(response)).toEqual({
      repositories: TEST_REPOS,
      kind: "draft",
      draftId: DRAFT_ID,
      text: "A missing order gives a 500.",
      figmaUrl: null,
      ticket: null,
      picked: true,
      repos: [
        {
          key: "backend",
          owner: "acme",
          name: "api",
          what: "the backend: the API and the services behind both apps",
          cloneUrl: "https://github.com/acme/api.git",
          defaultBranch: "main",
        },
        {
          key: "web",
          owner: "acme",
          name: "site",
          what: "the web app",
          cloneUrl: "https://github.com/acme/site.git",
          defaultBranch: "main",
        },
      ],
      github: { token: "token-read", expiresAt: "2030-01-01T00:00:00Z" },
    });
    expect(tokens).toEqual([{ repo: ["api", "site"], access: "read" }]);
  });

  it("never give a draft a token to push with, or an address to upload to", async () => {
    const { deps, token, tokens } = await started();
    const push = await http(asTask("/runs/token", token), deps);
    expect(push.statusCode).toBe(403);
    expect(bodyOf(push)).toEqual({ error: "a draft pushes nothing" });
    expect((await http(asTask("/runs/upload", token), deps)).statusCode).toBe(404);
    expect(tokens).toEqual([]);
  });

  it("end the draft at once when the GitHub App cannot read a repository", async () => {
    const { deps, token, saved } = await started({ notInstalledOn: ["site"] });
    const response = await http(asTask("/runs/input", token), deps);
    expect(response.statusCode).toBe(409);
    expect(recordIn(saved)).toMatchObject({
      state: "failed",
      error: "The draft could not read the repositories: the GitHub App is not installed on site.",
    });
    expect((await http(asTask("/runs/input", token), deps)).statusCode).toBe(409);
  });

  it("keep the draft, judged by the backlog's rules, with the agent's texts checked", async () => {
    const { deps, token, saved } = await started();
    const response = await http(asTask("/runs/result", token, READY), deps);
    expect(response.statusCode).toBe(200);
    expect(recordIn(saved)).toMatchObject({ state: "ready", endedAt: NOW });
    expect(recordIn(saved).draft).toEqual({
      title: "Return 404 for a missing class",
      description: LONG,
      repos: [
        { repo: "backend", reason: "the order handler returns the 500" },
        { repo: "web", reason: "the order page shows the error" },
      ],
      doneWhen: ["A missing class id answers 404, not 500", "The page shows the not-found state"],
      figmaUrl: null,
      readiness: "ready",
      reason: "Has acceptance criteria",
      gaps: [{ text: "No Figma link.", fix: "Add one if the page needs a new design." }],
    });

    const screen = bodyOf<DraftState>(await http(asApp("GET", `/api/drafts/${DRAFT_ID}`), deps));
    expect(screen.state).toBe("ready");
    expect(screen.draft?.readiness).toBe("ready");

    // A worker that tries again after a lost answer changes nothing.
    const again = await http(asTask("/runs/result", token, { status: "failed", summary: "late" }), deps);
    expect(bodyOf(again)).toEqual({ ok: true, repeated: true });
    expect(recordIn(saved).state).toBe("ready");
    expect((await http(asTask("/runs/input", token), deps)).statusCode).toBe(409);
  });

  it("judge a thin draft as one that needs input", async () => {
    const { deps, token, saved } = await started();
    const thin = { ...READY, draft: { ...READY.draft, description: "Fix it.", doneWhen: [] } };
    await http(asTask("/runs/result", token, thin), deps);
    expect(recordIn(saved).draft).toMatchObject({ readiness: "needs_input", reason: "Too short to act on" });
  });

  it("take credentials out of what the agent wrote", async () => {
    const { deps, token, saved } = await started();
    const secret = `ghs_${"a".repeat(36)}`;
    const leaky = {
      ...READY,
      draft: { ...READY.draft, description: `${LONG} Use ${secret}.`, doneWhen: [`Works with ${secret}`] },
    };
    await http(asTask("/runs/result", token, leaky), deps);
    expect(JSON.stringify(recordIn(saved))).not.toContain(secret);
    expect(recordIn(saved).draft?.description).toContain("[redacted]");
  });

  it("refuse a draft that names a repository it did not read, and end it", async () => {
    const { deps, token, saved } = await started();
    const wrong = { ...READY, draft: { ...READY.draft, repos: [{ repo: "mobile", reason: "x" }] } };
    const response = await http(asTask("/runs/result", token, wrong), deps);
    expect(response.statusCode).toBe(400);
    expect(recordIn(saved)).toMatchObject({
      state: "failed",
      error: "The draft came back in a shape that cannot be used: it names a repository it did not read.",
    });
  });

  it("keep why a draft failed, as the task said it", async () => {
    const { deps, token, saved } = await started();
    const failed = { status: "failed", summary: "Claude Code was still working after 9.0 minutes." };
    expect((await http(asTask("/runs/result", token, failed), deps)).statusCode).toBe(200);
    expect(recordIn(saved)).toMatchObject({
      state: "failed",
      error: "Claude Code was still working after 9.0 minutes.",
    });
  });

  it("keep the task's report that lands while the request that started it keeps the task's id", async () => {
    const w = ready();
    let reported = false;
    // The task reports just as the request that started it has read the draft to note the task.
    w.hooks.afterGet = async () => {
      if (reported || w.launches.length === 0) return;
      reported = true;
      const token = w.launches[0]!.environment.AUTOPILOT_RUN_TOKEN!;
      expect((await http(asTask("/runs/result", token, READY), w.deps)).statusCode).toBe(200);
    };
    const response = await http(asApp("POST", "/api/drafts", asking({ repos: ["backend", "web"] })), w.deps);
    expect(response.statusCode).toBe(200);
    expect(reported).toBe(true);
    // The note of the task's id found the draft changed, and left the report as it was.
    expect(recordIn(w.saved)).toMatchObject({ state: "ready", draft: { title: "Return 404 for a missing class" } });
    expect(w.conditional.map((write) => [write.condition, write.written])).toEqual([
      ["if-none-match *", true],
      ["if-match", true],
      ["if-match", false],
    ]);
  });

  it("tell the task to try again when the draft keeps changing as its report is kept", async () => {
    const { deps, token, saved, hooks } = await started();
    let changes = 0;
    hooks.beforePut = (key) => {
      saved.set(key, { ...recordIn(saved), changes: ++changes });
    };
    const response = await http(asTask("/runs/result", token, READY), deps);
    // A failure the worker tries again.
    expect(response.statusCode).toBe(503);
    expect(bodyOf(response)).toEqual({ error: DRAFT_BUSY });
    expect(recordIn(saved).state).toBe("drafting");
  });
});

describe("saving a draft to Linear", () => {
  function saving(change: Partial<World> = {}, lw: LinearWorld = linearWorld(), record = readyRecord()) {
    const w = ready(change, lw);
    w.saved.set(`drafts/${record.id}.json`, structuredClone(record));
    return w;
  }

  const FEATURE = ticketId(DRAFT_ID, SALT, "feature");
  const BACKEND = ticketId(DRAFT_ID, SALT, "part backend");
  const MOBILE = ticketId(DRAFT_ID, SALT, "part mobile");
  const address = (number: number) => `https://linear.app/acme/issue/ENG-${number}/x`;
  const calls = (lw: LinearWorld) => lw.asked.filter((what) => what === "create" || what === "add label");

  it("fixes each ticket's id by the draft's: a UUID v4, the same every time", () => {
    expect(ticketId(DRAFT_ID, SALT, "ticket")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(ticketId(DRAFT_ID, SALT, "ticket")).toBe(ticketId(DRAFT_ID, SALT, "ticket"));
    expect(new Set([ticketId(DRAFT_ID, SALT, "ticket"), FEATURE, BACKEND, MOBILE, ticketId(NEXT_ID, SALT, "ticket")]).size).toBe(5);
    // The id made before linear-write made them: a save begun then still finds its tickets.
    expect(ticketId(DRAFT_ID, SALT, "ticket")).toBe("a7c11f95-7152-4fc9-af3c-744e3477b998");
  });

  it("assigns a ticket it makes to whoever made it, when they have a Linear account linked", async () => {
    const { deps, lw } = saving();
    const bucket = taggedObjects();
    bucket.saved.set(PEOPLE_KEY, {
      v: 1,
      people: {
        [ADMIN.id]: {
          login: ADMIN.login,
          name: null,
          avatarUrl: null,
          linear: { account: { id: "lin-octo", name: "Octo Cat", email: null, avatarUrl: null }, how: "self", by: null, at: new Date(NOW).toISOString() },
          linearSkipped: false,
          lastSignedInAt: null,
        },
      },
    });
    deps.ui.team = teamPortWith(bucket);
    const response = await http(asApp("POST", "/api/tickets", save({}, { repos: [FIELDS.repos[0]!] })), deps);
    expect(response.statusCode).toBe(200);
    expect(lw.created.map((made) => made.assigneeId)).toEqual(["lin-octo"]);
  });

  it("makes one ticket for one repository, tagged with it, and sends it nowhere", async () => {
    const { deps, lw, saved } = saving();
    deps.webMemory.home = { at: NOW, data: {} as never };
    const figmaUrl = "https://www.figma.com/design/abc123/Orders";
    const response = await http(
      asApp("POST", "/api/tickets", save({}, { repos: [FIELDS.repos[0]!], figmaUrl })),
      deps,
    );
    expect(response.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(response)).toEqual({
      parent: null,
      tickets: [{ key: "ENG-901", url: address(901), repo: "backend", sent: false }],
      notSent: null,
    });
    expect(lw.created).toEqual([
      {
        id: ticketId(DRAFT_ID, SALT, "ticket"),
        teamId: "team-uuid",
        title: "[BE] Return 404 for a missing class",
        description: [
          LONG,
          "In api: the order handler returns the 500",
          `Figma: ${figmaUrl}`,
          "Done when:\n- [ ] A missing class id answers 404, not 500\n- [ ] The app shows the not-found state",
        ].join("\n\n"),
      },
    ]);
    expect(lw.asked).not.toContain("label ENG autopilot");
    expect(recordIn(saved).saved).toEqual({
      fields: { ...FIELDS, repos: [FIELDS.repos[0]], figmaUrl },
      parent: null,
      tickets: [{ id: ticketId(DRAFT_ID, SALT, "ticket"), key: "ENG-901", url: address(901), repo: "backend", sent: false }],
      complete: true,
      notSent: null,
    });
    const shown = bodyOf<DraftState>(await http(asApp("GET", `/api/drafts/${DRAFT_ID}`), deps));
    expect(shown.created).toEqual(bodyOf(response));
    expect(deps.webMemory.home).toBeUndefined();
    expect(noted(deps).at(-1)).toBe(`POST /api/tickets | octo-cat saved draft ${DRAFT_ID}: ENG-901`);
  });

  it("makes the feature and every ticket first, then sends each ticket that runs", async () => {
    const { deps, lw } = saving();
    const response = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(response)).toEqual({
      parent: { key: "ENG-901", url: address(901), repo: null, sent: false },
      tickets: [
        { key: "ENG-902", url: address(902), repo: "backend", sent: true },
        { key: "ENG-903", url: address(903), repo: "mobile", sent: true },
      ],
      notSent: null,
    });
    // Nothing is sent before every ticket is made, and none is made with the label on it.
    expect(calls(lw)).toEqual(["create", "create", "create", "add label", "add label"]);
    expect(lw.created.every((ticket) => ticket.labelIds === undefined)).toBe(true);
    expect(lw.labelled).toEqual([
      { id: BACKEND, labelId: "label-autopilot" },
      { id: MOBILE, labelId: "label-autopilot" },
    ]);
    const [parent, backend, mobile] = lw.created;
    // The feature carries no label and no tag: no plan runs over it.
    expect(parent).toMatchObject({ id: FEATURE, title: "Return 404 for a missing class" });
    expect(parent).not.toHaveProperty("parentId");
    expect(parent!.description).toContain(
      "Repositories:\n- api: the order handler returns the 500\n- app: the order screen needs the not-found state",
    );
    expect(backend).toMatchObject({ id: BACKEND, title: "[BE] Return 404 for a missing class", parentId: FEATURE });
    expect(backend!.description).toContain("This ticket is the part in api: the order handler returns the 500");
    expect(backend!.description).toContain(
      "The feature's other parts, each in a ticket of its own: app (the order screen needs the not-found state).",
    );
    expect(mobile).toMatchObject({ id: MOBILE, title: "[FE-RN] Return 404 for a missing class", parentId: FEATURE });
    expect(noted(deps).at(-1)).toBe(
      `POST /api/tickets | octo-cat saved draft ${DRAFT_ID}: ENG-901, ENG-902 sent, ENG-903 sent`,
    );
  });

  it("makes nothing twice when the same click arrives twice", async () => {
    const { deps, lw } = saving();
    const first = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    const second = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(bodyOf(second)).toEqual(bodyOf(first));
    expect(lw.created).toHaveLength(3);
    expect(lw.labelled).toHaveLength(2);
  });

  it("makes nothing twice when two saves come at the same moment", async () => {
    const { deps, lw, saved } = saving({}, linearWorld({ together: true }));
    const [one, two] = await Promise.all([
      http(asApp("POST", "/api/tickets", save({ start: true })), deps),
      http(asApp("POST", "/api/tickets", save({ start: true })), deps),
    ]);
    expect([one!.statusCode, two!.statusCode]).toEqual([200, 200]);
    expect(bodyOf(two!)).toEqual(bodyOf(one!));
    // Linear refused the second save's tickets, and each was read under its id instead.
    expect(lw.created.map((ticket) => ticket.id)).toEqual([FEATURE, BACKEND, MOBILE]);
    expect(lw.refused).toBeGreaterThan(0);
    expect(new Set(lw.labelled.map((label) => label.id))).toEqual(new Set([BACKEND, MOBILE]));
    expect(recordIn(saved).saved?.tickets.map((ticket) => [ticket.key, ticket.sent])).toEqual([
      ["ENG-902", true],
      ["ENG-903", true],
    ]);
  });

  it("keeps one of two saves with other words that come at the same moment, and stops the other before Linear", async () => {
    const { deps, lw, saved, hooks, conditional } = saving();
    const OTHER = "Answer 404 when the order is gone";
    // Both read the draft before either writes it.
    hooks.together = true;
    const answers = await Promise.all([
      http(asApp("POST", "/api/tickets", save()), deps),
      http(asApp("POST", "/api/tickets", save({}, { title: OTHER })), deps),
    ]);
    const kept = answers.findIndex((answer) => answer.statusCode === 200);
    const stopped = answers.findIndex((answer) => answer.statusCode === 409);
    expect([kept, stopped].sort()).toEqual([0, 1]);
    expect(bodyOf(answers[stopped]!)).toEqual({ error: SAVED_OTHERWISE });
    // The words of the save that wrote first stand, and Linear made each ticket once in them.
    const title = kept === 0 ? FIELDS.title : OTHER;
    expect(recordIn(saved).saved?.fields.title).toBe(title);
    expect(lw.created.map((ticket) => ticket.id)).toEqual([FEATURE, BACKEND, MOBILE]);
    expect(lw.created.map((ticket) => ticket.title)).toEqual([title, `[BE] ${title}`, `[FE-RN] ${title}`]);
    expect(lw.refused).toBe(0);
    // The other's write found the draft changed, and it wrote nothing after.
    expect(conditional.slice(0, 2).map((write) => write.written).sort()).toEqual([false, true]);
  });

  it("keeps both saves' work when two with the same words write the draft at the same moment", async () => {
    const { deps, lw, saved, hooks } = saving();
    hooks.together = true;
    const [one, two] = await Promise.all([
      http(asApp("POST", "/api/tickets", save({ start: true })), deps),
      http(asApp("POST", "/api/tickets", save({ start: true })), deps),
    ]);
    expect([one!.statusCode, two!.statusCode]).toEqual([200, 200]);
    expect(bodyOf(two!)).toEqual(bodyOf(one!));
    expect(lw.created.map((ticket) => ticket.id)).toEqual([FEATURE, BACKEND, MOBILE]);
    const kept = recordIn(saved).saved!;
    expect(kept).toMatchObject({ fields: FIELDS, complete: true, notSent: null, parent: { key: "ENG-901" } });
    expect(kept.tickets.map((ticket) => [ticket.key, ticket.sent])).toEqual([
      ["ENG-902", true],
      ["ENG-903", true],
    ]);
  });

  it("reads the draft again when another save wrote it first, and keeps what each did", async () => {
    const lw = linearWorld();
    const { deps, saved, hooks, conditional } = saving({}, lw);
    // Another save, at this very moment, keeps the same words and the feature it made.
    const feature = ticketOf({ id: FEATURE, identifier: "ENG-777", url: address(777), title: FIELDS.title });
    lw.tickets["ENG-777"] = feature;
    hooks.beforePut = (key) => {
      hooks.beforePut = undefined;
      const record = recordIn(saved);
      saved.set(key, {
        ...record,
        saved: {
          fields: FIELDS,
          parent: { id: FEATURE, key: "ENG-777", url: address(777), repo: null, sent: false },
          tickets: [],
          complete: false,
          notSent: null,
        },
      });
    };
    const response = await http(asApp("POST", "/api/tickets", save()), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(response)).toEqual({
      parent: { key: "ENG-777", url: address(777), repo: null, sent: false },
      tickets: [
        { key: "ENG-901", url: address(901), repo: "backend", sent: false },
        { key: "ENG-902", url: address(902), repo: "mobile", sent: false },
      ],
      notSent: null,
    });
    // The other save's feature is kept, not made again; this save's parts hang under it.
    expect(lw.created.map((ticket) => [ticket.id, ticket.parentId])).toEqual([
      [BACKEND, FEATURE],
      [MOBILE, FEATURE],
    ]);
    expect(recordIn(saved).saved).toMatchObject({ parent: { key: "ENG-777" }, complete: true });
    expect(conditional.slice(0, 2).map((write) => write.written)).toEqual([false, true]);
  });

  it("checks a parent another save kept meanwhile before it makes or sends a part under it", async () => {
    const lw = linearWorld();
    const { deps, saved, hooks } = saving({}, lw);
    // Another save kept the feature it made at this very moment, and the feature was closed since.
    lw.tickets["ENG-777"] = ticketOf({ id: FEATURE, identifier: "ENG-777", url: address(777), stateType: "canceled" });
    hooks.beforePut = (key) => {
      hooks.beforePut = undefined;
      saved.set(key, {
        ...recordIn(saved),
        saved: {
          fields: FIELDS,
          parent: { id: FEATURE, key: "ENG-777", url: address(777), repo: null, sent: false },
          tickets: [],
          complete: false,
          notSent: null,
        },
      });
    };
    const response = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: TICKET_CLOSED, ticket: "ENG-777" });
    expect(lw.created).toEqual([]);
    expect(lw.labelled).toEqual([]);
  });

  it("says nothing is left unsent once every ticket was sent, by this save or another at the same moment", async () => {
    // Made, and left to send.
    const lw = linearWorld({ failLabel: 1 });
    const { deps, saved, hooks } = saving({}, lw);
    expect((await http(asApp("POST", "/api/tickets", save()), deps)).statusCode).toBe(200);
    // This save's first label fails. Meanwhile another save sent both, and kept them as sent.
    hooks.beforePut = (key) => {
      hooks.beforePut = undefined;
      const record = recordIn(saved);
      saved.set(key, {
        ...record,
        saved: { ...record.saved!, tickets: record.saved!.tickets.map((ticket) => ({ ...ticket, sent: true })) },
      });
    };
    const late = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
    expect(late.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(late)).toMatchObject({
      tickets: [
        { key: "ENG-902", sent: true },
        { key: "ENG-903", sent: true },
      ],
      notSent: null,
    });
    expect(recordIn(saved).saved).toMatchObject({ notSent: null });
    expect(recordIn(saved).saved?.tickets.map((ticket) => ticket.sent)).toEqual([true, true]);
  });

  it("stops plainly when the draft keeps changing under a save, before Linear makes anything", async () => {
    const { deps, lw, saved, hooks, conditional } = saving();
    let changes = 0;
    hooks.beforePut = (key) => {
      saved.set(key, { ...recordIn(saved), changes: ++changes });
    };
    const response = await http(asApp("POST", "/api/tickets", save()), deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: DRAFT_BUSY });
    expect(conditional.map((write) => write.written)).toEqual([false, false, false, false, false]);
    expect(lw.created).toEqual([]);
    expect(recordIn(saved).saved).toBeUndefined();
    expect(noted(deps).at(-1)).toMatch(/^POST \/api\/tickets \| what the save did was not kept: /);
  });

  it("makes only the rest after Linear failed part way, and sends nothing until all are made", async () => {
    const lw = linearWorld({ failCreate: 3 });
    const { deps, saved } = saving({}, lw);
    const failed = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(failed.statusCode).toBe(502);
    expect(bodyOf(failed)).toEqual({ error: "upstream", connector: "Linear" });
    expect(lw.created.map((ticket) => ticket.title)).toEqual([
      "Return 404 for a missing class",
      "[BE] Return 404 for a missing class",
    ]);
    expect(lw.labelled).toEqual([]);
    expect(recordIn(saved).saved).toMatchObject({ complete: false, parent: { key: "ENG-901" } });
    expect(recordIn(saved).saved?.tickets.map((ticket) => ticket.key)).toEqual(["ENG-902"]);
    // Not saved yet, as the screen sees it, and no longer a draft to change.
    const shown = bodyOf<DraftState>(await http(asApp("GET", `/api/drafts/${DRAFT_ID}`), deps));
    expect(shown.created).toBeNull();
    expect(shown.savedFields).toEqual(FIELDS);

    // Asked again with other words: refused, for the tickets made already say what was kept.
    const other = await http(asApp("POST", "/api/tickets", save({ start: true }, { title: "Something else" })), deps);
    expect(other.statusCode).toBe(409);
    expect(bodyOf(other)).toEqual({ error: SAVED_OTHERWISE });
    // A repository left out is refused the same way: its ticket would still be sent.
    const fewer = await http(asApp("POST", "/api/tickets", save({ start: true }, { repos: [FIELDS.repos[0]!] })), deps);
    expect(bodyOf(fewer)).toEqual({ error: SAVED_OTHERWISE });
    expect(lw.created).toHaveLength(2);

    // Finished as it was kept.
    const again = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
    expect(again.statusCode).toBe(200);
    expect(lw.created.map((ticket) => ticket.title)).toEqual([
      "Return 404 for a missing class",
      "[BE] Return 404 for a missing class",
      "[FE-RN] Return 404 for a missing class",
    ]);
    expect(lw.created[2]).toMatchObject({ id: MOBILE, parentId: FEATURE });
    expect(bodyOf<CreatedTickets>(again).tickets.map((ticket) => [ticket.key, ticket.sent])).toEqual([
      ["ENG-902", true],
      ["ENG-903", true],
    ]);
  });

  it("keeps the fields before Linear makes anything, and makes nothing when they cannot be kept", async () => {
    const { deps, lw, saved, state } = saving();
    state.failPut = 1;
    const failed = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(failed.statusCode).toBe(502);
    expect(bodyOf(failed)).toEqual({ error: "upstream", connector: "AWS" });
    expect(lw.asked).not.toContain("create");
    expect(recordIn(saved).saved).toBeUndefined();
  });

  it("stops when what it made cannot be kept, and makes nothing twice when asked again", async () => {
    const { deps, lw, saved, state } = saving();
    state.failPut = 2;
    const failed = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(failed.statusCode).toBe(502);
    expect(bodyOf(failed)).toEqual({ error: "upstream", connector: "AWS" });
    // It stopped at once: Linear made the feature, and the bucket does not know.
    expect(lw.created.map((ticket) => ticket.id)).toEqual([FEATURE]);
    expect(recordIn(saved).saved).toMatchObject({ fields: FIELDS, parent: null, tickets: [], complete: false });

    const again = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(again.statusCode).toBe(200);
    expect(lw.refused).toBe(1);
    expect(lw.created.map((ticket) => ticket.id)).toEqual([FEATURE, BACKEND, MOBILE]);
    expect(bodyOf<CreatedTickets>(again).parent?.key).toBe("ENG-901");
  });

  it("says which tickets were sent when Linear fails part way through sending them", async () => {
    const lw = linearWorld({ failLabel: 2 });
    const { deps, saved, world } = saving({}, lw);
    const response = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(response)).toMatchObject({
      tickets: [
        { key: "ENG-902", sent: true },
        { key: "ENG-903", sent: false },
      ],
      notSent: "Linear could not be reached.",
    });
    expect(recordIn(saved).saved?.notSent).toBe("Linear could not be reached.");

    // Pressed again, it sends the one left, and needs a slot for that one only.
    world.running = 1;
    const again = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(again.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(again)).toMatchObject({
      tickets: [
        { key: "ENG-902", sent: true },
        { key: "ENG-903", sent: true },
      ],
      notSent: null,
    });
    expect(lw.created).toHaveLength(3);
    expect(lw.labelled.map((label) => label.id)).toEqual([BACKEND, MOBILE]);
  });

  it("counts a label that went on while Linear's answer was lost: that ticket was sent, and needs no slot", async () => {
    const lw = linearWorld({ failLabel: 2, labelLands: true });
    const { deps, saved, world } = saving({}, lw);
    const first = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(bodyOf<CreatedTickets>(first)).toMatchObject({
      tickets: [
        { key: "ENG-902", sent: true },
        { key: "ENG-903", sent: false },
      ],
      notSent: "Linear could not be reached.",
    });
    // Both runs started, so every slot is in use, and ENG-903's run took it in Linear. Pressed
    // again, it finds the label on: that ticket was sent, and is not judged again.
    world.running = 2;
    lw.tickets["ENG-903"]!.stateType = "started";
    const again = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
    expect(again.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(again)).toMatchObject({
      tickets: [
        { key: "ENG-902", sent: true },
        { key: "ENG-903", sent: true },
      ],
      notSent: null,
    });
    expect(lw.labelled.map((label) => label.id)).toEqual([BACKEND, MOBILE]);
    expect(recordIn(saved).saved?.tickets.map((ticket) => ticket.sent)).toEqual([true, true]);
  });

  it("counts a ticket that carries the label as sent even once its run is over and it is closed", async () => {
    // The first label goes on, and Linear's answer is lost on the way.
    const lw = linearWorld({ failLabel: 1, labelLands: true });
    const { deps, saved } = saving({}, lw);
    const first = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(bodyOf<CreatedTickets>(first)).toMatchObject({
      tickets: [
        { key: "ENG-902", sent: false },
        { key: "ENG-903", sent: false },
      ],
      notSent: "Linear could not be reached.",
    });
    // ENG-902 ran, merged, and went Done.
    lw.tickets["ENG-902"] = { ...lw.tickets["ENG-902"]!, stateType: "completed" };
    const rest = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
    expect(rest.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(rest)).toMatchObject({
      tickets: [
        { key: "ENG-902", sent: true },
        { key: "ENG-903", sent: true },
      ],
      notSent: null,
    });
    expect(lw.labelled.map((label) => label.id)).toEqual([BACKEND, MOBILE]);
    expect(lw.created).toHaveLength(3);
    expect(recordIn(saved).saved?.tickets.map((ticket) => ticket.sent)).toEqual([true, true]);
  });

  it("still refuses a labelled ticket that was deleted, and a closed parent", async () => {
    const trashed = linearWorld({ failLabel: 1, labelLands: true });
    const one = saving({}, trashed);
    await http(asApp("POST", "/api/tickets", save({ start: true })), one.deps);
    trashed.tickets["ENG-902"] = { ...trashed.tickets["ENG-902"]!, trashed: true, archived: true };
    const gone = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), one.deps);
    expect(bodyOf(gone)).toEqual({ error: TICKET_GONE, ticket: "ENG-902" });

    // The feature was made, then Linear failed; since, the feature was closed.
    const halfway = linearWorld({ failCreate: 2 });
    const two = saving({}, halfway);
    expect((await http(asApp("POST", "/api/tickets", save({ start: true })), two.deps)).statusCode).toBe(502);
    halfway.tickets["ENG-901"] = { ...halfway.tickets["ENG-901"]!, stateType: "canceled" };
    const closed = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), two.deps);
    expect(bodyOf(closed)).toEqual({ error: TICKET_CLOSED, ticket: "ENG-901" });
    expect(halfway.created).toHaveLength(1);
  });

  it("sends no part left unsent under a feature's parent that was closed since, when all were made", async () => {
    // Every ticket is made. The second label does not go on.
    const lw = linearWorld({ failLabel: 2 });
    const { deps, saved } = saving({}, lw);
    const first = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(bodyOf<CreatedTickets>(first)).toMatchObject({
      parent: { key: "ENG-901" },
      tickets: [
        { key: "ENG-902", sent: true },
        { key: "ENG-903", sent: false },
      ],
      notSent: "Linear could not be reached.",
    });
    lw.tickets["ENG-901"] = { ...lw.tickets["ENG-901"]!, stateType: "canceled" };
    const rest = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
    expect(rest.statusCode).toBe(409);
    expect(bodyOf(rest)).toEqual({ error: TICKET_CLOSED, ticket: "ENG-901" });
    expect(lw.labelled.map((label) => label.id)).toEqual([BACKEND]);
    expect(recordIn(saved).saved?.tickets.map((ticket) => ticket.sent)).toEqual([true, false]);
  });

  it("still counts a part whose label went on as sent once the feature's parent is closed, and sends nothing", async () => {
    // The second label goes on, and Linear's answer is lost on the way.
    const lw = linearWorld({ failLabel: 2, labelLands: true });
    const { deps, saved } = saving({}, lw);
    await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    // Both parts ran and went Done, and Linear closed the feature with them.
    for (const key of ["ENG-901", "ENG-902", "ENG-903"]) lw.tickets[key] = { ...lw.tickets[key]!, stateType: "completed" };
    const rest = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
    expect(rest.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(rest)).toMatchObject({
      tickets: [
        { key: "ENG-902", sent: true },
        { key: "ENG-903", sent: true },
      ],
      notSent: null,
    });
    expect(lw.labelled.map((label) => label.id)).toEqual([BACKEND, MOBILE]);
    expect(recordIn(saved).saved?.tickets.map((ticket) => ticket.sent)).toEqual([true, true]);
  });

  it("refuses a ticket it made that Linear no longer has, and a labelled one moved to another team", async () => {
    const missing = linearWorld({ failLabel: 1 });
    const one = saving({}, missing);
    await http(asApp("POST", "/api/tickets", save({ start: true })), one.deps);
    delete missing.tickets["ENG-902"];
    const none = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), one.deps);
    expect(none.statusCode).toBe(409);
    expect(bodyOf(none)).toEqual({ error: TICKET_GONE, ticket: "ENG-902" });
    expect(missing.labelled).toEqual([]);

    // The label went on, its answer was lost, and the ticket was moved to another team since.
    const moved = linearWorld({ failLabel: 1, labelLands: true });
    const two = saving({}, moved);
    await http(asApp("POST", "/api/tickets", save({ start: true })), two.deps);
    moved.tickets["ENG-902"] = { ...moved.tickets["ENG-902"]!, teamKey: "OPS" };
    const elsewhere = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), two.deps);
    expect(elsewhere.statusCode).toBe(409);
    expect(bodyOf(elsewhere)).toEqual({ error: TICKET_GONE, ticket: "ENG-902" });
    expect(moved.labelled.map((label) => label.id)).toEqual([BACKEND]);
    expect(recordIn(two.saved).saved?.tickets.map((ticket) => ticket.sent)).toEqual([false, false]);
  });

  it("says plainly when a ticket it made was deleted or closed in Linear, rather than failing each time", async () => {
    const lw = linearWorld({ failLabel: 2 });
    const { deps } = saving({}, lw);
    await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    lw.tickets["ENG-903"] = { ...lw.tickets["ENG-903"]!, trashed: true, archived: true };
    const gone = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
    expect(gone.statusCode).toBe(409);
    expect(bodyOf(gone)).toEqual({ error: TICKET_GONE, ticket: "ENG-903" });
    lw.tickets["ENG-903"] = { ...lw.tickets["ENG-903"]!, trashed: false, archived: false, stateType: "canceled" };
    const closed = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
    expect(closed.statusCode).toBe(409);
    expect(bodyOf(closed)).toEqual({ error: TICKET_CLOSED, ticket: "ENG-903" });
    expect(lw.labelled.map((label) => label.id)).toEqual([BACKEND]);
  });

  it("goes on only with the team's open ticket under an id it made, when Linear refuses to make it again", async () => {
    const lw = linearWorld();
    // Made by a save whose record was lost, then deleted in Linear.
    lw.tickets["ENG-899"] = ticketOf({ id: FEATURE, identifier: "ENG-899", trashed: true, archived: true });
    const { deps } = saving({}, lw);
    const response = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: TICKET_GONE, ticket: "ENG-899" });
    expect(lw.refused).toBe(1);
    expect(lw.created).toEqual([]);
  });

  it("fixes the ids by its own salt too, and saves no draft asked for before there was one", async () => {
    expect(ticketId(DRAFT_ID, "another salt", "ticket")).not.toBe(ticketId(DRAFT_ID, SALT, "ticket"));
    const { salt: _salt, ...old } = readyRecord();
    const { deps, lw } = saving({}, linearWorld(), old as DraftRecord);
    const response = await http(asApp("POST", "/api/tickets", save()), deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: TOO_OLD });
    expect(lw.asked).toEqual([]);
  });

  it("needs the fields until a save has begun, and then finishes without them", async () => {
    const { deps, lw } = saving();
    const none = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: false }), deps);
    expect(none.statusCode).toBe(400);
    expect(bodyOf(none)).toEqual({ error: "send the draft" });
    expect(lw.asked).toEqual([]);
  });

  it("keeps no credential the person pasted into the draft, and sends none to Linear", async () => {
    const { deps, lw, saved } = saving();
    const token = `ghp_${"f".repeat(36)}`;
    const response = await http(
      asApp(
        "POST",
        "/api/tickets",
        save(
          {},
          {
            title: `Rotate ${token}`,
            description: `${LONG} It is ${token}.`,
            repos: [{ repo: "backend", reason: `it reads ${token}` }],
            doneWhen: [`No ${token} in the logs`],
            figmaUrl: `https://www.figma.com/design/abc123/Orders?token=${token}`,
          },
        ),
      ),
      deps,
    );
    expect(response.statusCode).toBe(200);
    expect(JSON.stringify(recordIn(saved))).not.toContain(token);
    expect(recordIn(saved).saved?.fields).toMatchObject({
      title: "Rotate [redacted]",
      repos: [{ repo: "backend", reason: "it reads [redacted]" }],
      doneWhen: ["No [redacted] in the logs"],
      figmaUrl: "https://www.figma.com/design/abc123/Orders?token=[redacted]",
    });
    expect(JSON.stringify(lw.created)).not.toContain(token);
    expect(lw.created[0]?.title).toBe("[BE] Rotate [redacted]");
  });

  it("answers only once the last of it is kept", async () => {
    const { deps, lw, saved, state } = saving();
    // The fields kept, made and kept, then sent, and that is not kept.
    state.failPut = 3;
    const failed = await http(asApp("POST", "/api/tickets", save({ start: true }, { repos: [FIELDS.repos[0]!] })), deps);
    expect(failed.statusCode).toBe(502);
    expect(bodyOf(failed)).toEqual({ error: "upstream", connector: "AWS" });
    expect(recordIn(saved).saved?.tickets.map((ticket) => ticket.sent)).toEqual([false]);

    const again = await http(asApp("POST", "/api/tickets", save({ start: true }, { repos: [FIELDS.repos[0]!] })), deps);
    expect(again.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(again).tickets.map((ticket) => ticket.sent)).toEqual([true]);
    expect(lw.created).toHaveLength(1);
  });

  it("sends what Save to Linear only made, when Create and start is pressed after", async () => {
    const { deps, lw } = saving();
    const kept = await http(asApp("POST", "/api/tickets", save()), deps);
    expect(bodyOf<CreatedTickets>(kept).tickets.map((ticket) => ticket.sent)).toEqual([false, false]);
    const sent = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(bodyOf<CreatedTickets>(sent).tickets.map((ticket) => ticket.sent)).toEqual([true, true]);
    expect(lw.created).toHaveLength(3);
  });

  it("starts a draft that only lacks details: Claude asks for them on the session page", async () => {
    const { deps, lw } = saving();
    const response = await http(
      asApp("POST", "/api/tickets", save({ start: true }, { doneWhen: [], repos: [FIELDS.repos[0]!] })),
      deps,
    );
    expect(response.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(response).tickets.map((ticket) => ticket.sent)).toEqual([true]);
    expect(lw.created).toHaveLength(1);
  });

  it("starts nothing, and makes nothing, when a session could not take the draft's ticket", async () => {
    const { deps, lw } = saving();
    const infra = { title: "Move the API behind the new load balancer" };
    const response = await http(asApp("POST", "/api/tickets", save({ start: true }, infra)), deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "the draft is not ready to start", reason: "Infrastructure work" });
    expect(lw.created).toEqual([]);
    // Saved without starting, it is the person's call.
    expect((await http(asApp("POST", "/api/tickets", save({}, infra)), deps)).statusCode).toBe(200);
  });

  it("judges a ticket Save to Linear only made as Linear has it now, as Send does, and sends none when one cannot start", async () => {
    const cases: { change: Partial<LinearTicket>; reason: string }[] = [
      { change: { stateType: "started" }, reason: "In progress in Linear" },
      { change: { children: 2 }, reason: "Split into 2 tickets" },
      { change: { title: "[FE-RN] Move the order screen behind the new load balancer" }, reason: "Infrastructure work" },
    ];
    for (const { change, reason } of cases) {
      const { deps, lw, saved, world } = saving();
      expect((await http(asApp("POST", "/api/tickets", save()), deps)).statusCode).toBe(200);
      // Since, a person took ENG-903 in Linear, split it, or retitled it.
      Object.assign(lw.tickets["ENG-903"]!, change);
      // Refused before the slots are counted, as Send refuses it: with every slot in use it still says why.
      world.running = 2;
      const response = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
      expect(response.statusCode, reason).toBe(409);
      expect(bodyOf(response)).toEqual({ error: "the ticket cannot start", reason, ticket: "ENG-903" });
      // Neither is sent, not even the one a session could take.
      expect(lw.labelled).toEqual([]);
      expect(recordIn(saved).saved?.tickets.map((ticket) => ticket.sent)).toEqual([false, false]);
      expect(noted(deps).at(-1)).toBe(`POST /api/tickets | ENG-903 cannot start as Linear has it now: ${reason}`);
    }
  });

  it("goes by the ticket as Linear has it, not the draft's words: retitled so a session can take it, it starts", async () => {
    const { deps, lw } = saving();
    const infra = { title: "Move the API behind the new load balancer", repos: [FIELDS.repos[0]!] };
    expect((await http(asApp("POST", "/api/tickets", save({}, infra)), deps)).statusCode).toBe(200);
    const refused = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
    expect(bodyOf(refused)).toEqual({ error: "the ticket cannot start", reason: "Infrastructure work", ticket: "ENG-901" });
    // A person retitles it in Linear: now Send would start it, and so does the draft.
    lw.tickets["ENG-901"]!.title = "[BE] Return 404 for a missing class";
    const started = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
    expect(started.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(started).tickets.map((ticket) => [ticket.key, ticket.sent])).toEqual([["ENG-901", true]]);
  });

  it("judges a ticket made before Linear failed part way as Linear has it now, when the save is finished", async () => {
    const lw = linearWorld({ failCreate: 3 });
    const { deps } = saving({}, lw);
    expect((await http(asApp("POST", "/api/tickets", save({ start: true })), deps)).statusCode).toBe(502);
    // Before it is pressed again, a person takes ENG-902 in Linear.
    lw.tickets["ENG-902"]!.stateType = "started";
    const again = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
    expect(again.statusCode).toBe(409);
    expect(bodyOf(again)).toEqual({ error: "the ticket cannot start", reason: "In progress in Linear", ticket: "ENG-902" });
    // Nothing more is made, and nothing is sent.
    expect(lw.created).toHaveLength(2);
    expect(lw.labelled).toEqual([]);
    // Saved to Linear only, the rest is made, and nothing runs.
    const rest = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: false }), deps);
    expect(rest.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(rest).tickets.map((ticket) => [ticket.key, ticket.sent])).toEqual([
      ["ENG-902", false],
      ["ENG-903", false],
    ]);
    expect(lw.labelled).toEqual([]);
  });

  it("judges what was left unsent when Linear failed part way through sending as Linear has it now", async () => {
    const lw = linearWorld({ failLabel: 2 });
    const { deps } = saving({}, lw);
    const first = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(bodyOf<CreatedTickets>(first).tickets.map((ticket) => ticket.sent)).toEqual([true, false]);
    // Meanwhile a person split ENG-903 into a ticket of its own.
    lw.tickets["ENG-903"]!.children = 1;
    const again = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
    expect(again.statusCode).toBe(409);
    expect(bodyOf(again)).toEqual({ error: "the ticket cannot start", reason: "Split into 1 ticket", ticket: "ENG-903" });
    expect(lw.labelled.map((label) => label.id)).toEqual([BACKEND]);
  });

  it("judges a ticket Linear has under its id, made by a save whose record was not kept, as Linear has it now", async () => {
    const { deps, lw, state } = saving();
    // The fields and the feature are kept. ENG-902 is made, and the bucket does not know.
    state.failPut = 3;
    expect((await http(asApp("POST", "/api/tickets", save({ start: true })), deps)).statusCode).toBe(502);
    expect(lw.created.map((ticket) => ticket.id)).toEqual([FEATURE, BACKEND]);
    lw.tickets["ENG-902"]!.title = "[BE] Rotate the database secrets";
    const again = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(again.statusCode).toBe(409);
    expect(bodyOf(again)).toEqual({ error: "the ticket cannot start", reason: "Infrastructure work", ticket: "ENG-902" });
    // Read under its fixed id before anything is made: Linear is not asked to make it again,
    // and nothing more is made or sent.
    expect(lw.refused).toBe(0);
    expect(lw.created.map((ticket) => ticket.id)).toEqual([FEATURE, BACKEND]);
    expect(lw.labelled).toEqual([]);
  });

  it("goes by a ticket Linear has under its fixed id that the record lacks: retitled so a session can take it, it starts", async () => {
    const { deps, lw, state } = saving();
    const infra = { title: "Move the API behind the new load balancer", repos: [FIELDS.repos[0]!] };
    // Saved to Linear only: the fields are kept, ENG-901 is made, and the bucket does not know.
    state.failPut = 2;
    expect((await http(asApp("POST", "/api/tickets", save({}, infra)), deps)).statusCode).toBe(502);
    expect(lw.created.map((ticket) => ticket.title)).toEqual(["[BE] Move the API behind the new load balancer"]);
    // A person retitles it in Linear: now Send would start it, and so does the draft.
    lw.tickets["ENG-901"]!.title = "[BE] Return 404 for a missing class";
    const started = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
    expect(started.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(started).tickets.map((ticket) => [ticket.key, ticket.sent])).toEqual([["ENG-901", true]]);
    expect(lw.created).toHaveLength(1);
    expect(lw.labelled).toEqual([{ id: ticketId(DRAFT_ID, SALT, "ticket"), labelId: "label-autopilot" }]);
  });

  it("needs no slot for a ticket Linear has under its fixed id with the label on, and counts it as sent once closed", async () => {
    const cases = [
      // Started from Home: its run holds a slot, and every slot is in use.
      { stateType: "started", running: 2 },
      // Its run is over, and the ticket is Done.
      { stateType: "completed", running: 0 },
    ];
    for (const { stateType, running } of cases) {
      const { deps, lw, saved, state, world } = saving();
      // Saved to Linear only: the fields are kept, ENG-901 is made, and the bucket does not know.
      state.failPut = 2;
      expect((await http(asApp("POST", "/api/tickets", save({}, { repos: [FIELDS.repos[0]!] })), deps)).statusCode).toBe(502);
      Object.assign(lw.tickets["ENG-901"]!, { labels: ["autopilot"], stateType });
      world.running = running;
      const again = await http(asApp("POST", "/api/tickets", { draftId: DRAFT_ID, start: true }), deps);
      expect(again.statusCode, stateType).toBe(200);
      expect(bodyOf<CreatedTickets>(again)).toMatchObject({ tickets: [{ key: "ENG-901", sent: true }], notSent: null });
      expect(recordIn(saved).saved?.tickets.map((ticket) => ticket.sent)).toEqual([true]);
      // Not sent again: no label is looked up or put on.
      expect(lw.asked).not.toContain("label ENG autopilot");
      expect(lw.labelled).toEqual([]);
    }
  });

  it("starts nothing while Autopilot is paused, or when it cannot tell", async () => {
    const paused = saving();
    paused.config.saved.pause = { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() };
    const response = await http(asApp("POST", "/api/tickets", save({ start: true })), paused.deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "Autopilot is paused" });
    expect(paused.lw.created).toEqual([]);

    const unknown = saving();
    unknown.deps.ui.store = { get: async () => Promise.reject(new Error("S3 is down")), put: async () => {} };
    const answer = await http(asApp("POST", "/api/tickets", save({ start: true })), unknown.deps);
    expect(answer.statusCode).toBe(502);
    expect(bodyOf(answer)).toEqual({ error: "upstream", connector: "AWS" });
    expect(unknown.lw.created).toEqual([]);
  });

  it("starts nothing when too few agent slots are free for every ticket's run", async () => {
    const { deps, lw } = saving({ running: 1 });
    const response = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "not enough agent slots", running: 1, limit: 2, needed: 2 });
    expect(lw.created).toEqual([]);
    const one = await http(asApp("POST", "/api/tickets", save({ start: true }, { repos: [FIELDS.repos[0]!] })), deps);
    expect(one.statusCode).toBe(200);
  });

  it("sends every ticket's run however many run, when Settings sets no limit", async () => {
    const { deps, lw, config } = saving({ running: 40 });
    delete config.saved["runs-at-once"];
    const response = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(response.statusCode).toBe(200);
    expect(lw.labelled).toEqual([
      { id: BACKEND, labelId: "label-autopilot" },
      { id: MOBILE, labelId: "label-autopilot" },
    ]);
  });

  it("starts nothing when the team has no autopilot label", async () => {
    const lw = linearWorld({ labelId: null });
    const { deps } = saving({}, lw);
    const response = await http(asApp("POST", "/api/tickets", save({ start: true })), deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "the team has no autopilot label" });
    expect(lw.created).toEqual([]);
  });

  it("takes credentials out of the ticket's text", async () => {
    const { deps, lw } = saving();
    const secret = `lin_api_${"b".repeat(30)}`;
    await http(asApp("POST", "/api/tickets", save({}, { description: `${LONG} Key: ${secret}` })), deps);
    expect(JSON.stringify(lw.created)).not.toContain(secret);
  });

  it("refuses what it cannot save", async () => {
    const { deps, saved, lw } = saving();
    const answer = async (body: unknown) => {
      const response = await http(asApp("POST", "/api/tickets", body), deps);
      return { status: response.statusCode, error: bodyOf<{ error: string }>(response).error };
    };
    expect(await answer(save({ draftId: "nope" }))).toEqual({ status: 400, error: "name the draft" });
    expect(await answer(save({ start: "yes" }))).toEqual({ status: 400, error: "say whether to start" });
    expect(await answer(save({ draftId: NEXT_ID }))).toEqual({ status: 404, error: "no such draft" });
    expect(await answer(save({}, { title: " " }))).toEqual({ status: 400, error: "the ticket needs a title" });
    expect(await answer(save({}, { doneWhen: Array.from({ length: 9 }, (_, i) => `item ${i}`) }))).toEqual({
      status: 400,
      error: "list at most 8 done-when items",
    });
    expect(await answer(save({}, { figmaUrl: "https://example.com/x" }))).toEqual({
      status: 400,
      error: "a Figma link is an https address on figma.com",
    });
    saved.set(`drafts/${DRAFT_ID}.json`, readyRecord({ request: { ...readyRecord().request, repos: ["web"] } }));
    expect(await answer(save())).toEqual({ status: 400, error: "name each repository the draft read, once" });
    saved.set(`drafts/${DRAFT_ID}.json`, { ...readyRecord(), state: "drafting" });
    expect(await answer(save())).toEqual({ status: 409, error: "the draft is not ready" });
    expect(lw.created).toEqual([]);
  });
});

describe("fixing a ticket from its draft", () => {
  const FIX = readyRecord({
    request: {
      text: "",
      figmaUrl: null,
      repos: ["backend", "mobile", "web"],
      picked: false,
      ticket: {
        id: "issue-uuid-310",
        key: "ENG-310",
        title: "Add a refund page",
        description: "Show the refund form.",
        url: "https://linear.app/acme/issue/ENG-310/add-a-refund-page",
        stateType: "backlog",
        children: 0,
      },
    },
  });

  function fixing(lw: LinearWorld = linearWorld(), change: Partial<World> = {}) {
    const w = ready(change, lw);
    w.saved.set(`drafts/${DRAFT_ID}.json`, structuredClone(FIX));
    return w;
  }

  it("changes the ticket's title and text, pinned to its one repository", async () => {
    const { deps, lw, saved } = fixing();
    const response = await http(
      asApp("POST", "/api/tickets/ENG-310", save({}, { title: "Add a refund page", repos: [{ repo: "web", reason: "the page lives there" }] })),
      deps,
    );
    expect(response.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(response)).toEqual({
      parent: null,
      tickets: [
        { key: "ENG-310", url: "https://linear.app/acme/issue/ENG-310/add-a-refund-page", repo: "web", sent: false },
      ],
      notSent: null,
    });
    expect(lw.updated).toEqual([
      {
        id: "issue-uuid-310",
        title: "[FE-web] Add a refund page",
        description: [
          LONG,
          "In site: the page lives there",
          "Done when:\n- [ ] A missing class id answers 404, not 500\n- [ ] The app shows the not-found state",
        ].join("\n\n"),
      },
    ]);
    expect(lw.created).toEqual([]);
    expect(lw.labelled).toEqual([]);
    expect(bodyOf<DraftState>(await http(asApp("GET", `/api/drafts/${DRAFT_ID}`), deps)).created).toEqual(
      bodyOf(response),
    );
    expect(recordIn(saved).saved?.complete).toBe(true);
  });

  it("sends the ticket to Autopilot after the change, when asked to start", async () => {
    const { deps, lw } = fixing();
    const response = await http(asApp("POST", "/api/tickets/ENG-310", save({ start: true })), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(response).tickets.map((ticket) => ticket.sent)).toEqual([true]);
    // Two repositories: the title names none, and the run plans the parts.
    expect(lw.updated[0]!.title).toBe("Return 404 for a missing class");
    expect(lw.asked.slice(-2)).toEqual(["update", "add label"]);
    expect(lw.labelled).toEqual([{ id: "issue-uuid-310", labelId: "label-autopilot" }]);
  });

  it("says the ticket was changed and not sent when Linear fails as it is sent", async () => {
    const lw = linearWorld({ failLabel: 1 });
    const { deps } = fixing(lw);
    const response = await http(asApp("POST", "/api/tickets/ENG-310", save({ start: true })), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(response)).toMatchObject({
      tickets: [{ key: "ENG-310", sent: false }],
      notSent: "Linear could not be reached.",
    });
    const again = await http(asApp("POST", "/api/tickets/ENG-310", save({ start: true })), deps);
    expect(bodyOf<CreatedTickets>(again)).toMatchObject({ tickets: [{ key: "ENG-310", sent: true }], notSent: null });
    // Changed once: the second press only sent it.
    expect(lw.updated).toHaveLength(1);
  });

  it("starts nothing for a ticket that is with Autopilot already, split, or closed", async () => {
    const labelled = fixing(linearWorld({ tickets: { "ENG-310": ticketOf({ labels: ["autopilot"] }) } }));
    const one = await http(asApp("POST", "/api/tickets/ENG-310", save({ start: true })), labelled.deps);
    expect(bodyOf(one)).toEqual({ error: "the ticket is with Autopilot already" });

    const split = fixing(linearWorld({ tickets: { "ENG-310": ticketOf({ children: 3 }) } }));
    const two = await http(asApp("POST", "/api/tickets/ENG-310", save({ start: true })), split.deps);
    expect(bodyOf(two)).toEqual({ error: "the draft is not ready to start", reason: "Split into 3 tickets" });

    const closed = fixing(linearWorld({ tickets: { "ENG-310": ticketOf({ stateType: "canceled" }) } }));
    const three = await http(asApp("POST", "/api/tickets/ENG-310", save()), closed.deps);
    expect(bodyOf(three)).toEqual({ error: "the ticket is closed" });

    for (const w of [labelled, split, closed]) expect(w.lw.updated).toEqual([]);
  });

  it("counts a label that went on while Linear's answer was lost as sent, even once the ticket is closed", async () => {
    const lw = linearWorld({ failLabel: 1, labelLands: true });
    const { deps, saved } = fixing(lw);
    const first = await http(asApp("POST", "/api/tickets/ENG-310", save({ start: true })), deps);
    expect(bodyOf<CreatedTickets>(first)).toMatchObject({
      tickets: [{ key: "ENG-310", sent: false }],
      notSent: "Linear could not be reached.",
    });
    // Its run went, and the ticket is Done.
    lw.tickets["ENG-310"]!.stateType = "completed";
    const again = await http(asApp("POST", "/api/tickets/ENG-310", { draftId: DRAFT_ID, start: true }), deps);
    expect(again.statusCode).toBe(200);
    expect(bodyOf<CreatedTickets>(again)).toMatchObject({ tickets: [{ key: "ENG-310", sent: true }], notSent: null });
    expect(recordIn(saved).saved?.tickets.map((ticket) => ticket.sent)).toEqual([true]);
    // Changed once, and labelled once.
    expect(lw.updated).toHaveLength(1);
    expect(lw.labelled).toHaveLength(1);

    // Without the label, a closed ticket is still refused.
    const plain = fixing();
    expect((await http(asApp("POST", "/api/tickets/ENG-310", save()), plain.deps)).statusCode).toBe(200);
    plain.lw.tickets["ENG-310"]!.stateType = "canceled";
    const refused = await http(asApp("POST", "/api/tickets/ENG-310", { draftId: DRAFT_ID, start: true }), plain.deps);
    expect(bodyOf(refused)).toEqual({ error: "the ticket is closed" });
  });

  it("judges the ticket as Linear has it once a save changed it, as Send does: a person may have changed it since", async () => {
    const cases: { change: Partial<LinearTicket>; reason: string }[] = [
      { change: { title: "[BE] Move the API behind the new load balancer" }, reason: "Infrastructure work" },
      { change: { stateType: "started" }, reason: "In progress in Linear" },
      { change: { children: 2 }, reason: "Split into 2 tickets" },
    ];
    for (const { change, reason } of cases) {
      const { deps, lw } = fixing();
      expect((await http(asApp("POST", "/api/tickets/ENG-310", save()), deps)).statusCode).toBe(200);
      Object.assign(lw.tickets["ENG-310"]!, change);
      const response = await http(asApp("POST", "/api/tickets/ENG-310", { draftId: DRAFT_ID, start: true }), deps);
      expect(response.statusCode, reason).toBe(409);
      expect(bodyOf(response)).toEqual({ error: "the ticket cannot start", reason });
      expect(lw.labelled).toEqual([]);
      // Changed once, by the first save.
      expect(lw.updated).toHaveLength(1);
    }
  });

  it("keeps the fields before the ticket changes, and then changes it only with those", async () => {
    const lw = linearWorld();
    const { deps, saved } = fixing(lw);
    const port = deps.ui.tickets;
    const down = new Error("Linear answered 503: Unavailable");
    deps.ui.tickets = {
      ...port,
      linear: async () => ({ ...(await port.linear()), update: async () => Promise.reject(down) }),
    };
    const failed = await http(asApp("POST", "/api/tickets/ENG-310", save()), deps);
    expect(failed.statusCode).toBe(502);
    expect(recordIn(saved).saved).toMatchObject({ fields: FIELDS, tickets: [], complete: false });

    deps.ui.tickets = port;
    const other = await http(asApp("POST", "/api/tickets/ENG-310", save({}, { title: "Something else" })), deps);
    expect(other.statusCode).toBe(409);
    expect(bodyOf(other)).toEqual({ error: SAVED_OTHERWISE });
    const again = await http(asApp("POST", "/api/tickets/ENG-310", { draftId: DRAFT_ID, start: false }), deps);
    expect(again.statusCode).toBe(200);
    expect(lw.updated.map((change) => change.title)).toEqual(["Return 404 for a missing class"]);
  });

  it("changes only the ticket the draft started from", async () => {
    const { deps, lw } = fixing();
    const other = await http(asApp("POST", "/api/tickets/ENG-311", save()), deps);
    expect(other.statusCode).toBe(409);
    expect(bodyOf(other)).toEqual({ error: "the draft is for another ticket" });
    const created = await http(asApp("POST", "/api/tickets", save()), deps);
    expect(bodyOf(created)).toEqual({ error: "the draft is for a ticket that exists" });
    expect((await http(asApp("POST", "/api/tickets/OPS-1", save()), deps)).statusCode).toBe(404);
    expect(lw.updated).toEqual([]);
    expect(lw.created).toEqual([]);
  });
});

describe("sending a ticket, from the Send sheet or Home", () => {
  const unlabelled = () => ({ ...structuredClone(ISSUE), labels: [{ id: "label-bug", name: "Bug" }], stateType: "backlog" });
  const send = (deps: ReturnType<typeof ready>["deps"]) => http(asApp("POST", "/api/send", { ticket: "ENG-42" }), deps);

  it("leaves the ticket as it is when every agent slot is in use, and says how many run", async () => {
    const { deps, labelled, world } = ready({ issue: unlabelled(), running: 2 });
    const response = await send(deps);
    expect(response.statusCode).toBe(409);
    expect(bodyOf(response)).toEqual({ error: "busy", running: 2, limit: 2 });
    expect(labelled).toEqual([]);
    // A slot frees up: now it goes.
    world.running = 1;
    expect(bodyOf(await send(deps))).toEqual({ ok: true });
    expect(labelled).toEqual(["issue-uuid-1"]);
  });

  it("sends it however many run, when Settings sets no limit", async () => {
    const { deps, config, labelled } = ready({ issue: unlabelled(), running: 40 });
    delete config.saved["runs-at-once"];
    expect(bodyOf(await send(deps))).toEqual({ ok: true });
    expect(labelled).toEqual(["issue-uuid-1"]);
  });

  it("still says a ticket is with Autopilot already when every slot is in use", async () => {
    const { deps, labelled } = ready({ running: 2 });
    expect(bodyOf(await send(deps))).toEqual({ ok: true, already: true });
    expect(labelled).toEqual([]);
  });

  it("names AWS when ECS cannot count the runs, and changes nothing", async () => {
    const { deps, labelled } = ready({ issue: unlabelled(), ecsError: new Error("AccessDeniedException") });
    const response = await send(deps);
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "AWS" });
    expect(labelled).toEqual([]);
  });

  it("checks the pause switch first", async () => {
    const { deps, config, labelled } = ready({ issue: unlabelled(), running: 2 });
    config.saved.pause = { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() };
    expect(bodyOf(await send(deps))).toEqual({ error: "Autopilot is paused" });
    expect(labelled).toEqual([]);
  });

  it("sends a ticket that only lacks details: Claude asks for them on the session page", async () => {
    for (const description of ["", "Change short_name and name.", `${LONG}\n\nNo word on when it is done.`]) {
      const { deps, labelled } = ready({ issue: { ...unlabelled(), description } });
      const response = await send(deps);
      expect(bodyOf(response), JSON.stringify(description)).toEqual({ ok: true });
      expect(labelled).toEqual(["issue-uuid-1"]);
    }
  });

  it("refuses a ticket a person has in progress, one split into parts, and infrastructure, and labels none", async () => {
    const cases = [
      { issue: { ...unlabelled(), stateType: "started" }, reason: "In progress in Linear" },
      { issue: { ...unlabelled(), children: 3 }, reason: "Split into 3 tickets" },
      { issue: { ...unlabelled(), title: "Move the API behind the new load balancer" }, reason: "Infrastructure work" },
    ];
    for (const { issue, reason } of cases) {
      // Refused before the slots are counted: with every slot in use it still says why.
      const { deps, labelled } = ready({ issue, running: 2 });
      const response = await send(deps);
      expect(response.statusCode, reason).toBe(409);
      expect(bodyOf(response)).toEqual({ error: "the ticket cannot start", reason });
      expect(labelled).toEqual([]);
    }
  });
});

describe("one ticket, for the Send sheet", () => {
  it("says what the ticket is, its repository, and whether Autopilot could take it", async () => {
    const description = `${LONG}\n\nAcceptance criteria:\n- The page shows the form`;
    const lw = linearWorld({
      tickets: { "ENG-616": ticketOf({ identifier: "ENG-616", title: "[FE-RN] Merge the two services", description }) },
    });
    const { deps } = ready({}, lw);
    const response = await http(asApp("GET", "/api/tickets/ENG-616"), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf<TicketView>(response)).toEqual({
      key: "ENG-616",
      title: "[FE-RN] Merge the two services",
      description,
      url: "https://linear.app/acme/issue/ENG-310/add-a-refund-page",
      repo: "mobile",
      readiness: "ready",
      reason: "Has acceptance criteria",
      closed: false,
      labelled: false,
      // Nobody has it, and the caller has no Linear account linked: sending it assigns it to nobody.
      assignee: null,
      assignsYou: false,
      generatedAt: new Date(NOW).toISOString(),
    });
  });

  it("judges a UI ticket that links a design as Home's backlog does: it waits for Figma", async () => {
    const description = `${LONG}\n\nDesign: https://www.figma.com/design/abc123/Orders\n\nAcceptance criteria:\n- The page shows the form`;
    const lw = linearWorld({
      tickets: { "ENG-616": ticketOf({ identifier: "ENG-616", title: "[FE-RN] Merge the two services", description }) },
    });
    const { deps } = ready({}, lw);
    // Settings has no Figma server.
    expect(bodyOf<TicketView>(await http(asApp("GET", "/api/tickets/ENG-616"), deps))).toMatchObject({
      readiness: "needs_input",
      reason: "Has Figma links, but Figma is not connected",
    });
    // Settings cannot be read: not known, and not held back for it.
    deps.ui.store = {
      get: async () => {
        throw new Error("S3 refused config/mcp.json");
      },
      put: async () => undefined,
    };
    expect(bodyOf<TicketView>(await http(asApp("GET", "/api/tickets/ENG-616"), deps))).toMatchObject({
      readiness: "ready",
      reason: "Has Figma links, but Figma could not be checked",
    });
  });

  it("says when it is with Autopilot already, or closed", async () => {
    const lw = linearWorld({ tickets: { "ENG-310": ticketOf({ labels: ["Bug", " Autopilot "], stateType: "completed" }) } });
    const { deps } = ready({}, lw);
    expect(bodyOf<TicketView>(await http(asApp("GET", "/api/tickets/ENG-310"), deps))).toMatchObject({
      repo: null,
      labelled: true,
      closed: true,
      readiness: "needs_input",
    });
  });

  it("is not there for another team's ticket, and says when Linear is down", async () => {
    const lw = linearWorld({ tickets: { "ENG-311": ticketOf({ teamKey: "OPS" }) } });
    const { deps } = ready({}, lw);
    expect((await http(asApp("GET", "/api/tickets/ENG-311"), deps)).statusCode).toBe(404);
    expect((await http(asApp("GET", "/api/tickets/ENG-999"), deps)).statusCode).toBe(404);
    expect((await http(asApp("GET", "/api/tickets/OPS-1"), deps)).statusCode).toBe(404);
    lw.error = new Error("Linear answered 503: Unavailable");
    const down = await http(asApp("GET", "/api/tickets/ENG-311"), deps);
    expect(down.statusCode).toBe(502);
    expect(bodyOf(down)).toEqual({ error: "upstream", connector: "Linear" });
  });
});

describe("Linear's usage", () => {
  it("counts the tickets live against the Free plan, and names who creates them", async () => {
    const { deps, lw } = ready();
    const response = await http(asApp("GET", "/api/linear/usage"), deps);
    expect(response.statusCode).toBe(200);
    expect(bodyOf<LinearUsage>(response)).toEqual({
      used: 173,
      more: false,
      limit: 250,
      creator: "Sample Owner",
      generatedAt: new Date(NOW).toISOString(),
    });
    await http(asApp("GET", "/api/linear/usage"), deps);
    expect(lw.asked).toEqual(["count", "count"]);
  });

  it("fails, so the screen keeps its last count, when Linear cannot count", async () => {
    const { deps } = ready({}, linearWorld({ error: new Error("Linear answered 503: Unavailable") }));
    const response = await http(asApp("GET", "/api/linear/usage"), deps);
    expect(response.statusCode).toBe(502);
    expect(bodyOf(response)).toEqual({ error: "upstream", connector: "Linear" });
  });
});
