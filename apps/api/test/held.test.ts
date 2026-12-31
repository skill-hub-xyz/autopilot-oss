import { describe, expect, it } from "vitest";
import type { CodeClaims, HomeScreen, RunClaims, TicketRow, TicketRuns } from "@autopilot/core";
import type { PullState } from "@autopilot/connectors/github";
import type { BlockingIssue, LinearIssue } from "@autopilot/connectors/linear";
import { handle } from "../src/handler";
import { HELD_KEY, LOOK_EVERY_MS, blockerMerged, ticketChanged, circlesOf, heldComment, heldListOf, heldWords, letGoHeld, releasedComment, withHeld, type HeldEntry } from "../src/held";
import { stopAlert } from "../src/web/alerts/moments";
import { pushing } from "./push-support";
import * as say from "../src/messages";
import type { Deps, StartJob } from "../src/ports";
import { restartRunId } from "../src/restart";
import type { StartOutcome } from "../src/start";
import { STAMP_KEY } from "../src/stamp";
import { tick } from "../src/tick";
import { createHmac } from "node:crypto";
import { BASE, ISSUE, ISSUE_ID, NOW, REPO, WEBHOOK_SECRET, checkedKey, http, httpEvent, setup, taggedObjects, type World } from "./world";
import { signSession } from "@autopilot/core";
import { RUN_KEY } from "./world";

/**
 * A ticket Linear has as blocked by another is held: no run starts on it until the other's change
 * is merged, and then it starts by itself (held.ts).
 */

const BLOCKER_ID = "issue-uuid-633";
const BLOCKER: BlockingIssue = {
  id: BLOCKER_ID,
  identifier: "ENG-633",
  title: "[BE] Add the orders tables",
  url: "https://linear.app/acme/issue/ENG-633/add-the-sessions-tables",
  teamKey: "ENG",
  stateType: "started",
};
const BACKEND = "acme/api";
const BLOCKER_RUN = "b10c4e000633";
const pullUrl = (number: number) => `https://github.com/${BACKEND}/pull/${number}`;
const pull = (number: number, state: PullState["state"]): PullState => ({
  number,
  url: pullUrl(number),
  state,
  endedAt: state === "open" ? null : new Date(NOW - 60_000).toISOString(),
  mergedBy: state === "merged" ? "octo-cat" : null,
});
const claims = (runId: string): CodeClaims => ({
  v: 1,
  runId,
  issueId: BLOCKER_ID,
  issueKey: "ENG-633",
  repo: BACKEND,
  branch: "autopilot/eng-633-add-the-sessions-tables",
  exp: NOW / 1000 + 600,
});
/** ENG-633's notes: a run that opened pull request #31. */
const blockerOpened = (): string[] => [
  say.startedComment({ repo: BACKEND, branch: claims(BLOCKER_RUN).branch, runId: BLOCKER_RUN, taskId: "task633" }),
  say.resultComment(claims(BLOCKER_RUN), { status: "pr_opened", summary: "Added the tables.", prUrl: pullUrl(31), prNumber: 31 }),
];

const startJob = (change: Partial<StartJob> = {}): StartJob => ({
  kind: "start",
  candidate: { issueId: ISSUE_ID, action: "update", previousLabelIds: ["label-bug"] },
  deliveryId: "delivery-1",
  baseUrl: BASE,
  receivedAt: NOW,
  ...change,
});
const run = async (event: unknown, deps: Deps) => (await handle(event, deps)) as StartOutcome;

/** ENG-42, blocked by ENG-633, whose pull request is open. */
function blocked(change: Partial<World> = {}) {
  const scene = setup({
    blockedBy: { [ISSUE_ID]: [structuredClone(BLOCKER)] },
    notesOf: { [BLOCKER_ID]: blockerOpened() },
    pulls: { 31: pull(31, "open") },
    ...change,
  });
  const bucket = scene.deps.ui.ops.writes as ReturnType<typeof taggedObjects>;
  const held = () => heldListOf(bucket.saved.get(HELD_KEY)).tickets;
  return { ...scene, bucket, held };
}

const firstLine = (body: string | undefined) => body?.split("\n")[0];

