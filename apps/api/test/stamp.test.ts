import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { signRunToken, signSession, type RunClaims, type SessionClaims } from "@autopilot/core";
import type { BoardIssue, BoardNote } from "@autopilot/connectors/linear";
import { handle } from "../src/handler";
import { HOME_TTL_MS } from "../src/home";
import * as say from "../src/messages";
import type { Deps, ObjectStorePort, StartJob, WatchJob } from "../src/ports";
import { STAMP_KEY, STAMP_WAIT_MS, sinceChange } from "../src/stamp";
import { DATA_SOURCES, SECURITY_KEYS } from "@autopilot/core/security";
import { BASE, BRANCH, ISSUE, NOW, REPO, RUN_KEY, TASK_ARN, WEBHOOK_SECRET, checkedKey, http, httpEvent, securityObjects, securityPortWith, setup, type World } from "./world";

/**
 * The change stamp (src/stamp.ts): what moves it, what never does, that moving it costs the
 * event it rides on nothing, and that a copy of the function gives no answer it kept from
 * before a move.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };

const sessionFor = (change: Partial<SessionClaims> = {}) =>
  signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600, ...change }, RUN_KEY);

const asApp = (method: string, path: string, body = "", token: string | null = sessionFor()) =>
  httpEvent(method, path, body, {
    origin: ORIGIN,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(body ? { "content-type": "application/json" } : {}),
  });

const bodyOf = (response: { body: string }) => JSON.parse(response.body) as unknown;

/**
 * The bucket as every copy of the function sees it: one store. `asked` lists what was asked
 * of it. `down`: it fails. `hung`: it gives no answer about the stamp.
 */
function bucket() {
  const kept = new Map<string, unknown>();
  const asked: string[] = [];
  const state = { down: false, hung: false };
  const trouble = async (key: string) => {
    if (state.hung && key === STAMP_KEY) await new Promise(() => {});
    if (state.down) throw new Error("S3 is down");
  };
  const objects: ObjectStorePort = {
    getJson: async (key) => {
      asked.push(`read ${checkedKey(key)}`);
      await trouble(key);
      return structuredClone(kept.get(key) ?? null);
    },
    putJson: async (key, value) => {
      asked.push(`write ${checkedKey(key)}`);
      await trouble(key);
      kept.set(key, structuredClone(value));
    },
    uploadUrl: async (key) => (checkedKey(key), "https://example.com/upload"),
    downloadUrl: async (key) => (checkedKey(key), "https://example.com/download"),
  };
  const stamp = () => (kept.get(STAMP_KEY) as { stamp: string } | undefined)?.stamp ?? null;
  const moves = () => asked.filter((what) => what === `write ${STAMP_KEY}`).length;
  return { objects, kept, asked, state, stamp, moves };
}

/** A copy of the function with the web app on, reading and writing `store`. */
function copy(store: ReturnType<typeof bucket>, change: Partial<World> = {}) {
  const made = setup({ web: WEB_ON, ...change });
  made.deps.ui.objects = store.objects;
  return made;
}

const pause = (deps: Deps, paused: unknown, token?: string | null) =>
  http(asApp("POST", "/api/pause", JSON.stringify({ paused }), token), deps);
const stampOf = async (deps: Deps) => (bodyOf(await http(asApp("GET", "/api/stamp"), deps)) as { stamp: string | null }).stamp;

function linearEvent(payload: Record<string, unknown>, secret = WEBHOOK_SECRET, sentAt = NOW - 1_000) {
  const body = JSON.stringify({ webhookTimestamp: sentAt, ...payload });
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  return httpEvent("POST", "/webhooks/linear", body, { "Linear-Signature": signature });
}
const LABEL_ADDED = { type: "Issue", action: "update", data: { id: ISSUE.id }, updatedFrom: { labelIds: ["label-bug"] } };
const STATE_CHANGED = { type: "Issue", action: "update", data: { id: ISSUE.id }, updatedFrom: { stateId: "state-1" } };

