import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { readRunRecord, runRecordKey, signRunToken, verifyRunToken, type CodeClaims, type PlanClaims, type RunClaims } from "@autopilot/core";
import type { StopOutcome } from "@autopilot/connectors/worker-tasks";
import type { BoardIssue } from "@autopilot/connectors/linear";
import { handle } from "../src/handler";
import { launchCountKey } from "../src/launch-count";
import * as say from "../src/messages";
import type { Deps, StartJob } from "../src/ports";
import type { StartOutcome } from "../src/start";
import { readPostLock, takePostLease } from "../src/web/development/posts";
import { openPromises } from "../src/restart";
import { settleStopped } from "../src/watch";
import { BASE, BRANCH, ISSUE_ID, NOW, REPO, RUN_KEY, TASK_ARN, http, httpEvent, noted, setup, taggedObjects, taskArn, type World } from "./world";

/**
 * A run whose launch read the ticket before a person started it over (POST
 * /api/features/:key/start-over), its task started and its start note not yet written. It is a run
 * of the ticket as it was before the start over, whichever of the two notes would land first: the
 * launch looks at the ticket again, with the lease on its posts held, before it keeps or says
 * anything of the run's start, and its token carries what the launch read.
 */

const EARLIER = "aaaaaaaaaaaa";
const TASK_ID = "0123abcd0123abcd0123abcd0123abcd";
const SAVED = "5".repeat(40);
const OVER = say.startOverComment("octo-cat");
const runOf = (deliveryId: string) => createHash("sha256").update(`${deliveryId}\n${ISSUE_ID}`).digest("hex").slice(0, 12);
const RUN = runOf("delivery-1");
const startJob = (deliveryId = "delivery-1"): StartJob => ({
  kind: "start",
  candidate: { issueId: ISSUE_ID, action: "update", previousLabelIds: ["label-bug"] },
  deliveryId,
  baseUrl: BASE,
  receivedAt: NOW,
});
const earlierClaims: CodeClaims = { v: 1, runId: EARLIER, issueId: ISSUE_ID, issueKey: "ENG-42", repo: REPO, branch: BRANCH, exp: NOW / 1000 + 3600 };

/** The ticket's run before could not finish, and saved Claude's work on the ticket's branch: a run of the ticket as it is builds on it. */
const failedSaved = () => [
  say.startedComment({ repo: REPO, branch: BRANCH, runId: EARLIER, taskId: TASK_ID }),
  say.resultComment(earlierClaims, { status: "failed", summary: "Claude Code could not finish.", saved: SAVED }),
];

/**
 * That ticket, with a bucket: the run's own record, the daily sums, the lease on the ticket's posts
 * and what a launch read are kept. ECS's Stop is recorded.
 */
function scene(change: Partial<World> = {}) {
  const made = setup({ branches: [`site:${BRANCH}`], ...change });
  const bucket = taggedObjects();
  (made.deps.ui as { development: unknown }).development = { writes: bucket };
  const stops: string[] = [];
  made.deps.ui.runs = {
    logs: null,
    sessions: null,
    tasks: {
      describe: async () => null,
      stopRun: async (taskId: string, runId: string, reason: string): Promise<StopOutcome> => {
        stops.push(`${taskId} ${runId} ${reason}`);
        return { kind: "stopped", task: {} as never };
      },
    },
  } as unknown as Deps["ui"]["runs"];
  made.comments.push(...failedSaved());
  /** Once ECS has started a task, before the launch goes on. */
  const onLaunch = (then: () => void | Promise<void>) => {
    const launch = made.deps.launcher.launch;
    made.deps.launcher.launch = async (input) => {
      const arn = await launch(input);
      await then();
      return arn;
    };
  };
  const tokenOf = (nth = 0) => made.launches[nth]!.environment.AUTOPILOT_RUN_TOKEN!;
  const asWorker = (token: string, path: string, body?: unknown) =>
    http(httpEvent("POST", path, body === undefined ? "" : JSON.stringify(body), { authorization: `Bearer ${token}` }), made.deps);
  const keysOf = (runId: string) => [...bucket.saved.keys()].filter((key) => key.includes(runId));
  return { ...made, bucket, stops, onLaunch, tokenOf, asWorker, keysOf, record: (runId: string) => readRunRecord(bucket.saved.get(runRecordKey(runId)), runId) };
}

