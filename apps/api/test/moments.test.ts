import { describe, expect, it } from "vitest";
import { signRunToken, type FeatureDetail, type RunClaims, type TicketGate } from "@autopilot/core";
import * as say from "../src/messages";
import { workerDidNotStartComment, workerWentQuietComment } from "../src/messages";
import { runStartJob } from "../src/start";
import { tick } from "../src/tick";
import { sayItStopped } from "../src/watch";
import {
  ALERTED_KEY,
  LOOK_BUDGET_MS,
  LOOK_GAP_MS,
  PAGES_PER_TICK,
  QUIET_STOPS,
  ALERT_RETRY_MS,
  RETRY_BUDGET_MS,
  askAgainAfter,
  retryAlerts,
  stopAlert,
  watchReady,
  type ReadyLook,
} from "../src/web/alerts/moments";
import { PUSH_LIST_KEY } from "../src/web/alerts/push";
import { browserKeys, pushing } from "./push-support";
import { BASE, BRANCH, ISSUE_ID, NOW, REPO, RUN_KEY, http, httpEvent, noted, setup, type World } from "./world";

/**
 * The alerts besides Claude's asks: a run that stopped and waits on a person without having
 * asked, and a ticket that became ready to merge. Each once, only to the allowed accounts'
 * browsers, and not for what already waited when they went live.
 */

const ORIGIN = "https://autopilot.example.test";
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const RUN = "0123456789ab";

const claims = (): RunClaims => ({
  v: 1,
  runId: RUN,
  issueId: ISSUE_ID,
  issueKey: "ENG-42",
  repo: REPO,
  branch: BRANCH,
  exp: NOW / 1000 + 600,
});

const asWorker = (path: string, body: unknown) =>
  httpEvent("POST", path, JSON.stringify(body), {
    authorization: `Bearer ${signRunToken(claims(), RUN_KEY)}`,
    "content-type": "application/json",
  });

const failed = { status: "failed", summary: "The tests did not pass." };