const startJob = (change: Partial<StartJob> = {}): StartJob => ({
  kind: "start",
  candidate: { issueId: ISSUE.id, action: "update", previousLabelIds: ["label-bug"] },
  deliveryId: "delivery-1",
  baseUrl: BASE,
  receivedAt: NOW,
  ...change,
});

const watchJob = (change: Partial<WatchJob> = {}): WatchJob => ({
  kind: "watch",
  runId: "0123456789ab",
  issueId: ISSUE.id,
  taskArn: TASK_ARN,
  pass: 1,
  baseUrl: BASE,
  ...change,
});

const claims = (change: Partial<RunClaims> = {}): RunClaims => ({
  v: 1,
  runId: "aaaa11112222",
  issueId: ISSUE.id,
  issueKey: "ENG-42",
  repo: REPO,
  branch: BRANCH,
  exp: NOW / 1000 + 600,
  ...change,
});
const asWorker = (method: string, path: string, body?: unknown) =>
  httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
    authorization: `Bearer ${signRunToken(claims(), RUN_KEY)}`,
  });

/** A ticket on Home whose run has started and not ended, and the stopped task ECS has for it. */
const LOST = "aaaabbbbcccc";
const TASK_ID = "d1a03248dd314679b794e2cea585524b";
const startedNote = (): BoardNote => ({
  id: "note-1",
  body: say.startedComment({ repo: "acme/site", branch: "autopilot/eng-1-x", runId: LOST, taskId: TASK_ID }),
  createdAt: new Date(NOW - 40 * 60_000).toISOString(),
});
const going = (): BoardIssue => ({
  id: "issue-1",
  identifier: "ENG-1",
  title: "[FE-web] Show the total",
  url: "https://linear.app/acme/issue/ENG-1/some-title",
  updatedAt: new Date(NOW - 60_000).toISOString(),
  stateType: "started",
  notes: [startedNote()],
});
const lostTask = () => ({
  taskId: TASK_ID,
  startedBy: "autopilot/eng-1",
  lastStatus: "STOPPED" as const,
  stopCode: "EssentialContainerExited",
  exitCode: 137,
  runId: LOST,
  controlUrl: BASE,
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the change stamp, for an open page", () => {
  it("is none until something changes, then another each time, for one small read of the bucket", async () => {
    const store = bucket();
    const { deps } = copy(store);
    const first = await http(asApp("GET", "/api/stamp"), deps);
    expect(first.statusCode).toBe(200);
    expect(bodyOf(first)).toEqual({ stamp: null });
    expect(first.headers["access-control-allow-origin"]).toBe(ORIGIN);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(store.asked).toEqual([`read ${STAMP_KEY}`]);

    expect((await pause(deps, true)).statusCode).toBe(200);
    const one = await stampOf(deps);
    expect(one).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z [0-9a-f]{12}$/);
    expect(await stampOf(deps)).toBe(one);
    // The clock stands still in these tests: two moves in one moment are still two stamps.
    expect((await pause(deps, false)).statusCode).toBe(200);
    const two = await stampOf(deps);
    expect(two).not.toBe(one);
    expect(store.kept.get(STAMP_KEY)).toEqual({ stamp: two });
  });

  it("is told to a signed-in person on the list only, and the bucket is not read for a call that is not signed in", async () => {
    const store = bucket();
    const { deps } = copy(store);
    expect((await http(asApp("GET", "/api/stamp", "", null), deps)).statusCode).toBe(401);
    expect((await http(asApp("POST", "/api/stamp", "{}"), deps)).statusCode).toBe(405);
    expect(store.asked).toEqual([]);
    // Who may come in is decided after the stamp was looked at: one look, and no answer.
    const refused = await http(asApp("GET", "/api/stamp", "", sessionFor({ id: 7 })), deps);
    expect([refused.statusCode, bodyOf(refused)]).toMatchObject([403, { error: "no access" }]);
    expect(store.asked).toEqual([`read ${STAMP_KEY}`]);
  });

  it("is not told without a bucket or while the bucket cannot be read: the page goes on by its timers", async () => {
    const none = setup({ web: WEB_ON });
    const untold = await http(asApp("GET", "/api/stamp"), none.deps);
    expect(untold.statusCode).toBe(503);
    expect(bodyOf(untold)).toEqual({ error: "the stamp could not be read" });
    // Nothing is moved either, and the action is taken all the same.
    expect((await pause(none.deps, true)).statusCode).toBe(200);
    expect(none.deps.webMemory.stamp).toBeUndefined();
    expect(none.deps.webMemory.changedAt).toBeUndefined();

    const store = bucket();
    const { deps } = copy(store);
    store.state.down = true;
    expect((await http(asApp("GET", "/api/stamp"), deps)).statusCode).toBe(503);
    store.state.down = false;
    expect((await http(asApp("GET", "/api/stamp"), deps)).statusCode).toBe(200);
  });
});