const claimsOf = (token: string) => verifyRunToken(token, RUN_KEY, NOW / 1000) as CodeClaims;
const RESULT = { status: "pr_opened", summary: "Changed two files.", prUrl: `https://github.com/${REPO}/pull/48` };

describe("a run whose launch read the ticket before the start over", () => {
  it("is over before it began when the start over lands between its task's start and its start note: its task is stopped, nothing of its start is kept or said, and its worker is refused every call", async () => {
    const made = scene();
    made.onLaunch(() => void made.comments.push(OVER));
    const outcome = (await handle(startJob(), made.deps)) as StartOutcome;
    expect(outcome).toEqual({ outcome: "ignored", reason: "the ticket was started over as the run started" });
    // ECS started it, on what the ticket said before: the branch with the saved work.
    expect(made.launches).toHaveLength(1);
    expect(claimsOf(made.tokenOf())).toMatchObject({ runId: RUN, branch: BRANCH, saved: SAVED, startOvers: 0 });
    // Nothing on the ticket after the start over: it stands as newly sent.
    expect(made.comments).toEqual([...failedSaved(), OVER]);
    expect(say.sinceStartOver(made.comments)).toEqual([]);
    // Its task is stopped; no watch is asked for, no record begun, no open run in the daily sums.
    expect(made.stops).toEqual([`0123abcd ${RUN} ENG-42 was started over as the run started: stopped by Autopilot`]);
    expect(made.jobs.filter((job) => job.kind === "watch")).toEqual([]);
    expect(made.keysOf(RUN)).toEqual([launchCountKey(RUN)]);
    expect(noted(made.deps)).toContain(`launch | run ${RUN}: ENG-42 was started over as the run started, so its task was stopped (stopped) and nothing was said on the ticket`);
    // The lease on the ticket's posts was let go.
    expect((await readPostLock(made.deps, made.bucket, "ENG-42"))?.held).toBe(false);

    // Its worker, called up by ECS in the meantime, is refused every call.
    for (const path of ["/runs/input", "/runs/token", "/runs/pull", "/runs/ask"]) {
      const answer = await made.asWorker(made.tokenOf(), path, {});
      expect([path, answer.statusCode, JSON.parse(answer.body)]).toEqual([path, 409, { error: "this run has ended" }]);
    }
    expect(made.tokens.filter((one) => one.access !== "read")).toEqual([]);
    // A result it hands in is kept with the run, and written nowhere on the ticket.
    expect((await made.asWorker(made.tokenOf(), "/runs/result", RESULT)).statusCode).toBe(409);
    expect(made.comments).toEqual([...failedSaved(), OVER]);
    expect(made.record(RUN)).toMatchObject({ endedAt: NOW, pr: { url: RESULT.prUrl } });

    // Found stopped later, by Home or the tick: the ticket names no such run, so nothing is said.
    const notes = made.comments.map((body, i) => ({ id: `n${i}`, body, createdAt: new Date(NOW + i * 1_000).toISOString() }));
    const told = await settleStopped(
      [{ id: ISSUE_ID, identifier: "ENG-42", notes } as unknown as BoardIssue],
      [{ taskId: "0123abcd", runId: RUN, startedBy: "autopilot/eng-42", lastStatus: "STOPPED", stopCode: "UserInitiated" }],
      made.deps,
    );
    expect(told).toEqual([]);
    expect(made.comments).toEqual([...failedSaved(), OVER]);
  });

  it("is over by its token's count, whichever note lands first; a run of the new beginning, and a token from before the count, are served as before", async () => {
    const made = scene();
    const late = say.startedComment({ repo: REPO, branch: BRANCH, runId: RUN, taskId: "0123abcd" });
    // A start note that landed after the start over in spite of all: its run is not of the new beginning.
    made.comments.push(OVER, late);
    const sign = (claims: RunClaims) => signRunToken(claims, RUN_KEY);
    const before: CodeClaims = { ...earlierClaims, runId: RUN, saved: SAVED, startOvers: 0 };
    for (const path of ["/runs/input", "/runs/token", "/runs/pull"]) expect((await made.asWorker(sign(before), path, {})).statusCode).toBe(409);
    expect((await made.asWorker(sign(before), "/runs/result", RESULT)).statusCode).toBe(409);
    expect(made.comments.at(-1)).toBe(late);
    expect(noted(made.deps)).toContain(`POST /runs/result | run ${RUN} handed in its result after ENG-42 was started over: kept with the run, not on the ticket`);
    // A planning run the same.
    const plan: PlanClaims = { v: 1, kind: "plan", runId: RUN, issueId: ISSUE_ID, issueKey: "ENG-42", exp: NOW / 1000 + 3600, startOvers: 0 };
    expect((await made.asWorker(sign(plan), "/runs/input")).statusCode).toBe(409);

    // The same notes, with the run's launch having read the start over: a run of the new beginning.
    const after: CodeClaims = { ...earlierClaims, runId: RUN, branch: `${BRANCH}-2`, startOvers: 1 };
    expect((await made.asWorker(sign(after), "/runs/input")).statusCode).toBe(200);
    expect((await made.asWorker(sign(after), "/runs/token")).statusCode).toBe(200);
    // A token from before the count was carried goes by the notes, as it always did.
    const old: CodeClaims = { ...earlierClaims, runId: RUN, branch: `${BRANCH}-2` };
    expect((await made.asWorker(sign(old), "/runs/input")).statusCode).toBe(200);
    expect((await made.asWorker(sign(earlierClaims), "/runs/input")).statusCode).toBe(409);
  });

  it("is not taken up again by a later pass of its launch after the start over: the first pass's count holds, its task is stopped, and nothing is said", async () => {
    for (const listed of [true, false]) {
      const made = scene();
      // The first pass reads the ticket, keeps what it read, starts the task, and dies before its note.
      let first = true;
      made.onLaunch(async () => {
        if (!first) return;
        first = false;
        await new Promise(() => undefined);
      });
      void handle(startJob(), made.deps);
      while (made.launches.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
      expect(made.bucket.saved.get(launchCountKey(RUN))).toMatchObject({ v: 1, runId: RUN, issueId: ISSUE_ID, startOvers: 0 });
      made.comments.push(OVER);
      // Lambda tries the job again: ECS lists the task still, or no longer.
      made.world.tasksForIssue = listed ? [TASK_ARN] : [];
      const again = (await handle(startJob(), made.deps)) as StartOutcome;
      expect(again).toEqual({
        outcome: "ignored",
        reason: listed ? "the ticket was started over as the run started" : "the ticket was started over since this run's launch read it",
      });
      expect(made.launches).toHaveLength(1);
      expect(made.stops).toEqual(listed ? [`0123abcd ${RUN} ENG-42 was started over as the run started: stopped by Autopilot`] : []);
      expect(made.comments).toEqual([...failedSaved(), OVER]);
      expect(made.jobs.filter((job) => job.kind === "watch")).toEqual([]);
    }
  });

  it("does not hold up the run that the start over starts, whether the old task is still alive or stopped, and nothing is written about the old run", async () => {
    for (const alive of [true, false]) {
      const made = scene();
      made.onLaunch(() => {
        if (!made.comments.includes(OVER)) made.comments.push(OVER);
      });
      expect(await handle(startJob(), made.deps)).toMatchObject({ outcome: "ignored" });
      // The start over put the label back on: a new delivery. The old worker is still stopping (a
      // runner lists it until it is gone), or has stopped and ECS holds its token.
      made.world.tasksForIssue = alive ? [TASK_ARN] : [];
      made.world.taskStates[TASK_ARN] = { lastStatus: alive ? "RUNNING" : "STOPPED", stopCode: "UserInitiated" };
      const next = (await handle(startJob("delivery-2"), made.deps)) as StartOutcome;
      expect(next).toEqual({ outcome: "started", runId: runOf("delivery-2"), taskArn: taskArn(2) });
      const claims = claimsOf(made.tokenOf(1));
      // Afresh, on the next free branch, by the ticket as it is since the start over.
      expect(claims).toMatchObject({ runId: runOf("delivery-2"), branch: `${BRANCH}-2`, startOvers: 1 });
      expect(claims).not.toHaveProperty("saved");
      // ECS is asked under a token of its own: never held for the old run's task.
      expect(made.launches[1]!.clientToken).not.toBe(made.launches[0]!.clientToken);
      // The ticket: the start over, then the new run's start. No word of the old run.
      expect(made.comments).toEqual([...failedSaved(), OVER, expect.stringContaining(`Run ${runOf("delivery-2")} started.`)]);
      expect(made.comments.some((body) => say.mentionsRun(body, RUN))).toBe(false);
      expect((await made.asWorker(made.tokenOf(1), "/runs/input")).statusCode).toBe(200);
    }
  });

  it("leaves a run started after the start over, and a ticket never started over, as they were: the lease is held from the look to the start note, then let go", async () => {
    for (const over of [false, true]) {
      const made = scene();
      if (over) made.comments.push(OVER);
      // While the start note is written, the lease on the ticket's posts is held: no start over can come between.
      const heldAtNote: boolean[] = [];
      const linear = made.deps.linear;
      made.deps.linear = async () => {
        const port = await linear();
        return new Proxy(port, {
          get: (target, name, receiver) =>
            name === "createComment"
              ? async (...args: Parameters<typeof port.createComment>) => {
                  heldAtNote.push((await readPostLock(made.deps, made.bucket, "ENG-42"))?.held === true);
                  return await target.createComment(...args);
                }
              : Reflect.get(target, name, receiver),
        });
      };
      const outcome = (await handle(startJob(), made.deps)) as StartOutcome;
      expect(outcome).toEqual({ outcome: "started", runId: RUN, taskArn: TASK_ARN });
      expect(heldAtNote).toEqual([true]);
      expect((await readPostLock(made.deps, made.bucket, "ENG-42"))?.held).toBe(false);
      const claims = claimsOf(made.tokenOf());
      expect(claims.startOvers).toBe(over ? 1 : 0);
      expect(claims.branch).toBe(over ? `${BRANCH}-2` : BRANCH);
      expect(made.stops).toEqual([]);
      expect(made.jobs.filter((job) => job.kind === "watch")).toHaveLength(1);
      expect(made.record(RUN)).toMatchObject({ ticket: "ENG-42" });
      expect((await made.asWorker(made.tokenOf(), "/runs/input")).statusCode).toBe(200);
      expect((await made.asWorker(made.tokenOf(), "/runs/token")).statusCode).toBe(200);
      // A ticket never started over is asked under the token it always had.
      if (!over) expect(made.launches[0]!.clientToken).toBe(createHash("sha256").update(`launch\n${ISSUE_ID}\n${EARLIER} ended`).digest("hex"));
    }
  });

  it("starts, and says so, without the lease when another post holds it past the wait, as before", async () => {
    const made = scene();
    expect(await takePostLease(made.deps, made.bucket, "ENG-42")).not.toBeNull();
    const outcome = (await handle(startJob(), made.deps)) as StartOutcome;
    expect(outcome).toEqual({ outcome: "started", runId: RUN, taskArn: TASK_ARN });
    expect(made.comments.at(-1)).toContain(`Run ${RUN} started.`);
    expect(noted(made.deps)).toContain(`launch | run ${RUN}'s start was looked at and said without the lease on ENG-42's posts`);
    // Its look still finds a start over already written, without the lease.
    const late = scene();
    expect(await takePostLease(late.deps, late.bucket, "ENG-42")).not.toBeNull();
    late.onLaunch(() => void late.comments.push(OVER));
    expect(await handle(startJob(), late.deps)).toEqual({ outcome: "ignored", reason: "the ticket was started over as the run started" });
    expect(late.comments).toEqual([...failedSaved(), OVER]);
  });

  it("is not started again by the tick when it promised a restart before the start over, and nobody is told the restart will not come", async () => {
    const promised = say.workerWentQuietComment(EARLIER, { lastStatus: "STOPPED", stopCode: "TerminationNotice" }, "again", true);
    const at = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
    const noteList = (bodies: string[]) => bodies.map((body, i) => ({ id: `n${i}`, body, createdAt: at(6 - i) }));
    const started = say.startedComment({ repo: REPO, branch: BRANCH, runId: EARLIER, taskId: "0123abcd" });
    // Promised after the ticket's newest start over: kept, as before. Before it: the start over took its place.
    expect(openPromises(noteList([started, promised]), ISSUE_ID).map((one) => one.runId)).toEqual([EARLIER]);
    expect(openPromises(noteList([OVER, started, promised]), ISSUE_ID).map((one) => one.runId)).toEqual([EARLIER]);
    expect(openPromises(noteList([started, promised, OVER]), ISSUE_ID)).toEqual([]);
    for (const over of [false, true]) {
      const made = scene();
      const notes = noteList(over ? [started, promised, OVER] : [started, promised]);
      made.comments.length = 0;
      made.comments.push(...notes.map((note) => note.body));
      const task = { taskId: "0123abcd", runId: EARLIER, startedBy: "autopilot/eng-42", lastStatus: "STOPPED", stopCode: "TerminationNotice", controlUrl: BASE };
      await settleStopped([{ id: ISSUE_ID, identifier: "ENG-42", notes } as unknown as BoardIssue], [task], made.deps);
      // Handed over again only when it was promised since the newest start over.
      expect(made.jobs.filter((job) => job.kind === "start")).toHaveLength(over ? 0 : 1);
      expect(made.comments).toHaveLength(notes.length);
    }
  });
});

describe("a stand-down whose stop fails", () => {
  const STOP_REASON = "ENG-42 was started over as the run started: stopped by Autopilot";
  const STOPPED: StopOutcome = { kind: "stopped", task: {} as never };
  const OTHER = "bbbbbbbbbbbb";
  const OTHER_ARN = taskArn(7);
  const down = () => new Error("ECS is down");
  const stopOf = (runId = RUN) => `0123abcd ${runId} ${STOP_REASON}`;
  const stoodDown = { outcome: "ignored", reason: "the ticket was started over as the run started" };

  /**
   * The scene, with ECS's Stop answering `answers` in turn (an Error is thrown), then stopping the
   * task as it is asked; and every wait the launch makes kept.
   */
  function failing(answers: (StopOutcome | Error)[]) {
    const made = scene();
    const queue = [...answers];
    made.deps.ui.runs.tasks.stopRun = async (taskId, runId, reason) => {
      made.stops.push(`${taskId} ${runId} ${reason}`);
      const next = queue.shift() ?? STOPPED;
      if (next instanceof Error) throw next;
      return next;
    };
    const slept: number[] = [];
    made.deps.sleep = async (ms) => void slept.push(ms);
    /** From now on, ECS's Stop answers these in turn. */
    const answer = (more: (StopOutcome | Error)[]) => void queue.splice(0, queue.length, ...more);
    /** The start over lands as the run's task starts: its launch stands it down. */
    const overAsItStarts = () =>
      made.onLaunch(() => {
        if (!made.comments.includes(OVER)) made.comments.push(OVER);
      });
    /** ECS lists `arn` for the ticket, alive, of run `runId`. */
    const live = (arn: string, runId: string) => {
      made.world.tasksForIssue = [arn];
      made.world.taskRuns[arn] = runId;
      made.world.taskStates[arn] = { lastStatus: "RUNNING" };
    };
    /** What run `runId`'s launch read of the ticket's start overs, as it kept it. */
    const keepCount = (runId: string, startOvers: number) =>
      made.bucket.saved.set(launchCountKey(runId), { v: 1, runId, issueId: ISSUE_ID, startOvers, at: new Date(NOW).toISOString() });
    const standDownNotes = () => noted(made.deps).filter((line) => line.startsWith(`launch | run ${RUN}: ENG-42 was started over as the run started`));
    return { ...made, slept, answer, overAsItStarts, live, keepCount, standDownNotes };
  }

  it("asks again when the stop throws, a quarter of a second apart, and says once how it went: nothing on the ticket, and the launch answers as before", async () => {
    for (const throws of [1, 2]) {
      const made = failing(Array.from({ length: throws }, down));
      made.overAsItStarts();
      expect(await handle(startJob(), made.deps)).toEqual(stoodDown);
      expect(made.stops).toEqual(Array.from({ length: throws + 1 }, () => stopOf()));
      expect(made.slept).toEqual(Array.from({ length: throws }, () => 250));
      expect(made.standDownNotes()).toEqual([
        `launch | run ${RUN}: ENG-42 was started over as the run started, so its task was stopped (stopped, asked ${throws + 1} times) and nothing was said on the ticket`,
      ]);
      expect(made.comments).toEqual([...failedSaved(), OVER]);
      expect(made.jobs.filter((job) => job.kind === "watch")).toEqual([]);
      expect(made.keysOf(RUN)).toEqual([launchCountKey(RUN)]);
      expect((await readPostLock(made.deps, made.bucket, "ENG-42"))?.held).toBe(false);
    }
  });

  it("asks no more once the stop is refused", async () => {
    for (const first of [[], [down()]]) {
      const made = failing([...first, { kind: "refused", why: "other_run" }]);
      made.overAsItStarts();
      expect(await handle(startJob(), made.deps)).toEqual(stoodDown);
      expect(made.stops).toHaveLength(first.length + 1);
      expect(made.slept).toHaveLength(first.length);
      const asked = first.length > 0 ? ", asked 2 times" : "";
      expect(made.standDownNotes()).toEqual([`launch | run ${RUN}: ENG-42 was started over as the run started, so its task was stopped (refused: other_run${asked}) and nothing was said on the ticket`]);
    }
  });

  it("says so once when every try throws, and the ticket's next launch asks that task to stop again and starts its own run all the same", async () => {
    for (const again of [STOPPED, down()]) {
      const made = failing([down(), down(), down()]);
      made.overAsItStarts();
      expect(await handle(startJob(), made.deps)).toEqual(stoodDown);
      expect(made.stops).toEqual([stopOf(), stopOf(), stopOf()]);
      expect(made.slept).toEqual([250, 250]);
      expect(made.standDownNotes()).toEqual([
        `launch | run ${RUN}: ENG-42 was started over as the run started, and its task could not be stopped in 3 tries: Error: ECS is down. Its worker is refused every call, the ticket's next launch asks for its stop again, and nothing was said on the ticket`,
      ]);
      expect(made.comments).toEqual([...failedSaved(), OVER]);

      // The start over put the label back on, and the old worker is still at work.
      made.live(TASK_ARN, RUN);
      made.answer([again]);
      made.slept.length = 0;
      const next = (await handle(startJob("delivery-2"), made.deps)) as StartOutcome;
      expect(next).toEqual({ outcome: "started", runId: runOf("delivery-2"), taskArn: taskArn(2) });
      expect(made.stops).toEqual([stopOf(), stopOf(), stopOf(), stopOf()]);
      expect(made.slept).toEqual([]);
      expect(noted(made.deps)).toContain(
        again instanceof Error
          ? `launch | run ${RUN}: ENG-42 was started over since its launch read it, and its task still runs: it could not be asked to stop again (Error: ECS is down), and run ${runOf("delivery-2")} goes on`
          : `launch | run ${RUN}: ENG-42 was started over since its launch read it, and its task still runs: asked to stop again (stopped)`,
      );
      expect(made.comments).toEqual([...failedSaved(), OVER, expect.stringContaining(`Run ${runOf("delivery-2")} started.`)]);
      expect(made.comments.some((body) => say.mentionsRun(body, RUN))).toBe(false);
    }
  });

  it("starts the new beginning's run all the same when the old task, asked again, is already stopping or over", async () => {
    for (const kind of ["stopping", "over"] as const) {
      const made = failing([down(), down(), down()]);
      made.overAsItStarts();
      await handle(startJob(), made.deps);
      made.live(TASK_ARN, RUN);
      made.answer([kind === "over" ? { kind, task: null } : { kind, task: {} as never }]);
      expect(await handle(startJob("delivery-2"), made.deps)).toEqual({ outcome: "started", runId: runOf("delivery-2"), taskArn: taskArn(2) });
      expect(made.stops).toHaveLength(4);
      expect(noted(made.deps)).toContain(`launch | run ${RUN}: ENG-42 was started over since its launch read it, and its task still runs: asked to stop again (${kind})`);
    }
  });

  it("asks no other task of the ticket to stop: a run of the same beginning, one the ticket says ended, or one whose beginning cannot be read", async () => {
    // A run of the ticket as it is since the start over, going: the ticket's run.
    const same = failing([]);
    same.comments.push(OVER);
    same.live(OTHER_ARN, OTHER);
    same.keepCount(OTHER, 1);
    expect(await handle(startJob(), same.deps)).toMatchObject({ outcome: "rejected", reason: "a run for this ticket is in progress" });
    expect(same.stops).toEqual([]);

    // A run of the beginning before, shutting down, whose end the ticket has (as a part of a plan's).
    const ended = failing([]);
    ended.comments.push(OVER);
    ended.live(OTHER_ARN, EARLIER);
    ended.keepCount(EARLIER, 0);
    expect(await handle(startJob(), ended.deps)).toMatchObject({ outcome: "started", runId: RUN });
    expect(ended.stops).toEqual([]);

    // One whose count was never kept, or cannot be read: as now, a run in progress.
    for (const unread of ["never kept", "not read"] as const) {
      const made = failing([]);
      made.comments.push(OVER);
      made.live(OTHER_ARN, OTHER);
      if (unread === "not read") {
        made.keepCount(OTHER, 0);
        const read = made.bucket.getJsonTagged;
        made.bucket.getJsonTagged = async (key) => (key === launchCountKey(OTHER) ? Promise.reject(new Error("S3 is down")) : read(key));
      }
      expect(await handle(startJob(), made.deps)).toMatchObject({ outcome: "rejected", reason: "a run for this ticket is in progress" });
      expect(made.stops).toEqual([]);
    }
  });

  it("does nothing new on a ticket never started over: no stop asked, no count read, no wait", async () => {
    const made = failing([]);
    made.live(OTHER_ARN, OTHER);
    made.keepCount(OTHER, 0);
    const reads: string[] = [];
    const read = made.bucket.getJsonTagged;
    made.bucket.getJsonTagged = async (key) => (reads.push(key), read(key));
    expect(await handle(startJob(), made.deps)).toMatchObject({ outcome: "rejected", reason: "a run for this ticket is in progress" });
    expect(made.stops).toEqual([]);
    expect(reads.filter((key) => key.startsWith("config/launches/"))).toEqual([]);
    expect(made.slept).toEqual([]);

    const plain = failing([]);
    expect(await handle(startJob(), plain.deps)).toMatchObject({ outcome: "started", runId: RUN });
    expect(plain.stops).toEqual([]);
    expect(plain.slept).toEqual([]);
  });
});