describe("a run that stopped and waits on a person", () => {
  it("is pushed once, naming the ticket and why, to be seen on the ticket's page", async () => {
    const { deps, comments } = setup({ web: WEB_ON });
    const push = pushing(deps);
    expect((await http(asWorker("/runs/result", failed), deps)).statusCode).toBe(200);
    expect(comments).toHaveLength(1);
    expect(push.sent).toHaveLength(1);
    expect(push.read(0)).toEqual({
      v: 1,
      id: `stop:${RUN}`,
      title: "A run stopped on ENG-42",
      body: "The run could not finish. Open the ticket to see why and try again.",
      path: "/features/ENG-42",
    });
    // The worker asks again when it did not hear back: the ticket may say it twice, the alert comes once.
    await http(asWorker("/runs/result", failed), deps);
    expect(push.sent).toHaveLength(1);
    expect((push.objects.saved.get(ALERTED_KEY) as { ids: string[] }).ids).toEqual([`stop:${RUN}`]);
  });

  it("says a run out of time as such", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    await http(asWorker("/runs/result", { status: "timed_out", summary: "Out of time." }), deps);
    expect(push.read(0).body).toBe("The run stopped at its time limit. Open the ticket to see why and try again.");
  });

  it("is not pushed when its pull request was merged or closed on GitHub: that is finished business", () => {
    expect(QUIET_STOPS).toContain("pull_over");
    for (const state of ["merged", "closed", null] as const) {
      const note = say.pullOverComment(RUN, { url: `https://github.com/${REPO}/pull/7`, state, by: "octo-cat" });
      expect(stopAlert("ENG-42", note)).toBeNull();
    }
  });

  it("is not pushed when a person pressed Stop", async () => {
    expect(QUIET_STOPS).toContain("stopped");
    const { deps, comments } = setup({ web: WEB_ON, taskState: { lastStatus: "STOPPED", stopCode: "UserInitiated" } });
    const push = pushing(deps);
    await http(asWorker("/runs/result", { ...failed, stopped: true }), deps);
    expect(comments[0]).toMatch(/stopped this run before it finished/);
    expect(push.sent).toHaveLength(0);
  });

  it("is pushed when a run finished without changing anything, and the ticket waits on nobody else", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    await http(asWorker("/runs/result", { status: "no_changes", summary: "Nothing to do." }), deps);
    expect(push.read(0)).toMatchObject({
      id: `stop:${RUN}`,
      title: "Nothing changed on ENG-42",
      body: "The run on ENG-42 finished without changing anything. Open the ticket to see why and try again.",
    });
    // A ticket that goes on (a part of its plan comes next, or its pull request waits) is no stop.
    const done = `**Autopilot** finished without changing any files.\n\nRun ${RUN} ended.`;
    expect(stopAlert("ENG-42", done)).not.toBeNull();
    expect(stopAlert("ENG-42", done, { goesOn: true })).toBeNull();
  });

  it("is not pushed for a run that opened a pull request: that alerts when it is ready to merge", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    await http(
      asWorker("/runs/result", { status: "pr_opened", summary: "Done.", prUrl: `https://github.com/${REPO}/pull/7` }),
      deps,
    );
    expect(push.sent).toHaveLength(0);
  });

  it("is pushed when a start was refused, with the reason in a few words", async () => {
    const { deps } = setup({ web: WEB_ON, running: 5 });
    const push = pushing(deps);
    const job = { kind: "start" as const, candidate: { issueId: ISSUE_ID, action: "update" as const, previousLabelIds: ["label-bug"] }, deliveryId: "delivery-1", baseUrl: BASE, receivedAt: NOW };
    expect((await runStartJob(job, deps)).outcome).toBe("rejected");
    expect(push.sent).toHaveLength(1);
    expect(push.read(0)).toMatchObject({
      title: "ENG-42 did not start",
      body: "5 runs are in progress and the limit is 2. Open the ticket to see why.",
      path: "/features/ENG-42",
    });
    expect(push.read(0).id).toMatch(/^start:[0-9a-f]{12}$/);
  });

  it("is not pushed for a start that waits on nobody: a run goes already, the plan waits on a merge, or a person took the label off", () => {
    const run = "c".repeat(12);
    expect(stopAlert("ENG-42", say.pausedComment(run))).toMatchObject({ body: "It is paused in the web app. Open the ticket to see why." });
    expect(stopAlert("ENG-42", say.couldNotStartComment(run, "ECS said no."))).toMatchObject({ title: "ENG-42 did not start" });
    expect(stopAlert("ENG-42", say.labelGoneComment(run))).toBeNull();
    expect(stopAlert("ENG-42", say.planWaitingComment(run))).toBeNull();
    // A run starting is no alert at all.
    expect(stopAlert("ENG-42", say.startedComment({ repo: REPO, branch: BRANCH, runId: run, taskId: null } as never))).toBeNull();
  });

  it("is pushed once as a question when Claude asked: not a second time as a stop", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    await http(
      asWorker("/runs/result", {
        status: "blocked",
        summary: "Claude Code needs answers before it can write the export.",
        details: ["Which format should the export use?"],
      }),
      deps,
    );
    expect(push.sent).toHaveLength(1);
    expect(push.read(0).title).toBe("Claude asks on ENG-42");
  });

  it("waits while Autopilot starts the run again by itself, and alerts once it will not", () => {
    const state = { lastStatus: "STOPPED", stopCode: "SpotInterruption" };
    expect(stopAlert("ENG-42", workerWentQuietComment(RUN, state, "again", true))).toBeNull();
    expect(stopAlert("ENG-42", workerWentQuietComment(RUN, state, "once_already", true))).toMatchObject({
      id: `stop:${RUN}`,
      body: "The run stopped without reporting a result. Open the ticket to see why and try again.",
    });
    expect(stopAlert("ENG-42", workerDidNotStartComment(RUN, { lastStatus: "STOPPED", stopCode: "TaskFailedToStart" }))).toMatchObject({
      body: "The run's worker did not start. Open the ticket to see why and try again.",
    });
  });

  it("is pushed by whoever finds the run's task stopped without a word, with the ticket's key looked up", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    // The worker died, and this run was itself started again once: nothing starts it a third time.
    const died = { lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 137 };
    await sayItStopped({ runId: RUN, issueId: ISSUE_ID }, died, deps, { claim: true });
    expect(push.sent).toHaveLength(1);
    expect(push.read(0)).toMatchObject({ id: `stop:${RUN}`, title: "A run stopped on ENG-42", path: "/features/ENG-42" });
  });

  it("is not pushed when the task was stopped by a person", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    await sayItStopped({ runId: RUN, issueId: ISSUE_ID }, { lastStatus: "STOPPED", stopCode: "UserInitiated" }, deps, { claim: true });
    expect(push.sent).toHaveLength(0);
  });

  it("goes only to the allowed accounts' browsers", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps, 201, { login: "alice", accountId: 777 });
    await http(asWorker("/runs/result", failed), deps);
    expect(push.sent).toHaveLength(0);
    expect(noted(deps)).toContain(`push | stop:${RUN}: 0 sent, 1 forgotten: not one of the allowed accounts`);
  });

  it("claims nothing while no browser takes alerts", async () => {
    const { deps } = setup({ web: WEB_ON });
    const push = pushing(deps);
    push.objects.saved.set(PUSH_LIST_KEY, { v: 1, browsers: [] });
    await http(asWorker("/runs/result", failed), deps);
    expect(push.objects.saved.has(ALERTED_KEY)).toBe(false);
  });
});