describe("holding a blocked ticket", () => {
  it("holds a ticket whose blocker's pull request is open: no run, one note, and the record", async () => {
    const scene = blocked();
    const outcome = await run(startJob(), scene.deps);
    expect(outcome).toEqual({ outcome: "rejected", reason: "held: blocked by ENG-633" });
    expect(scene.launches).toHaveLength(0);
    expect(scene.comments).toEqual([
      "**Autopilot** is holding this ticket: Linear has it as blocked by ENG-633. It waits for ENG-633 to merge.\n\n" +
        "No run starts until then, and then it starts by itself. To start it before, use Start anyway on its page in Autopilot.",
    ]);
    // Not a run's note: nothing reads it as one.
    expect(say.readNotes(scene.comments)).toEqual([null]);
    expect(scene.held()).toEqual([
      {
        issueId: ISSUE_ID,
        key: "ENG-42",
        title: ISSUE.title,
        url: ISSUE.url,
        since: new Date(NOW).toISOString(),
        start: { kind: "start", baseUrl: BASE },
        blockers: [{ id: BLOCKER_ID, key: "ENG-633", title: BLOCKER.title, url: BLOCKER.url, waits: "merge", from: { where: "linear" } }],
        turn: null,
        looked: new Date(NOW).toISOString(),
      },
    ]);

    // The same request again, or another, says nothing more.
    await run(startJob(), scene.deps);
    await run(startJob({ deliveryId: "delivery-2" }), scene.deps);
    expect(scene.comments).toHaveLength(1);
    expect(scene.held()).toHaveLength(1);
    expect(scene.launches).toHaveLength(0);
  });

  it("holds for a run of the blocker that still goes, and for a part of its plan still to do", async () => {
    const going = blocked({ notesOf: { [BLOCKER_ID]: blockerOpened().slice(0, 1) } });
    expect((await run(startJob(), going.deps)).outcome).toBe("rejected");
    expect(going.held()[0]?.blockers[0]?.waits).toBe("merge");
  });

  it("starts when the blocker merged, was cancelled, or is a duplicate", async () => {
    for (const change of [
      { pulls: { 31: pull(31, "merged") } },
      { blockedBy: { [ISSUE_ID]: [{ ...BLOCKER, stateType: "canceled" }] } },
      { blockedBy: { [ISSUE_ID]: [{ ...BLOCKER, stateType: "duplicate" }] } },
    ] satisfies Partial<World>[]) {
      const scene = blocked(change);
      expect((await run(startJob(), scene.deps)).outcome).toBe("started");
      expect(scene.held()).toEqual([]);
    }
  });

  it("waits for Linear's Done of a blocker Autopilot never worked on, and for its merge where it did", async () => {
    const unknown = blocked({ notesOf: { [BLOCKER_ID]: [] } });
    expect((await run(startJob(), unknown.deps)).outcome).toBe("rejected");
    expect(unknown.held()[0]?.blockers[0]?.waits).toBe("done");
    expect(firstLine(unknown.comments[0])).toBe(
      "**Autopilot** is holding this ticket: Linear has it as blocked by ENG-633. It waits for ENG-633 to be done.",
    );

    const done = blocked({ notesOf: { [BLOCKER_ID]: [] }, blockedBy: { [ISSUE_ID]: [{ ...BLOCKER, stateType: "completed" }] } });
    expect((await run(startJob(), done.deps)).outcome).toBe("started");

    // Linear marks a ticket done when its first pull request merges: while one is open, it holds.
    const early = blocked({ blockedBy: { [ISSUE_ID]: [{ ...BLOCKER, stateType: "completed" }] } });
    expect((await run(startJob(), early.deps)).outcome).toBe("rejected");

    // Closed without merging: Linear's Done says a person did it another way.
    const closed = blocked({ pulls: { 31: pull(31, "closed") } });
    expect((await run(startJob(), closed.deps)).outcome).toBe("rejected");
    const closedDone = blocked({ pulls: { 31: pull(31, "closed") }, blockedBy: { [ISSUE_ID]: [{ ...BLOCKER, stateType: "completed" }] } });
    expect((await run(startJob(), closedDone.deps)).outcome).toBe("started");
  });

  it("holds on GitHub not answering about the blocker, and starts as before when Linear cannot say what blocks it", async () => {
    const github = blocked({ pullError: new Error("GitHub is down") });
    expect((await run(startJob(), github.deps)).outcome).toBe("rejected");

    const linear = blocked({ blockedByError: new Error("Linear is down") });
    expect((await run(startJob(), linear.deps)).outcome).toBe("started");
    expect(linear.deps.recent.list().map((d) => d.outcome)).toContainEqual(
      expect.stringMatching(/^what blocks ENG-42 could not be read, so it is not held: .*Linear is down/),
    );
  });

  it("does not hold without the bucket: nothing would let it go", async () => {
    const scene = blocked();
    scene.deps.ui.ops = { ...scene.deps.ui.ops, writes: null } as Deps["ui"]["ops"];
    expect((await run(startJob(), scene.deps)).outcome).toBe("started");
  });

  it("never holds work that goes on: a lost run started again, or a session picking up the answers", async () => {
    const restarted = blocked();
    expect((await run(startJob({ deliveryId: "restart-aaaa11112222" }), restarted.deps)).outcome).toBe("started");
    expect(restarted.held()).toEqual([]);

    const answered = blocked();
    const asked = "aaaa11112222";
    const own: RunClaims = { v: 1, runId: asked, issueId: ISSUE_ID, issueKey: "ENG-42", repo: REPO, branch: "autopilot/eng-42-replace-manifest-placeholders", exp: NOW / 1000 + 600 };
    answered.comments.push(
      say.startedComment({ repo: REPO, branch: own.branch, runId: asked, taskId: "t1" }),
      say.resultComment(own, {
        status: "blocked",
        summary: "Nobody answered Claude Code in the time Autopilot waits for a person, so the run stopped with its questions.",
        details: ["Which name: short or long?"],
      }),
    );
    expect((await run(startJob(), answered.deps)).outcome).toBe("started");
    expect(answered.held()).toEqual([]);
    // That is not restartRunId's business: the delivery says it.
    expect(restartRunId(asked, ISSUE_ID)).toMatch(/^[0-9a-f]{12}$/);
  });
});

/** Five minutes on: a held ticket that nothing said changed is looked at again then. */
function later(deps: Deps, ms = LOOK_EVERY_MS): void {
  const at = deps.now() + ms;
  deps.now = () => at;
}
const tickOn = (deps: Deps) => {
  later(deps);
  return tick(deps);
};
const letGoOn = (deps: Deps) => {
  later(deps);
  return letGoHeld(deps);
};

describe("alerts", () => {
  const WEB_ON: World["web"] = { state: "on", config: { origin: "https://autopilot.example.test", adminIds: [4242] } };

  it("alert nobody when a ticket is held, nor when it is let go: it waits, it was not refused", async () => {
    const scene = blocked({ web: WEB_ON });
    const push = pushing(scene.deps);
    expect((await run(startJob(), scene.deps)).outcome).toBe("rejected");
    expect(scene.held()).toHaveLength(1);
    scene.world.pulls[31] = pull(31, "merged");
    later(scene.deps);
    expect(await tick(scene.deps)).toEqual({ outcome: "tick: held tickets: started ENG-42" });
    expect(push.sent).toHaveLength(0);
    // Neither note is a run's, so nothing reads either as a start refused.
    expect(stopAlert("ENG-42", heldComment([{ key: "ENG-633", title: "", url: "", waits: "merge" }]))).toBeNull();
    expect(stopAlert("ENG-42", releasedComment("ENG-633 merged", null))).toBeNull();
    expect(stopAlert("ENG-42", releasedComment("It did not wait for ENG-633", "octo-cat"))).toBeNull();
  });
});