describe("what moves the change stamp", () => {
  it("a person's action in the web app, once it is taken", async () => {
    const store = bucket();
    const { deps, config } = copy(store);
    expect((await pause(deps, true)).statusCode).toBe(200);
    expect(store.moves()).toBe(1);
    // The pause was kept before the stamp moved: a page that reads again finds it.
    expect(config.saved.pause).toMatchObject({ paused: true });
  });

  it("a ticket Linear says changed, whatever the change", async () => {
    const store = bucket();
    const { deps, jobs } = copy(store);
    // Not a label: nothing starts, and the screens that show the ticket still read again.
    expect((await http(linearEvent(STATE_CHANGED), deps)).statusCode).toBe(200);
    expect(jobs).toHaveLength(0);
    expect(store.moves()).toBe(1);
    // The label: the start job is handed on as before.
    expect(bodyOf(await http(linearEvent(LABEL_ADDED), deps))).toEqual({ ok: true, accepted: true });
    expect(jobs).toHaveLength(1);
    expect(store.moves()).toBe(2);
  });

  it("a run that started, and a ticket that was told why none did", async () => {
    const store = bucket();
    const started = copy(store);
    expect(await handle(startJob(), started.deps)).toMatchObject({ outcome: "started" });
    expect(store.moves()).toBe(1);

    const full = copy(store, { running: 2 });
    expect(await handle(startJob(), full.deps)).toMatchObject({ outcome: "rejected" });
    expect(full.comments).toHaveLength(1);
    expect(store.moves()).toBe(2);
  });

  it("a worker that is up, and a worker's result", async () => {
    const store = bucket();
    const { deps, comments } = copy(store);
    expect((await http(asWorker("POST", "/runs/input"), deps)).statusCode).toBe(200);
    expect(store.moves()).toBe(1);
    const result = { status: "no_changes", summary: "Nothing to change." };
    expect((await http(asWorker("POST", "/runs/result", result), deps)).statusCode).toBe(200);
    expect(comments).toHaveLength(1);
    expect(store.moves()).toBe(2);
  });

  it("the watcher's word on a ticket that its run's task stopped", async () => {
    const store = bucket();
    const { deps, comments } = copy(store, { taskState: { lastStatus: "STOPPED", stopCode: "TaskFailedToStart" } });
    await handle(watchJob(), deps);
    expect(comments).toHaveLength(1);
    expect(store.moves()).toBe(1);
    // The ticket has it: the next pass writes nothing, and moves nothing.
    await handle(watchJob(), deps);
    expect(comments).toHaveLength(1);
    expect(store.moves()).toBe(1);
  });

  it("the tick's word, and Home's, on a ticket whose run was lost", async () => {
    const store = bucket();
    const ticked = copy(store, { board: [going()], recentTasks: [lostTask()] });
    expect(await handle({ autopilot: "tick" }, ticked.deps)).toEqual({ outcome: "tick: ENG-1 said stopped" });
    expect(ticked.comments).toHaveLength(1);
    expect(store.moves()).toBe(1);

    const home = copy(store, { board: [going()], recentTasks: [lostTask()] });
    expect((await http(asApp("GET", "/api/home"), home.deps)).statusCode).toBe(200);
    expect(home.comments).toHaveLength(1);
    expect(store.moves()).toBe(2);
  });
});