describe("a ticket that becomes ready to merge", () => {
  const MIN = 60_000;
  const gate = (key: string, minutesAgo = 5): TicketGate => ({
    id: `${key}:run-${key}`,
    kind: "ready_to_merge",
    ticketKey: key,
    ticketTitle: `The ${key} feature`,
    ticketUrl: `https://linear.app/acme/issue/${key}`,
    repo: "backend",
    detail: "Pull request #31 in api is open.",
    action: { label: "Review pull request", href: "https://github.com/x/y/pull/31" },
    waitingSince: new Date(NOW - minutesAgo * MIN).toISOString(),
  });
  type Offer = FeatureDetail["can"]["merge"];
  const one = (sha: string): Offer => [{ repo: "acme/api", number: 31, sha }];

  /**
   * A tick's look with Home's cards, each ticket's list word (`sigs`, by key; null: not read) and
   * page offer as set; counts the page reads. `slow` is how long each page read takes.
   */
  function looking(
    deps: { now: () => number },
    gates: TicketGate[],
    offers: Record<string, Offer | null>,
    sigs: Record<string, string | null> = {},
    slow?: (ms: number) => void,
  ) {
    const reads = { home: 0, pages: [] as string[] };
    const look: ReadyLook = {
      home: async () => {
        reads.home += 1;
        return { gates };
      },
      signature: async (_deps, card) => (card.ticketKey in sigs ? sigs[card.ticketKey]! : "same"),
      offer: async (_deps, key) => {
        reads.pages.push(key);
        slow?.(4_000);
        return offers[key] ?? [];
      },
    };
    void deps;
    return { look, reads };
  }

  /** A world with one browser, and a clock the test moves. */
  function made() {
    const world = setup({ web: WEB_ON });
    let now = NOW;
    world.deps.now = () => now;
    const push = pushing(world.deps);
    return { ...world, push, later: (ms: number) => (now += ms) };
  }

  it("alerts nothing at the first look: what is ready then was already waiting", async () => {
    const { deps, push, later } = made();
    const { look } = looking(deps, [gate("ENG-7")], { "ENG-7": one("a".repeat(40)) });
    expect(await watchReady(deps, look)).toBe("");
    expect(push.sent).toHaveLength(0);
    expect(noted(deps)).toContain("push | 1 ready to merge already: taken note of, not alerted");
    later(MIN);
    expect(await watchReady(deps, look)).toBe("");
    expect(push.sent).toHaveLength(0);
  });

  it("alerts once when a ticket becomes ready after the first look, naming it, to the ticket's page", async () => {
    const { deps, push, later } = made();
    const offers: Record<string, Offer | null> = { "ENG-7": [] };
    const { look, reads } = looking(deps, [gate("ENG-7")], offers);
    await watchReady(deps, look);
    // Its checks end on GitHub.
    offers["ENG-7"] = one("a".repeat(40));
    later(MIN);
    expect(await watchReady(deps, look)).toBe("alerted ENG-7 ready to merge");
    expect(push.sent).toHaveLength(1);
    expect(push.read(0)).toMatchObject({ title: "ENG-7 is ready to merge", body: "The ENG-7 feature", path: "/features/ENG-7" });
    // Offered to merge, and its list unchanged: its page is not read again, however long it waits.
    for (let n = 0; n < 5; n++) {
      later(30 * MIN);
      await watchReady(deps, look);
    }
    expect(push.sent).toHaveLength(1);
    expect(reads.pages).toHaveLength(2);
  });

  it("reads the page again when the list shows a new commit, and alerts that commit once ready", async () => {
    const { deps, push, later } = made();
    const offers: Record<string, Offer | null> = {};
    const sigs: Record<string, string | null> = { "ENG-7": "a" };
    const { look, reads } = looking(deps, [gate("ENG-7")], offers, sigs);
    await watchReady(deps, look);
    offers["ENG-7"] = one("a".repeat(40));
    later(MIN);
    await watchReady(deps, look);
    later(MIN);
    await watchReady(deps, look);
    expect(reads.pages).toHaveLength(2);
    sigs["ENG-7"] = "b";
    offers["ENG-7"] = one("b".repeat(40));
    later(MIN);
    await watchReady(deps, look);
    expect(reads.pages).toHaveLength(3);
    expect(push.sent).toHaveLength(2);
    expect(push.read(0).id).not.toBe(push.read(1).id);
  });

  it("asks about a ticket not ready yet each minute, then every five, then every thirty", () => {
    const notReady = { ready: false, sig: "a" };
    expect(askAgainAfter(notReady, 10 * MIN)).toBe(MIN);
    expect(askAgainAfter(notReady, 60 * MIN)).toBe(5 * MIN);
    expect(askAgainAfter(notReady, 3 * 60 * MIN)).toBe(30 * MIN);
    // Offered to merge: only a new commit brings it back, unless its list cannot be read.
    expect(askAgainAfter({ ready: true, sig: "a" }, 10 * MIN)).toBeNull();
    expect(askAgainAfter({ ready: true, sig: null }, 10 * MIN)).toBe(5 * MIN);
    expect(askAgainAfter({ ready: true, sig: null }, 3 * 60 * MIN)).toBe(30 * MIN);
  });

  it("reads at most three pages in one tick, the never-asked first, and the rest in the next minutes", async () => {
    const { deps, later } = made();
    const cards = ["ENG-1", "ENG-2", "ENG-3", "ENG-4", "ENG-5"].map((key) => gate(key));
    const { look, reads } = looking(deps, cards, {});
    await watchReady(deps, look);
    expect(reads.pages).toEqual(["ENG-1", "ENG-2", "ENG-3"].slice(0, PAGES_PER_TICK));
    later(MIN);
    await watchReady(deps, look);
    // Never asked come first, then the one asked longest ago.
    expect(reads.pages.slice(3)).toEqual(["ENG-4", "ENG-5", "ENG-1"]);
  });

  it("starts no page read once the look has taken ten seconds", async () => {
    const { deps, later } = made();
    const cards = ["ENG-1", "ENG-2", "ENG-3"].map((key) => gate(key));
    // Each page read takes four seconds: the third would start past ten.
    const { look, reads } = looking(deps, cards, {}, {}, (ms) => later(ms));
    await watchReady(deps, look);
    expect(LOOK_BUDGET_MS).toBe(10_000);
    expect(reads.pages).toEqual(["ENG-1", "ENG-2", "ENG-3"]);
    const slower = looking(deps, ["ENG-8", "ENG-9", "ENG-10"].map((key) => gate(key)), {}, {}, (ms) => later(ms + 2_000));
    later(MIN);
    await watchReady(deps, slower.look);
    expect(slower.reads.pages).toEqual(["ENG-8", "ENG-9"]);
  });

  it("keeps when each page was read in the bucket, so a copy that just started does not ask everything again", async () => {
    const first = made();
    const cards = [gate("ENG-1"), gate("ENG-2")];
    await watchReady(first.deps, looking(first.deps, cards, {}).look);
    const asked = (first.push.objects.saved.get(ALERTED_KEY) as { asked: Record<string, unknown> }).asked;
    expect(Object.keys(asked)).toEqual([cards[0]!.id, cards[1]!.id]);
    // A second copy, with nothing in its memory, half a minute on: nothing is due.
    const second = setup({ web: WEB_ON });
    second.deps.now = () => NOW + 30_000;
    second.deps.ui.alerts = first.deps.ui.alerts;
    const again = looking(second.deps, cards, {});
    await watchReady(second.deps, again.look);
    expect(again.reads.pages).toEqual([]);
  });

  it("alerts a ticket that spans repositories once, when the whole of it may be merged", async () => {
    const { deps, push, later } = made();
    const offers: Record<string, Offer | null> = {};
    const { look } = looking(deps, [gate("ENG-310")], offers);
    await watchReady(deps, look);
    // One part is ready and the other's checks still run: the page offers nothing yet.
    later(MIN);
    await watchReady(deps, look);
    offers["ENG-310"] = [
      { repo: "acme/api", number: 31, sha: "a".repeat(40) },
      { repo: "acme/site", number: 48, sha: "b".repeat(40), failedChecks: ["lint"] },
    ];
    later(MIN);
    await watchReady(deps, look);
    expect(push.sent).toHaveLength(1);
    expect(push.read(0).body).toBe("The ENG-310 feature A check failed: look before you merge.");
  });

  it("is claimed once, however many copies of the function look", async () => {
    const first = made();
    const offers: Record<string, Offer | null> = {};
    const { look } = looking(first.deps, [gate("ENG-7")], offers);
    await watchReady(first.deps, look);
    offers["ENG-7"] = one("a".repeat(40));
    first.later(MIN);
    const second = setup({ web: WEB_ON });
    second.deps.now = first.deps.now;
    second.deps.ui.alerts = first.deps.ui.alerts;
    await Promise.all([watchReady(first.deps, look), watchReady(second.deps, look)]);
    expect(first.push.sent).toHaveLength(1);
  });

  it("starts afresh after a long gap: what became ready meanwhile was already waiting", async () => {
    const { deps, push, later } = made();
    const offers: Record<string, Offer | null> = {};
    const { look } = looking(deps, [gate("ENG-7")], offers);
    await watchReady(deps, look);
    offers["ENG-7"] = one("a".repeat(40));
    later(LOOK_GAP_MS);
    await watchReady(deps, look);
    expect(push.sent).toHaveLength(0);
  });

  it("reads nothing while no browser takes alerts", async () => {
    const { deps, push } = made();
    push.objects.saved.set(PUSH_LIST_KEY, { v: 1, browsers: [] });
    const { look, reads } = looking(deps, [gate("ENG-7")], { "ENG-7": one("a".repeat(40)) });
    await watchReady(deps, look);
    expect(reads.home).toBe(0);
    expect(push.objects.saved.has(ALERTED_KEY)).toBe(false);
  });

  it("goes only to the allowed accounts' browsers", async () => {
    const world = setup({ web: WEB_ON });
    let now = NOW;
    world.deps.now = () => now;
    const push = pushing(world.deps, 201, { login: "alice", accountId: 777 });
    const offers: Record<string, Offer | null> = {};
    const { look } = looking(world.deps, [gate("ENG-7")], offers);
    await watchReady(world.deps, look);
    offers["ENG-7"] = one("a".repeat(40));
    now += MIN;
    await watchReady(world.deps, look);
    expect(push.sent).toHaveLength(0);
  });

  it("is looked for by the tick, and not by a copy that has not read the team yet", async () => {
    const { deps, push } = made();
    expect(await tick(deps)).toEqual({ outcome: "tick" });
    expect(push.objects.saved.has(ALERTED_KEY)).toBe(true);
    const unread = made();
    expect(await tick(unread.deps, { teamKnown: false })).toEqual({ outcome: "tick: team not read yet" });
    expect(unread.push.objects.saved.has(ALERTED_KEY)).toBe(false);
  });
});