describe("a follow-up on the ticket's open pull request", () => {
  const OWN = "a11c0ffee042";
  const own: CodeClaims = { v: 1, runId: OWN, issueId: ISSUE_ID, issueKey: "ENG-42", repo: REPO, branch: "autopilot/eng-42-replace-manifest-placeholders", exp: NOW / 1000 + 600 };
  const ownPull = (state: PullState["state"]): PullState => ({
    number: 48,
    url: `https://github.com/${REPO}/pull/48`,
    state,
    endedAt: state === "open" ? null : new Date(NOW - 60_000).toISOString(),
    mergedBy: null,
    head: { ref: own.branch, repo: REPO },
    author: "autopilot[bot]",
  });
  const withPull = (state: PullState["state"]) => {
    const scene = blocked({ pulls: { 31: pull(31, "open"), 48: ownPull(state) } });
    scene.comments.push(
      say.startedComment({ repo: REPO, branch: own.branch, runId: OWN, taskId: "t1" }),
      say.resultComment(own, { status: "pr_opened", summary: "Done.", prUrl: ownPull("open").url, prNumber: 48 }),
    );
    return scene;
  };

  it("is never held: changes asked for, a fix for failed checks or a finding go on in the open pull request", async () => {
    const scene = withPull("open");
    expect((await run(startJob(), scene.deps)).outcome).toBe("started");
    expect(scene.held()).toEqual([]);
    expect(firstLine(scene.comments.at(-1))).toMatch(/^\*\*Autopilot\*\* started on this ticket\./);
  });

  it("is held once that pull request was merged or closed: the new request is new work", async () => {
    for (const state of ["merged", "closed"] as const) {
      const scene = withPull(state);
      expect((await run(startJob(), scene.deps)).outcome).toBe("rejected");
    }
  });

  it("is held again after a run stopped because its pull request was merged or closed on GitHub", async () => {
    for (const state of ["merged", "closed"] as const) {
      const scene = withPull(state);
      // A later run on that pull request, stopped by itself once GitHub had it merged or closed.
      const later = "b22c0ffee042";
      scene.comments.push(
        say.startedComment({ repo: REPO, branch: own.branch, runId: later, taskId: "t2" }),
        say.pullOverComment(later, { url: ownPull(state).url, state, by: null }),
      );
      expect(say.readNotes(scene.comments).at(-1)).toMatchObject({ kind: "pull_over", over: state });
      expect((await run(startJob(), scene.deps)).outcome).toBe("rejected");
      expect(scene.held().map((entry) => entry.key)).toEqual(["ENG-42"]);
    }
  });
});