describe("what never moves the change stamp", () => {
  it("a read, however often", async () => {
    const store = bucket();
    const { deps } = copy(store, { board: [going()] });
    for (const path of ["/api/home", "/api/shell", "/api/development/tickets", "/api/stamp", "/api/session"]) {
      expect((await http(asApp("GET", path), deps)).statusCode, path).toBe(200);
    }
    expect((await handle({ autopilot: "tick" }, deps)) as unknown).toEqual({ outcome: "tick" });
    expect(store.moves()).toBe(0);
  });

  it("an action that was refused, or that nobody on the list took", async () => {
    const store = bucket();
    const { deps } = copy(store);
    expect((await pause(deps, "yes")).statusCode).toBe(400);
    expect((await http(asApp("POST", "/api/pause", "{paused"), deps)).statusCode).toBe(400);
    expect((await pause(deps, true, null)).statusCode).toBe(401);
    expect((await pause(deps, true, sessionFor({ id: 7 }))).statusCode).toBe(403);
    expect((await http(asApp("POST", "/auth/sign-out"), deps)).statusCode).toBe(204);
    expect(store.moves()).toBe(0);
  });

  it("a delivery that is not Linear's, or an old one sent again", async () => {
    const store = bucket();
    const { deps } = copy(store);
    expect((await http(linearEvent(STATE_CHANGED, "another-secret"), deps)).statusCode).toBe(401);
    expect(bodyOf(await http(linearEvent(STATE_CHANGED, WEBHOOK_SECRET, NOW - 5 * 60_000), deps))).toMatchObject({ ignored: "the delivery is older than a minute" });
    expect(store.moves()).toBe(0);
  });

  it("a start job that did nothing", async () => {
    const store = bucket();
    const { deps, comments } = copy(store, { issue: { ...ISSUE, labels: [] } });
    expect(await handle(startJob(), deps)).toMatchObject({ outcome: "ignored" });
    expect(comments).toHaveLength(0);
    expect(store.moves()).toBe(0);
  });

  it("a worker's call for a token, one that was refused, and a watcher that found the task going", async () => {
    const store = bucket();
    const { deps, comments, jobs } = copy(store);
    expect((await http(asWorker("POST", "/runs/token"), deps)).statusCode).toBe(200);
    expect((await http(asWorker("POST", "/runs/result", { status: "no such status" }), deps)).statusCode).toBe(400);
    expect((await http(httpEvent("POST", "/runs/input"), deps)).statusCode).toBe(401);
    // The watcher's clock moves only when it waits: its pass ends, and the task is still going.
    let clock = NOW;
    deps.now = () => clock;
    deps.sleep = async (ms) => void (clock += ms);
    await handle(watchJob(), deps);
    expect(jobs).toEqual([watchJob({ pass: 2 })]);
    expect(comments).toHaveLength(0);
    expect(store.moves()).toBe(0);
  });
});

describe("moving the change stamp", () => {
  it("never fails the event it rides on", async () => {
    const store = bucket();
    const { deps, config, jobs } = copy(store);
    store.state.down = true;
    expect(bodyOf(await http(linearEvent(LABEL_ADDED), deps))).toEqual({ ok: true, accepted: true });
    expect(jobs).toHaveLength(1);
    expect(await handle(startJob(), deps)).toMatchObject({ outcome: "started" });
    expect((await http(asWorker("POST", "/runs/input"), deps)).statusCode).toBe(200);
    expect((await pause(deps, true)).statusCode).toBe(200);
    expect(config.saved.pause).toMatchObject({ paused: true });
    // A read goes on too, with what the copy knows.
    expect((await http(asApp("GET", "/api/home"), deps)).statusCode).toBe(200);
    expect(store.kept.has(STAMP_KEY)).toBe(false);
  });

  it("holds it up for a moment at most, when the bucket gives no answer", async () => {
    vi.useFakeTimers();
    const store = bucket();
    const { deps, config } = copy(store);
    store.state.hung = true;
    // A read waits for its look at the stamp; a write for its look, and its move once it is done.
    for (const [call, looks] of [[() => pause(deps, true), 2], [() => http(asApp("GET", "/api/shell"), deps), 1]] as const) {
      let answered: { statusCode: number } | undefined;
      void call().then((response) => (answered = response));
      await vi.advanceTimersByTimeAsync(looks * STAMP_WAIT_MS - 1);
      expect(answered).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(answered?.statusCode).toBe(200);
    }
    expect(config.saved.pause).toMatchObject({ paused: true });
    expect(STAMP_WAIT_MS).toBeLessThanOrEqual(500);
  });
});