describe("an alert no push service took", () => {
  const MIN = 60_000;
  const alerted = (objects: { saved: Map<string, unknown> }) =>
    objects.saved.get(ALERTED_KEY) as { ids: string[]; pending?: Record<string, unknown> };

  /** A world with one browser whose push service answers what `answers` says next, and a clock the test moves. */
  function made(answers: number[]) {
    const world = setup({ web: WEB_ON });
    let now = NOW;
    world.deps.now = () => now;
    const push = pushing(world.deps, () => answers.shift() ?? 201);
    return { ...world, push, later: (ms: number) => (now += ms) };
  }

  it("is tried again the next minute when the push service did not take it, and counts as given once it does", async () => {
    const { deps, push, later } = made([503]);
    await http(asWorker("/runs/result", failed), deps);
    expect(push.sent).toHaveLength(1);
    expect(alerted(push.objects).ids).toEqual([]);
    later(MIN);
    expect(await retryAlerts(deps)).toBe(`alerted stop:${RUN} again`);
    expect(push.sent).toHaveLength(2);
    expect(push.read(1).id).toBe(`stop:${RUN}`);
    expect(alerted(push.objects).ids).toEqual([`stop:${RUN}`]);
    expect(alerted(push.objects).pending ?? {}).toEqual({});
    // Given: never again, however often the tick looks or the worker reports.
    later(MIN);
    await retryAlerts(deps);
    await http(asWorker("/runs/result", failed), deps);
    expect(push.sent).toHaveLength(2);
  });

  it("is kept to try again when the list of browsers could not be read at the stop", async () => {
    const { deps, push, later } = made([]);
    // S3 does not answer for the list while the stop is said, and does again a minute on.
    let down = true;
    const read = push.objects.getJsonTagged;
    push.objects.getJsonTagged = async (key) => {
      if (down && key === PUSH_LIST_KEY) throw new Error("S3 timed out");
      return await read(key);
    };
    expect((await http(asWorker("/runs/result", failed), deps)).statusCode).toBe(200);
    expect(push.sent).toHaveLength(0);
    expect(Object.keys(alerted(push.objects).pending ?? {})).toEqual([`stop:${RUN}`]);
    down = false;
    later(MIN);
    expect(await retryAlerts(deps)).toBe(`alerted stop:${RUN} again`);
    expect(push.sent).toHaveLength(1);
    expect(push.read(0).id).toBe(`stop:${RUN}`);
    expect(alerted(push.objects).ids).toEqual([`stop:${RUN}`]);
  });

  it("is tried by the tick", async () => {
    const { deps, push, later } = made([0]);
    await http(asWorker("/runs/result", failed), deps);
    later(MIN);
    await tick(deps);
    expect(push.sent).toHaveLength(2);
    expect(alerted(push.objects).ids).toEqual([`stop:${RUN}`]);
  });

  it("is given up ten minutes after it was first tried: an alert about something long past is noise", async () => {
    const { deps, push, later } = made(Array.from({ length: 20 }, () => 500));
    await http(asWorker("/runs/result", failed), deps);
    for (let minute = 1; minute < 10; minute++) {
      later(MIN);
      await retryAlerts(deps);
    }
    expect(push.sent).toHaveLength(10);
    later(MIN);
    await retryAlerts(deps);
    expect(ALERT_RETRY_MS).toBe(10 * MIN);
    expect(push.sent).toHaveLength(10);
    expect(noted(deps)).toContain(`push | stop:${RUN} given up: no push service took it in 10 minutes`);
    expect(alerted(push.objects).ids).toEqual([`stop:${RUN}`]);
    expect(alerted(push.objects).pending ?? {}).toEqual({});
  });

  it("is sent by one copy of the function at a time, and a browser that took it is not sent it again", async () => {
    const { deps, push, later } = made([]);
    // A second browser, whose push service fails the first time.
    const other = browserKeys("https://fcm.googleapis.com/fcm/send/browser-two");
    const list = push.objects.saved.get(PUSH_LIST_KEY) as { browsers: Record<string, unknown>[] };
    list.browsers.push({ ...list.browsers[0], endpoint: other.subscription.endpoint, ...other.subscription.keys });
    const answers = new Map([[other.subscription.endpoint, [500]]]);
    deps.ui.alerts.send = async (request) => {
      push.sent.push(request);
      return answers.get(request.endpoint)?.shift() ?? 201;
    };
    await http(asWorker("/runs/result", failed), deps);
    expect(push.sent).toHaveLength(2);
    // One browser took it: it counts as given.
    expect(alerted(push.objects).ids).toEqual([`stop:${RUN}`]);

    // Another alert that no browser took, tried by two copies at once: one sends it.
    answers.set(other.subscription.endpoint, [500]);
    deps.ui.alerts.send = async (request) => {
      push.sent.push(request);
      return request.endpoint === other.subscription.endpoint ? (answers.get(request.endpoint)?.shift() ?? 201) : 500;
    };
    const second = setup({ web: WEB_ON });
    second.deps.now = deps.now;
    second.deps.ui.alerts = deps.ui.alerts;
    const runTwo = "0123456789ac";
    await sayItStopped({ runId: runTwo, issueId: ISSUE_ID }, { lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 1 }, deps, { claim: true });
    expect(push.sent).toHaveLength(4);
    later(MIN);
    // The first browser fails again; the second takes it.
    await Promise.all([retryAlerts(deps), retryAlerts(second.deps)]);
    expect(push.sent).toHaveLength(6);
    expect(alerted(push.objects).ids).toEqual([`stop:${RUN}`, `stop:${runTwo}`]);
  });

  it("does not send again to a browser that took it, when another browser's push service failed", async () => {
    const { deps, push, later } = made([]);
    const other = browserKeys("https://fcm.googleapis.com/fcm/send/browser-two");
    const list = push.objects.saved.get(PUSH_LIST_KEY) as { browsers: Record<string, unknown>[] };
    list.browsers.push({ ...list.browsers[0], endpoint: other.subscription.endpoint, ...other.subscription.keys });
    // Neither takes it at first; then the first browser does, and the second still fails.
    const answers = new Map<string, number[]>([
      [list.browsers[0]!.endpoint as string, [500, 201]],
      [other.subscription.endpoint, [500, 500, 201]],
    ]);
    deps.ui.alerts.send = async (request) => {
      push.sent.push(request);
      return answers.get(request.endpoint)?.shift() ?? 201;
    };
    await http(asWorker("/runs/result", failed), deps);
    later(MIN);
    await retryAlerts(deps);
    // The first took it: given. The second is not tried again.
    expect(push.sent).toHaveLength(4);
    expect(alerted(push.objects).ids).toEqual([`stop:${RUN}`]);
  });

  it("counts as given when there is nobody to send it to", async () => {
    const world = setup({ web: WEB_ON });
    const push = pushing(world.deps, 201, { login: "alice", accountId: 777 });
    await http(asWorker("/runs/result", failed), world.deps);
    expect(push.sent).toHaveLength(0);
    expect(alerted(push.objects).ids).toEqual([`stop:${RUN}`]);
  });

  it("tries a ticket ready to merge again, which the look itself does not read again", async () => {
    const { deps, push, later } = made([0]);
    const gate: TicketGate = {
      id: "ENG-7:run-ENG-7",
      kind: "ready_to_merge",
      ticketKey: "ENG-7",
      ticketTitle: "The ENG-7 feature",
      ticketUrl: "https://linear.app/acme/issue/ENG-7",
      repo: "backend",
      detail: "Pull request #31 in api is open.",
      action: { label: "Review pull request", href: "https://github.com/x/y/pull/31" },
      waitingSince: new Date(NOW - 5 * MIN).toISOString(),
    };
    let offer: FeatureDetail["can"]["merge"] = [];
    const look: ReadyLook = { home: async () => ({ gates: [gate] }), signature: async () => "same", offer: async () => offer };
    await watchReady(deps, look);
    offer = [{ repo: "acme/site", number: 31, sha: "a".repeat(40) }];
    later(MIN);
    expect(await watchReady(deps, look)).toBe("");
    expect(push.sent).toHaveLength(1);
    later(MIN);
    await retryAlerts(deps);
    expect(push.sent).toHaveLength(2);
    expect(push.read(1).title).toBe("ENG-7 is ready to merge");
    later(MIN);
    await watchReady(deps, look);
    await retryAlerts(deps);
    expect(push.sent).toHaveLength(2);
  });

  it("tries no more alerts in one tick once its tries have taken ten seconds: the rest wait for the next minute", async () => {
    const { deps, push, later } = made([]);
    const pending = Object.fromEntries(
      ["a", "b", "c", "d"].map((letter) => {
        const id = `stop:${letter.repeat(12)}`;
        const alert = { id, title: `A run stopped on ENG-${letter}`, body: "The run could not finish.", path: "/features/ENG-1" };
        const at = new Date(NOW - MIN).toISOString();
        return [id, { alert, contact: "https://autopilot.example.test", since: at, until: at }];
      }),
    );
    push.objects.saved.set(ALERTED_KEY, { v: 1, ids: [], pending });
    // A slow push service: each send takes six seconds.
    deps.ui.alerts.send = async (request) => {
      push.sent.push(request);
      later(6_000);
      return 201;
    };
    expect(RETRY_BUDGET_MS).toBe(10_000);
    await retryAlerts(deps);
    expect(push.sent).toHaveLength(2);
    expect(alerted(push.objects).ids).toEqual(["stop:aaaaaaaaaaaa", "stop:bbbbbbbbbbbb"]);
    later(MIN);
    await retryAlerts(deps);
    expect(push.sent).toHaveLength(4);
    expect(alerted(push.objects).pending ?? {}).toEqual({});
  });

  it("reads the list as earlier versions wrote it", async () => {
    const { deps, push, later } = made([500]);
    push.objects.saved.set(ALERTED_KEY, { v: 1, ids: ["stop:aaaaaaaaaaaa"], looked: new Date(NOW).toISOString(), write: "x" });
    await http(asWorker("/runs/result", failed), deps);
    later(MIN);
    await retryAlerts(deps);
    expect(alerted(push.objects).ids).toEqual(["stop:aaaaaaaaaaaa", `stop:${RUN}`]);
  });
});