describe("letting a held ticket go", () => {
  /** ENG-42 held for ENG-633, as the start job leaves it. */
  async function held(change: Partial<World> = {}) {
    const scene = blocked(change);
    expect((await run(startJob(), scene.deps)).outcome).toBe("rejected");
    scene.comments.length = 0;
    return scene;
  }

  it("starts it by itself once the blocker merged, says why on the ticket, and only once", async () => {
    const scene = await held();
    // Nothing yet: the tick leaves it held, and says nothing.
    expect(await tickOn(scene.deps)).toEqual({ outcome: "tick" });
    expect(scene.jobs).toEqual([]);

    scene.world.pulls[31] = pull(31, "merged");
    expect(await tickOn(scene.deps)).toEqual({ outcome: "tick: held tickets: started ENG-42" });
    const let_go = new Date(scene.deps.now()).toISOString();
    expect(scene.comments).toEqual(["**Autopilot** started this ticket by itself: ENG-633 merged."]);
    expect(scene.jobs).toEqual([
      expect.objectContaining({ kind: "start", deliveryId: `held-${ISSUE_ID}-${new Date(NOW).toISOString()}`, release: true }),
    ]);
    expect(scene.held()[0]?.released).toEqual({ at: let_go, why: "ENG-633 merged", by: null, claim: expect.any(String) });

    // The job starts the run, though Linear still has the block.
    const outcome = await run(scene.jobs[0], scene.deps);
    expect(outcome.outcome).toBe("started");
    expect(scene.launches).toHaveLength(1);

    // The next minutes start nothing more; after a quarter of an hour the record forgets it.
    const starts = () => scene.jobs.filter((job) => job.kind === "start");
    await tickOn(scene.deps);
    expect(starts()).toHaveLength(1);
    scene.deps.now = () => NOW + 30 * 60_000;
    await tick(scene.deps);
    expect(scene.held()).toEqual([]);
    expect(starts()).toHaveLength(1);
  });

  it("says a cancelled blocker, and a block taken off in Linear", async () => {
    const cancelled = await held();
    cancelled.world.blockedBy[ISSUE_ID] = [{ ...BLOCKER, stateType: "canceled" }];
    await tickOn(cancelled.deps);
    expect(cancelled.comments).toEqual(["**Autopilot** started this ticket by itself: ENG-633 was cancelled."]);

    const removed = await held();
    removed.world.blockedBy[ISSUE_ID] = [];
    await tickOn(removed.deps);
    expect(removed.comments).toEqual(["**Autopilot** started this ticket by itself: the block by ENG-633 was removed."]);
    expect(removed.jobs).toHaveLength(1);
  });

  it("holds it on a block added while it waits, until that one is in too", async () => {
    const scene = await held();
    const other: BlockingIssue = { ...BLOCKER, id: "issue-uuid-640", identifier: "ENG-640", title: "Other", stateType: "started" };
    scene.world.notesOf["issue-uuid-640"] = [];
    scene.world.blockedBy[ISSUE_ID]!.push(other);
    scene.world.pulls[31] = pull(31, "merged");
    await tickOn(scene.deps);
    expect(scene.jobs).toEqual([]);
    expect(scene.held()[0]?.blockers.map((b) => `${b.key} ${b.waits}`)).toEqual(["ENG-640 done"]);
    scene.world.blockedBy[ISSUE_ID]![1] = { ...other, stateType: "completed" };
    await tickOn(scene.deps);
    expect(scene.comments).toEqual(["**Autopilot** started this ticket by itself: ENG-640 is done."]);
  });

  it("waits its turn while Autopilot is paused or every slot is in use, and starts when it can", async () => {
    const scene = await held({ running: 2 });
    scene.world.pulls[31] = pull(31, "merged");
    await tickOn(scene.deps);
    expect(scene.jobs).toEqual([]);
    expect(scene.held()[0]).toMatchObject({ blockers: [], turn: "busy" });
    expect(heldWords(scene.held()).get("ENG-42")?.turn).toBe("busy");

    scene.world.running = 0;
    scene.config.saved.pause = { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() };
    await tickOn(scene.deps);
    expect(scene.held()[0]).toMatchObject({ turn: "paused" });
    expect(scene.jobs).toEqual([]);

    // Its turn come, it is looked at in Linear once more, so a block added meanwhile would hold
    // it; why it starts is what cleared it.
    scene.world.blockedBy[ISSUE_ID] = [];
    const calls = scene.world.linearCalls!;
    scene.config.saved.pause = { paused: false, by: "octo-cat", at: new Date(NOW).toISOString() };
    await tickOn(scene.deps);
    expect(scene.jobs).toHaveLength(1);
    expect(scene.comments).toEqual(["**Autopilot** started this ticket by itself: ENG-633 merged."]);
    expect(scene.world.linearCalls).toBe(calls + 1);
  });

  it("puts a ticket back on hold when its start finds every slot taken, or Autopilot paused, and lets it go again", async () => {
    for (const taken of ["busy", "paused"] as const) {
      const scene = await held();
      const since = scene.held()[0]!.since;
      scene.world.pulls[31] = pull(31, "merged");
      await tickOn(scene.deps);
      expect(scene.jobs).toHaveLength(1);
      scene.comments.length = 0;

      // Between the tick and the job, another run took the slot, or a person paused Autopilot.
      if (taken === "busy") scene.world.running = 2;
      else scene.config.saved.pause = { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() };
      const outcome = await run(scene.jobs[0], scene.deps);
      expect(outcome.outcome).toBe("rejected");
      expect(scene.launches).toHaveLength(0);
      // Not told it is busy: it waits its turn, as before it was let go.
      expect(scene.comments).toEqual([]);
      expect(scene.held()).toEqual([expect.objectContaining({ since, blockers: [], turn: taken, cleared: "ENG-633 merged" })]);
      expect(scene.held()[0]?.released).toBeUndefined();

      // Room again: the tick lets it go, and it starts.
      scene.world.running = 0;
      delete scene.config.saved.pause;
      await tickOn(scene.deps);
      expect(scene.jobs).toHaveLength(2);
      expect((await run(scene.jobs[1], scene.deps)).outcome).toBe("started");
      expect(scene.launches).toHaveLength(1);
      expect(scene.held()[0]?.released).toBeDefined();
    }
  });

  it("holds it again on a block added in Linear while it waits for a slot, or while Autopilot is paused", async () => {
    const other: BlockingIssue = { ...BLOCKER, id: "issue-uuid-640", identifier: "ENG-640", title: "Other", stateType: "started" };
    for (const taken of ["busy", "paused"] as const) {
      // Let go by the tick once ENG-633 merged, then sent back to wait its turn by its start.
      const scene = await held();
      scene.world.pulls[31] = pull(31, "merged");
      await tickOn(scene.deps);
      if (taken === "busy") scene.world.running = 2;
      else scene.config.saved.pause = { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() };
      expect((await run(scene.jobs[0], scene.deps)).outcome).toBe("rejected");
      scene.comments.length = 0;

      // Meanwhile a person adds a block in Linear.
      scene.world.notesOf["issue-uuid-640"] = [];
      scene.world.blockedBy[ISSUE_ID] = [other];
      scene.world.running = 0;
      delete scene.config.saved.pause;
      await tickOn(scene.deps);
      // Held on it, as a held ticket is, and the ticket says so once.
      expect(scene.jobs).toHaveLength(1);
      expect(scene.held()).toEqual([expect.objectContaining({ blockers: [expect.objectContaining({ key: "ENG-640", waits: "done" })], turn: null })]);
      expect(scene.held()[0]?.released).toBeUndefined();
      expect(scene.comments).toEqual([heldComment([{ key: "ENG-640", title: "Other", url: BLOCKER.url, waits: "done" }])]);
      await tickOn(scene.deps);
      expect(scene.comments).toHaveLength(1);
      expect(scene.jobs).toHaveLength(1);

      // Done: it starts by itself.
      scene.world.blockedBy[ISSUE_ID] = [{ ...other, stateType: "completed" }];
      await tickOn(scene.deps);
      expect(scene.jobs).toHaveLength(2);
      expect(scene.comments.at(-1)).toBe("**Autopilot** started this ticket by itself: ENG-640 is done.");
    }
  });

  it("starts a ticket a person started anyway once its turn comes, whatever Linear says", async () => {
    const web: World["web"] = { state: "on", config: { origin: "https://autopilot.test", adminIds: [4242] } };
    const scene = await held({ web });
    const session = signSession({ v: 1, id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null, exp: NOW / 1000 + 3600 }, RUN_KEY);
    const press = await http(
      httpEvent("POST", "/api/features/ENG-42/start-anyway", "{}", { origin: "https://autopilot.test", authorization: `Bearer ${session}`, "content-type": "application/json" }),
      scene.deps,
    );
    expect(press.statusCode).toBe(200);
    // Every slot taken between the press and its start: it waits its turn.
    scene.world.running = 2;
    expect((await run(scene.jobs[0], scene.deps)).outcome).toBe("rejected");
    expect(scene.held()[0]).toMatchObject({ blockers: [], turn: "busy" });
    scene.comments.length = 0;

    // ENG-633 still blocks it in Linear: the person's press stands.
    const calls = scene.world.linearCalls;
    scene.world.running = 0;
    await tickOn(scene.deps);
    expect(scene.jobs).toHaveLength(2);
    expect(scene.world.linearCalls).toBe(calls);
    expect(scene.comments).toEqual(["**Autopilot** started this ticket: octo-cat pressed Start anyway in Autopilot. It did not wait for ENG-633."]);
    expect((await run(scene.jobs[1], scene.deps)).outcome).toBe("started");
  });

  it("tells the ticket it is busy, as before, for a start handed on by an older copy of the function", async () => {
    const scene = await held();
    scene.world.pulls[31] = pull(31, "merged");
    await tickOn(scene.deps);
    scene.comments.length = 0;
    scene.world.running = 2;
    const { claim: _claim, ...older } = scene.jobs[0] as StartJob;
    expect((await run(older, scene.deps)).outcome).toBe("rejected");
    expect(firstLine(scene.comments[0])).toContain("did not start");
    expect(scene.held()[0]?.released).toBeDefined();
  });

  it("leaves a let-go ticket as it is when its start is refused for any other reason", async () => {
    const scene = await held();
    scene.world.pulls[31] = pull(31, "merged");
    await tickOn(scene.deps);
    scene.world.issue!.labels = scene.world.issue!.labels.filter((label) => label.name !== "Autopilot");
    expect((await run(scene.jobs[0], scene.deps)).outcome).toBe("ignored");
    expect(scene.held()[0]?.released).toBeDefined();
  });

  it("lets go once when two copies of the function look at the same minute", async () => {
    const scene = await held();
    scene.world.pulls[31] = pull(31, "merged");
    later(scene.deps);
    const outcomes = await Promise.all([letGoHeld(scene.deps), letGoHeld(scene.deps), letGoHeld(scene.deps)]);
    expect(outcomes.filter((said) => said !== "")).toEqual(["held tickets: started ENG-42"]);
    expect(scene.jobs).toHaveLength(1);
    expect(scene.comments).toHaveLength(1);
  });

  it("forgets a ticket taken off Autopilot or closed while it waits, starting nothing", async () => {
    const off = await held();
    off.world.issue!.labels = off.world.issue!.labels.filter((label) => label.name !== "Autopilot");
    expect(await letGoOn(off.deps)).toBe("held tickets: no longer held: ENG-42");
    expect(off.held()).toEqual([]);
    expect(off.jobs).toEqual([]);

    const closed = await held();
    closed.world.issue!.stateType = "canceled";
    await letGoOn(closed.deps);
    expect(closed.held()).toEqual([]);
  });

  it("hands a held part of a plan on as that part, once let go", async () => {
    const scene = blocked();
    const bucket = scene.bucket;
    const entry: HeldEntry = {
      issueId: ISSUE_ID,
      key: "ENG-42",
      title: ISSUE.title,
      url: ISSUE.url,
      since: new Date(NOW - 60_000).toISOString(),
      start: { kind: "next", planRunId: "aaaaaaaaaaaa", chain: "bbbbbbbbbbbb", part: 1, baseUrl: BASE },
      blockers: [{ id: BLOCKER_ID, key: "ENG-633", title: BLOCKER.title, url: BLOCKER.url, waits: "merge" }],
      turn: null,
    };
    bucket.saved.set(HELD_KEY, { v: 1, tickets: [entry] });
    scene.world.pulls[31] = pull(31, "merged");
    await tickOn(scene.deps);
    expect(scene.jobs).toEqual([
      { kind: "next", issueId: ISSUE_ID, planRunId: "aaaaaaaaaaaa", chain: "bbbbbbbbbbbb", part: 1, baseUrl: BASE, receivedAt: scene.deps.now(), release: true, claim: scene.held()[0]!.released!.claim },
    ]);
  });
});