describe("a copy of the function, when the stamp has moved", () => {
  /** How often each was asked of Linear and GitHub. */
  const count = (asked: readonly string[], what: string) => asked.filter((one) => one.startsWith(what)).length;

  /** Two copies with one bucket and one clock, which the test moves. */
  function copies() {
    const store = bucket();
    const clock = { at: NOW };
    const here = copy(store, { board: [going()] });
    const there = copy(store);
    here.deps.now = () => clock.at;
    there.deps.now = () => clock.at;
    const home = async () => expect((await http(asApp("GET", "/api/home"), here.deps)).statusCode).toBe(200);
    return { store, clock, here, there, home };
  }

  it("gives Home, the tickets and GitHub's numbers again as kept while nothing has changed", async () => {
    const { clock, here, home } = copies();
    await home();
    expect(count(here.asked, "linear board")).toBe(1);
    clock.at += 1_000;
    await home();
    expect((await http(asApp("GET", "/api/development/tickets"), here.deps)).statusCode).toBe(200);
    expect(count(here.asked, "linear board")).toBe(1);
    expect(count(here.asked, "linear open")).toBe(1);
    expect(count(here.asked, "github count")).toBe(3);
  });

  it("reads them again once another copy has moved the stamp, however young they are", async () => {
    const { clock, here, there, home } = copies();
    await home();
    clock.at += 1_000;
    // A person pauses Autopilot, and another copy of the function takes the call.
    expect((await pause(there.deps, true)).statusCode).toBe(200);
    clock.at += 1_000;
    expect(clock.at - NOW).toBeLessThan(HOME_TTL_MS);
    await home();
    expect(count(here.asked, "linear board")).toBe(2);
    expect(count(here.asked, "linear open")).toBe(2);
    expect(count(here.asked, "github count")).toBe(6);
    // What was read since the move is kept again.
    clock.at += 1_000;
    await home();
    expect((await http(asApp("GET", "/api/development/tickets"), here.deps)).statusCode).toBe(200);
    expect(count(here.asked, "linear board")).toBe(2);
    expect(count(here.asked, "linear open")).toBe(2);
  });

  it("reads them again after a move of its own", async () => {
    const { clock, here, home } = copies();
    await home();
    clock.at += 1_000;
    expect((await http(linearEvent(STATE_CHANGED, WEBHOOK_SECRET, clock.at - 1_000), here.deps)).statusCode).toBe(200);
    clock.at += 1_000;
    await home();
    expect(count(here.asked, "linear board")).toBe(2);
    expect((await http(asApp("GET", "/api/development/tickets"), here.deps)).statusCode).toBe(200);
    expect(count(here.asked, "linear open")).toBe(2);
  });

  it("goes on with what it kept while it cannot look at the stamp", async () => {
    const { store, clock, here, there, home } = copies();
    await home();
    clock.at += 1_000;
    expect((await pause(there.deps, true)).statusCode).toBe(200);
    store.state.down = true;
    clock.at += 1_000;
    await home();
    expect(count(here.asked, "linear board")).toBe(1);
    // It looks again at the next read, and finds the move.
    store.state.down = false;
    clock.at += 1_000;
    await home();
    expect(count(here.asked, "linear board")).toBe(2);
  });

  it("looks at it before a write as before a read, so that a write is not let in on what it kept from before", async () => {
    const { store, clock, here, there } = copies();
    clock.at += 1_000;
    expect((await pause(there.deps, true)).statusCode).toBe(200);
    store.asked.length = 0;
    clock.at += 1_000;
    expect((await pause(here.deps, false)).statusCode).toBe(200);
    expect(store.asked[0]).toBe(`read ${STAMP_KEY}`);
    expect(store.asked.at(-1)).toBe(`write ${STAMP_KEY}`);
    // The stamp's own route looks for itself, once.
    store.asked.length = 0;
    await stampOf(here.deps);
    expect(store.asked).toEqual([`read ${STAMP_KEY}`]);
  });

  it("reads Home once for the frame, whose cards and count ask for it in the same moment", async () => {
    const { clock, here, there } = copies();
    const shell = async () => expect((await http(asApp("GET", "/api/shell"), here.deps)).statusCode).toBe(200);
    await shell();
    expect(count(here.asked, "linear board")).toBe(1);
    clock.at += 1_000;
    expect((await pause(there.deps, true)).statusCode).toBe(200);
    clock.at += 1_000;
    await shell();
    expect(count(here.asked, "linear board")).toBe(2);
  });

  it("tells an answer from after the last change it knows of, by its own clock alone", () => {
    const { deps } = setup();
    expect(sinceChange(deps, 0)).toBe(true);
    deps.webMemory.changedAt = NOW;
    expect(sinceChange(deps, NOW - 1)).toBe(false);
    // Read in the very moment the change was learned: after it, since a copy looks first.
    expect(sinceChange(deps, NOW)).toBe(true);
    expect(sinceChange(deps, NOW + 1)).toBe(true);
  });
});