describe("a chain and a circle", () => {
  const issue = (id: string, key: string): LinearIssue => ({ ...ISSUE, id, identifier: key, title: `Ticket ${key}`, url: `https://linear.app/acme/issue/${key}/x` });
  const blocker = (of: LinearIssue, stateType = "started"): BlockingIssue => ({
    id: of.id,
    identifier: of.identifier,
    title: of.title,
    url: of.url,
    teamKey: "ENG",
    stateType,
  });
  const A = issue("issue-a", "ENG-1");
  const B = issue("issue-b", "ENG-2");
  const C = issue("issue-c", "ENG-3");
  const startFor = (of: LinearIssue) => startJob({ candidate: { issueId: of.id, action: "update", previousLabelIds: [] }, deliveryId: `d-${of.id}` });

  it("lets go in order: C blocks B blocks A", async () => {
    const scene = setup({
      others: { [A.id]: structuredClone(A), [B.id]: structuredClone(B), [C.id]: structuredClone(C) },
      notesOf: { [A.id]: [], [B.id]: [], [C.id]: [] },
      blockedBy: { [A.id]: [blocker(B)], [B.id]: [blocker(C)] },
    });
    const bucket = scene.deps.ui.ops.writes as ReturnType<typeof taggedObjects>;
    const held = () => heldListOf(bucket.saved.get(HELD_KEY)).tickets.filter((entry) => !entry.released).map((entry) => entry.key);
    expect((await run(startFor(A), scene.deps)).outcome).toBe("rejected");
    expect((await run(startFor(B), scene.deps)).outcome).toBe("rejected");
    expect(held()).toEqual(["ENG-1", "ENG-2"]);

    // C is done: B goes, A still waits for B.
    scene.world.blockedBy[B.id] = [blocker(C, "completed")];
    await tickOn(scene.deps);
    expect(held()).toEqual(["ENG-1"]);
    expect(scene.jobs.map((job) => (job.kind === "start" ? job.candidate.issueId : job.kind))).toEqual([B.id]);

    // B's run goes, then its pull request opens: A waits for that to merge.
    scene.world.notesOf[B.id]!.push(
      say.startedComment({ repo: BACKEND, branch: "autopilot/eng-2-x", runId: "bbbb00000002", taskId: "t2" }),
      say.resultComment({ ...claims("bbbb00000002"), issueId: B.id, issueKey: "ENG-2" }, { status: "pr_opened", summary: "Done.", prUrl: pullUrl(32), prNumber: 32 }),
    );
    scene.world.pulls[32] = pull(32, "open");
    await tickOn(scene.deps);
    expect(held()).toEqual(["ENG-1"]);
    scene.world.pulls[32] = pull(32, "merged");
    await tickOn(scene.deps);
    expect(held()).toEqual([]);
    expect(scene.world.notesOf[A.id]).toContain("**Autopilot** started this ticket by itself: ENG-2 merged.");
  });

  it("shows two tickets that wait for each other, starts neither by itself, and lets a person start one", async () => {
    const scene = setup({
      web: { state: "on", config: { origin: "https://autopilot.test", adminIds: [4242] } },
      others: { [A.id]: structuredClone(A), [B.id]: structuredClone(B) },
      notesOf: { [A.id]: [], [B.id]: [] },
      blockedBy: { [A.id]: [blocker(B)], [B.id]: [blocker(A)] },
    });
    const bucket = scene.deps.ui.ops.writes as ReturnType<typeof taggedObjects>;
    const entries = () => heldListOf(bucket.saved.get(HELD_KEY)).tickets;
    await run(startFor(A), scene.deps);
    await run(startFor(B), scene.deps);
    expect([...circlesOf(entries())]).toEqual([
      ["ENG-1", ["ENG-1", "ENG-2"]],
      ["ENG-2", ["ENG-2", "ENG-1"]],
    ]);
    await tickOn(scene.deps);
    await tickOn(scene.deps);
    expect(scene.jobs).toEqual([]);

    const session = signSession({ v: 1, id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null, exp: NOW / 1000 + 3600 }, RUN_KEY);
    const press = (key: string) =>
      http(
        httpEvent("POST", `/api/features/${key}/start-anyway`, "{}", {
          origin: "https://autopilot.test",
          authorization: `Bearer ${session}`,
          "content-type": "application/json",
        }),
        scene.deps,
      );
    const response = await press("ENG-1");
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({ ok: true });
    expect(scene.jobs).toEqual([expect.objectContaining({ kind: "start", release: true, candidate: { issueId: A.id, action: "update" } })]);
    expect(scene.world.notesOf[A.id]).toContain("**Autopilot** started this ticket: octo-cat pressed Start anyway in Autopilot. It did not wait for ENG-2.");
    // The circle is broken: ENG-2 waits for ENG-1 alone now, as any blocked ticket does.
    expect(heldWords(entries()).get("ENG-2")?.circle).toBeNull();

    // Pressed again: started already, nothing more. A ticket that is not held: not found.
    expect(JSON.parse((await press("ENG-1")).body)).toEqual({ ok: true, already: true });
    expect((await press("ENG-9")).statusCode).toBe(404);
    expect(scene.jobs).toHaveLength(1);
  });
});

describe("Start anyway", () => {
  const session = signSession({ v: 1, id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null, exp: NOW / 1000 + 3600 }, RUN_KEY);
  const press = (deps: Deps) =>
    http(
      httpEvent("POST", "/api/features/ENG-42/start-anyway", "{}", {
        origin: "https://autopilot.test",
        authorization: `Bearer ${session}`,
        "content-type": "application/json",
      }),
      deps,
    );
  const web: World["web"] = { state: "on", config: { origin: "https://autopilot.test", adminIds: [4242] } };

  it("waits its turn as Send does: refused while paused or with every slot in use", async () => {
    const scene = blocked({ web });
    await run(startJob(), scene.deps);
    scene.world.running = 2;
    const busy = await press(scene.deps);
    expect(busy.statusCode).toBe(409);
    expect(JSON.parse(busy.body)).toEqual({ error: "busy", running: 2, limit: 2 });
    scene.world.running = 0;
    scene.config.saved.pause = { paused: true, by: "octo-cat", at: new Date(NOW).toISOString() };
    const paused = await press(scene.deps);
    expect(JSON.parse(paused.body)).toEqual({ error: "Autopilot is paused" });
    expect(scene.jobs).toEqual([]);
    expect(scene.held()[0]?.released).toBeUndefined();
  });

  it("starts the run, which goes ahead though the blocker is still open", async () => {
    const scene = blocked({ web });
    await run(startJob(), scene.deps);
    expect((await press(scene.deps)).statusCode).toBe(200);
    expect((await run(scene.jobs[0], scene.deps)).outcome).toBe("started");
    expect(scene.comments.map(firstLine)).toEqual([
      "**Autopilot** is holding this ticket: Linear has it as blocked by ENG-633. It waits for ENG-633 to merge.",
      "**Autopilot** started this ticket: octo-cat pressed Start anyway in Autopilot. It did not wait for ENG-633.",
      expect.stringMatching(/^\*\*Autopilot\*\* started on this ticket\./),
    ]);
  });
});