describe("Security's writes and the change stamp", () => {
  const SHOP = { id: 4711, owner: "acme", name: "shop", fullName: "acme/shop", defaultBranch: "main", private: true, archived: false, installationId: 9, language: null, pushedAt: null };
  /** A copy whose Security keeps its documents in a bucket of its own, with the GitHub App seeing `shop`. */
  function secured(store: ReturnType<typeof bucket>) {
    const made = copy(store);
    const security = securityObjects();
    made.deps.ui.security = securityPortWith(security, [SHOP], { head: async () => "1".repeat(40) });
    made.deps.webMemory.callbackBase = BASE;
    // Fresh vulnerability data: the tick scans at once rather than gathering first.
    const at = new Date(NOW).toISOString();
    security.saved.set(SECURITY_KEYS.data, { v: 1, version: "20270101T000000Z", builtAt: at, runId: "0123456789ab", sources: DATA_SOURCES.map((name) => ({ name, ok: true, at, records: 1, note: "" })), pieces: [] });
    return { ...made, security };
  }

  it("moves on a save of Security's settings, which is a PUT", async () => {
    const store = bucket();
    const { deps } = secured(store);
    const body = JSON.stringify({ when: { schedule: { every: "week", hour: 6, weekday: 1 }, onPull: true }, each: [], autoTicket: { on: false }, sources: [] });
    expect((await http(asApp("PUT", "/api/security/settings", body), deps)).statusCode).toBe(200);
    expect(store.moves()).toBe(1);
  });

  it("moves when the tick starts a scan, and not on a tick that changes nothing shown", async () => {
    const store = bucket();
    const { deps, security } = secured(store);
    // Never scanned: the schedule starts its first scan at once.
    expect(String(((await handle({ autopilot: "tick" }, deps)) as { outcome: string }).outcome)).toContain("acme/shop");
    expect(security.saved.get(SECURITY_KEYS.summary)).toBeTruthy();
    expect(store.moves()).toBe(1);
    // The scan is going: the next tick starts nothing, and writes nothing a page shows.
    await handle({ autopilot: "tick" }, deps);
    expect(store.moves()).toBe(1);
  });

  it("never moves on a read of Security's pages", async () => {
    const store = bucket();
    const { deps } = secured(store);
    for (const path of ["/api/security/findings", "/api/security/repositories", "/api/security/settings"]) {
      expect((await http(asApp("GET", path), deps)).statusCode, path).toBe(200);
    }
    expect(store.moves()).toBe(0);
  });

  it("does not hold up or fail the write it rides on when the bucket will not take the stamp", async () => {
    const store = bucket();
    const { deps, security } = secured(store);
    store.state.down = true;
    await handle({ autopilot: "tick" }, deps);
    // The scan was claimed all the same.
    expect((security.saved.get(SECURITY_KEYS.summary) as { repositories: Record<string, { going: unknown }> }).repositories["4711"]?.going).toBeTruthy();
  });
});