describe("what the screens show of a held ticket", () => {
  const row = (key: string, status: TicketRow["status"]): TicketRow => ({
    key,
    title: key,
    url: `https://linear.app/acme/issue/${key}/x`,
    repo: "web",
    status,
    updatedAt: new Date(NOW).toISOString(),
    actor: "person",
    pull: null,
    parts: [],
  });
  const home = (tickets: TicketRow[]): HomeScreen => ({
    running: true,
    gates: tickets
      .filter((ticket) => ticket.status === "blocked")
      .map((ticket) => ({
        id: `${ticket.key}:none`,
        kind: "blocked" as const,
        ticketKey: ticket.key,
        ticketTitle: ticket.title,
        ticketUrl: ticket.url,
        repo: "web" as const,
        detail: "Autopilot has not started on this ticket.",
        action: { label: "Open ticket", href: ticket.url },
        waitingSince: ticket.updatedAt,
      })),
    pipeline: [],
    tickets,
    activity: [],
    generatedAt: new Date(NOW).toISOString(),
    cards: Object.fromEntries(tickets.map((ticket) => [`${ticket.key}:none`, { line: null, questions: [] }])),
  });
  const entry = (key: string, change: Partial<HeldEntry> = {}): HeldEntry => ({
    issueId: `id-${key}`,
    key,
    title: key,
    url: `https://linear.app/acme/issue/${key}/x`,
    since: new Date(NOW).toISOString(),
    start: { kind: "start", baseUrl: BASE },
    blockers: [{ id: BLOCKER_ID, key: "ENG-633", title: BLOCKER.title, url: BLOCKER.url, waits: "merge" }],
    turn: null,
    ...change,
  });

  it("shows a held ticket as Queued with what it waits for, and takes it out of Needs you", () => {
    const shown = withHeld(home([row("ENG-42", "blocked"), row("ENG-50", "blocked")]), [entry("ENG-42")]);
    expect(shown.tickets[0]).toMatchObject({
      key: "ENG-42",
      status: "queued",
      actor: "agent",
      held: { blockers: [{ key: "ENG-633", title: BLOCKER.title, url: BLOCKER.url, waits: "merge" }], circle: null, turn: null },
    });
    expect(shown.gates.map((gate) => gate.ticketKey)).toEqual(["ENG-50"]);
    expect(Object.keys(shown.cards ?? {})).toEqual(["ENG-50:none"]);
    expect(shown.pipeline.find((each) => each.status === "queued")?.count).toBe(1);
  });

  it("leaves nothing of a held ticket for Alerts to count as ready, stopped or needing a person", () => {
    const base = home([row("ENG-42", "needs_you")]);
    const ready = { ...base, gates: [{ id: "ENG-42:r", kind: "ready_to_merge" as const, ticketKey: "ENG-42", ticketTitle: "ENG-42", ticketUrl: "u", repo: "web" as const, detail: "d", action: { label: "Review", href: "u" }, waitingSince: new Date(NOW).toISOString() }] };
    const shown = withHeld(ready, [entry("ENG-42")]);
    expect(shown.gates).toEqual([]);
    expect(shown.tickets.map((ticket) => ticket.status)).toEqual(["queued"]);
    expect(shown.pipeline.filter((each) => each.status !== "queued" && each.count > 0)).toEqual([]);
  });

  it("never shows a run that goes as held, nor a ticket that was let go", () => {
    const going = withHeld(home([row("ENG-42", "agent_working")]), [entry("ENG-42")]);
    expect(going.tickets[0]?.held).toBeUndefined();
    expect(going.tickets[0]?.status).toBe("agent_working");
    const gone = withHeld(home([row("ENG-42", "blocked")]), [entry("ENG-42", { released: { at: new Date(NOW).toISOString(), why: "x", by: null, claim: "c" } })]);
    expect(gone.tickets[0]?.held).toBeUndefined();
  });

  it("reads a record it cannot fully read as far as it can", () => {
    expect(heldListOf(null).tickets).toEqual([]);
    expect(heldListOf({ tickets: [entry("ENG-42"), { key: "broken" }, 7] }).tickets.map((each) => each.key)).toEqual(["ENG-42"]);
  });
});

describe("asking Linear sparingly", () => {
  /** `count` tickets held for ENG-633, each its own, as the start job leaves them, all at NOW. */
  async function many(count: number) {
    const others: Record<string, LinearIssue> = {};
    const blockedBy: Record<string, BlockingIssue[]> = {};
    for (let i = 1; i <= count; i++) {
      const id = `held-${i}`;
      others[id] = { ...ISSUE, id, identifier: `ENG-${700 + i}`, url: `https://linear.app/acme/issue/ENG-${700 + i}/x` };
      blockedBy[id] = [structuredClone(BLOCKER)];
    }
    const scene = blocked({ others, blockedBy });
    for (const id of Object.keys(others)) {
      const job = startJob({ candidate: { issueId: id, action: "update", previousLabelIds: [] }, deliveryId: `d-${id}` });
      expect((await run(job, scene.deps)).outcome).toBe("rejected");
    }
    scene.world.linearCalls = 0;
    return scene;
  }

  it("looks again only after five minutes, at five held tickets a minute at most, the longest unlooked first", async () => {
    const scene = await many(8);
    // Each was looked at when it was held.
    await tick(scene.deps);
    expect(scene.world.linearCalls).toBe(0);

    later(scene.deps);
    await tick(scene.deps);
    // Five tickets, one request each. ENG-633's notes are read from Autopilot's own record of them.
    expect(scene.world.linearCalls).toBe(5);
    scene.world.linearCalls = 0;
    later(scene.deps, 60_000);
    await tick(scene.deps);
    // The other three, then nothing until their five minutes are up.
    expect(scene.world.linearCalls).toBe(3);
    scene.world.linearCalls = 0;
    later(scene.deps, 60_000);
    await tick(scene.deps);
    expect(scene.world.linearCalls).toBe(0);
  });

  it("starts no look once ten seconds went on looking", async () => {
    const scene = await many(5);
    const linear = scene.deps.linear;
    scene.deps.linear = async () => {
      const client = await linear();
      return {
        ...client,
        ticketBlocks: async (id) => {
          later(scene.deps, 6_000);
          return client.ticketBlocks(id);
        },
      };
    };
    later(scene.deps);
    await tick(scene.deps);
    // 6 s, 12 s: two looks, the second begun before ten seconds were up. The blocker's notes are Autopilot's record's.
    expect(scene.world.linearCalls).toBe(2);
  });

  it("a copy of the function that just started goes by the record's times, not all at once", async () => {
    const scene = await many(3);
    scene.deps.webMemory = { ...scene.deps.webMemory, heldLooked: undefined };
    later(scene.deps, 60_000);
    await tick(scene.deps);
    expect(scene.world.linearCalls).toBe(0);
  });

  it("looks at once when Autopilot merged a blocker, or Linear's webhook said a ticket changed", async () => {
    const scene = await many(2);
    await blockerMerged(scene.deps, "ENG-633");
    scene.world.pulls[31] = pull(31, "merged");
    expect(await tick(scene.deps)).toEqual({ outcome: "tick: held tickets: started ENG-701, ENG-702" });

    const other = await many(1);
    await ticketChanged(other.deps, "issue-uuid-999");
    await tick(other.deps);
    expect(other.world.linearCalls).toBe(0);
    // The ticket itself: its label came off in Linear.
    other.world.others["held-1"]!.labels = [];
    await ticketChanged(other.deps, "held-1");
    expect(await tick(other.deps)).toEqual({ outcome: "tick: held tickets: no longer held: ENG-701" });
  });

  it("is told by the webhook of a change to a blocker", async () => {
    const scene = await many(1);
    const body = JSON.stringify({ webhookTimestamp: NOW - 1_000, type: "Issue", action: "update", data: { id: BLOCKER_ID }, updatedFrom: { stateId: "s" } });
    const signature = createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
    const response = await http(httpEvent("POST", "/webhooks/linear", body, { "Linear-Signature": signature }), scene.deps);
    expect(response.statusCode).toBe(200);
    expect(scene.held()[0]?.due).toBe(true);
    scene.world.blockedBy["held-1"] = [{ ...BLOCKER, stateType: "canceled" }];
    expect(await tick(scene.deps)).toEqual({ outcome: "tick: held tickets: started ENG-701" });
  });
});

describe("the run page of a held ticket", () => {
  const session = signSession({ v: 1, id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null, exp: NOW / 1000 + 3600 }, RUN_KEY);
  const asApp = (method: string, path: string) =>
    httpEvent(method, path, method === "POST" ? "{}" : "", {
      origin: "https://autopilot.test",
      authorization: `Bearer ${session}`,
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
    });
  const web: World["web"] = { state: "on", config: { origin: "https://autopilot.test", adminIds: [4242] } };
  const runsOf = async (deps: Deps) => JSON.parse((await http(asApp("GET", "/api/tickets/ENG-42/runs"), deps)).body) as TicketRuns;

  /** The bucket the change stamp is kept in, and the stamp as it is now. */
  function stamped(deps: Deps) {
    const kept = new Map<string, unknown>();
    deps.ui.objects = {
      getJson: async (key) => structuredClone(kept.get(checkedKey(key)) ?? null),
      putJson: async (key, value) => void kept.set(checkedKey(key), structuredClone(value)),
      uploadUrl: async (key) => (checkedKey(key), "https://bucket.test/up"),
      downloadUrl: async (key) => (checkedKey(key), "https://bucket.test/down"),
    };
    return () => kept.get(STAMP_KEY);
  }

  it("says the ticket is held, from the record the ticket's page reads, in the same words", async () => {
    const scene = blocked({ web });
    await run(startJob(), scene.deps);
    const runs = await runsOf(scene.deps);
    expect(runs.current).toBeNull();
    expect(runs.held).toEqual({
      blockers: [{ key: "ENG-633", title: BLOCKER.title, url: BLOCKER.url, waits: "merge", from: { where: "linear" } }],
      circle: null,
      turn: null,
      since: new Date(NOW).toISOString(),
    });
    expect(runs.held).toEqual(heldWords(scene.held()).get("ENG-42"));
  });

  it("reads as before for a ticket that is not held, and once it was started anyway", async () => {
    const free = setup({ web });
    const before = await runsOf(free.deps);
    expect(before).toEqual({ ticket: expect.any(Object), current: null, earlier: [], generatedAt: new Date(NOW).toISOString() });

    const scene = blocked({ web });
    await run(startJob(), scene.deps);
    expect((await http(asApp("POST", "/api/features/ENG-42/start-anyway"), scene.deps)).statusCode).toBe(200);
    expect("held" in (await runsOf(scene.deps))).toBe(false);
  });

  it("moves the change stamp when the ticket is held, when what holds it changes, and when it starts", async () => {
    const scene = blocked({ web });
    const stamp = stamped(scene.deps);
    let last = stamp();
    const moved = () => {
      const now = stamp();
      const did = now !== undefined && JSON.stringify(now) !== JSON.stringify(last);
      last = now;
      return did;
    };

    // Held: the start job says why no run started.
    expect((await run(startJob(), scene.deps)).outcome).toBe("rejected");
    expect(moved()).toBe(true);

    // Nothing changed: the tick leaves the stamp where it is.
    await tickOn(scene.deps);
    expect(moved()).toBe(false);

    // What holds it changes: ENG-633 merged, and ENG-640 blocks it now.
    const other: BlockingIssue = { ...BLOCKER, id: "issue-uuid-640", identifier: "ENG-640", title: "Other", stateType: "started" };
    scene.world.notesOf["issue-uuid-640"] = [];
    scene.world.blockedBy[ISSUE_ID]!.push(other);
    scene.world.pulls[31] = pull(31, "merged");
    await tickOn(scene.deps);
    expect(scene.held()[0]?.blockers.map((b) => b.key)).toEqual(["ENG-640"]);
    expect(moved()).toBe(true);
    expect((await runsOf(scene.deps)).held?.blockers.map((b) => b.key)).toEqual(["ENG-640"]);

    // Let go: the tick says so, and the start job that starts the run says so again.
    scene.world.blockedBy[ISSUE_ID]![1] = { ...other, stateType: "completed" };
    await tickOn(scene.deps);
    expect(scene.jobs).toHaveLength(1);
    expect(moved()).toBe(true);
    expect("held" in (await runsOf(scene.deps))).toBe(false);
    expect((await run(scene.jobs[0], scene.deps)).outcome).toBe("started");
    expect(moved()).toBe(true);
  });

  it("moves it when a person starts it anyway", async () => {
    const scene = blocked({ web });
    await run(startJob(), scene.deps);
    const stamp = stamped(scene.deps);
    expect((await http(asApp("POST", "/api/features/ENG-42/start-anyway"), scene.deps)).statusCode).toBe(200);
    expect(stamp()).toBeDefined();
  });
});
