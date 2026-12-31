import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { USAGE_ROLLUP_KEY, defaultRunSkills, readRunRecord, readUsageRollup, runRecordKey, signRunToken, verifyRunToken, type RunClaims, setRepositories } from "@autopilot/core";
import { LaunchConflict, type TaskState, type TaskSummary } from "@autopilot/connectors/aws";
import { HttpError } from "@autopilot/connectors/http";
import type { LinearIssue } from "@autopilot/connectors/linear";
import { keptSecrets, missingEnv, parseSecrets, readEnv, type ControlSecrets } from "../src/config";
import { handle } from "../src/handler";
import type { HttpResponse } from "../src/http";
import type { Deps, ObjectStorePort, StartJob, WatchJob } from "../src/ports";
import { recentDecisions } from "../src/recent";
import { againOf, causeOf, claimEnding, claimPromise, overInLinear, restartRunId, startAgain } from "../src/restart";
import { INSTALL_STOP_CODE } from "@autopilot/connectors/docker";
import * as say from "../src/messages";
import type { SelfcheckResult } from "../src/selfcheck";
import type { StartOutcome } from "../src/start";
import {
  BASE,
  BRANCH,
  HOST,
  ISSUE,
  ISSUE_ID,
  NOW,
  REPO,
  RUN_KEY,
  TASK_ARN,
  WEBHOOK_SECRET,
  checkedKey,
  http,
  httpEvent,
  noted,
  setup,
  taggedObjects,
  taskArn,
  type World,
} from "./world";
import { TEST_REPOS } from "../../../packages/core/test/repositories";

/** The id a delivery gives its run: the start job derives it the same way. */
const runOf = (deliveryId: string) =>
  createHash("sha256").update(`${deliveryId}\n${ISSUE_ID}`).digest("hex").slice(0, 12);

function linearEvent(payload: Record<string, unknown>, options: { secret?: string; host?: string } = {}) {
  const body = JSON.stringify({ webhookTimestamp: NOW - 1_000, ...payload });
  const signature = createHmac("sha256", options.secret ?? WEBHOOK_SECRET)
    .update(body)
    .digest("hex");
  return httpEvent(
    "POST",
    "/webhooks/linear",
    body,
    { "Linear-Signature": signature, "Linear-Delivery": "delivery-1", "Linear-Event": "Issue" },
    options.host,
  );
}

const LABEL_ADDED = {
  type: "Issue",
  action: "update",
  data: { id: ISSUE.id },
  updatedFrom: { labelIds: ["label-bug"] },
};

const startJob = (change: Partial<StartJob> = {}): StartJob => ({
  kind: "start",
  candidate: { issueId: ISSUE.id, action: "update", previousLabelIds: ["label-bug"] },
  deliveryId: "delivery-1",
  baseUrl: BASE,
  receivedAt: NOW,
  ...change,
});

const RUN_ID = "0123456789ab";
const watchJob = (change: Partial<WatchJob> = {}): WatchJob => ({
  kind: "watch",
  runId: RUN_ID,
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

const asWorker = (path: string, body: unknown, token = signRunToken(claims(), RUN_KEY)) =>
  httpEvent("POST", path, body === undefined ? "" : JSON.stringify(body), {
    authorization: `Bearer ${token}`,
  });

const start = async (event: unknown, deps: Deps) => (await handle(event, deps)) as StartOutcome;
const watch = async (event: unknown, deps: Deps) =>
  (await handle(event, deps)) as { outcome: string };

/** A clock that moves only when the function waits. */
function movingClock(deps: Deps) {
  let clock = NOW;
  deps.now = () => clock;
  deps.sleep = async (ms) => {
    clock += ms;
  };
  return { elapsed: () => clock - NOW };
}

describe("the two doors", () => {
  it("answers the health check and nothing unknown", async () => {
    const { deps } = setup();
    expect((await http(httpEvent("GET", "/health"), deps)).statusCode).toBe(200);
    expect((await http(httpEvent("GET", "/"), deps)).statusCode).toBe(404);
    expect((await http(httpEvent("GET", "/webhooks/linear"), deps)).statusCode).toBe(404);
    expect((await http(httpEvent("POST", "/runs/other"), deps)).statusCode).toBe(404);
  });

  it("never lets a request through the URL pose as a direct invocation", async () => {
    for (const job of [startJob(), watchJob(), { kind: "selfcheck" }]) {
      const { deps, launches, comments, jobs } = setup({
        taskState: { lastStatus: "STOPPED", stopCode: "TaskFailedToStart" },
      });
      const posing = { ...httpEvent("POST", "/nothing", JSON.stringify(job)), ...job };
      expect((await http(posing, deps)).statusCode).toBe(404);
      expect(launches).toHaveLength(0);
      expect(comments).toHaveLength(0);
      expect(jobs).toHaveLength(0);
    }
  });

  it("rejects a direct invocation it does not know", async () => {
    const { deps } = setup();
    await expect(handle({ kind: "other" }, deps)).rejects.toThrow("Unknown event");
    // The one-minute timer's call is known, and never fails.
    await expect(handle({ autopilot: "tick" }, deps)).resolves.toEqual({ outcome: "tick" });
    await expect(handle({ autopilot: "other" }, deps)).rejects.toThrow("Unknown event");
    await expect(handle(null, deps)).rejects.toThrow("Unknown event");
  });

  it("tells a caller nothing when something breaks inside", async () => {
    const { deps } = setup({ secretsError: new Error("AccessDenied for arn:aws:secret") });
    const response = await http(linearEvent(LABEL_ADDED), deps);
    expect(response.statusCode).toBe(500);
    expect(response.body).toBe(JSON.stringify({ error: "internal error" }));
    // The reason is kept for the self-check instead.
    const last = deps.recent.list().at(-1)!;
    expect(last.what).toBe("POST /webhooks/linear");
    expect(last.outcome).toContain("AccessDenied");
  });

  it("refuses a body that is too large before reading it", async () => {
    const { deps, comments, jobs } = setup();
    const big = httpEvent("POST", "/runs/result", "x".repeat(100_001), {
      authorization: `Bearer ${signRunToken(claims(), RUN_KEY)}`,
    });
    expect((await http(big, deps)).statusCode).toBe(413);
    const huge = httpEvent("POST", "/webhooks/linear", "x".repeat(2_000_001));
    expect((await http(huge, deps)).statusCode).toBe(413);
    expect(comments).toHaveLength(0);
    expect(jobs).toHaveLength(0);
  });
});

describe("Linear webhook", () => {
  it("hands a signed label change to the start job", async () => {
    const { deps, jobs } = setup();
    const response = await http(linearEvent(LABEL_ADDED), deps);
    expect(response.statusCode).toBe(200);
    expect(jobs).toEqual([startJob({ deliveryId: expect.stringMatching(/^[0-9a-f]{64}$/) })]);
  });

  it("checks the signature on the bytes Linear sent, however Lambda hands them over", async () => {
    const { deps, jobs } = setup();
    const event = linearEvent({ ...LABEL_ADDED, note: "héllo ✓" });
    const encoded = {
      ...event,
      body: Buffer.from(event.body, "utf8").toString("base64"),
      isBase64Encoded: true,
    };
    expect((await http(encoded, deps)).statusCode).toBe(200);
    expect(jobs).toHaveLength(1);
  });

  it("names an event by its signed body, not by a header or its send time", async () => {
    const { deps, jobs } = setup();
    await http(linearEvent(LABEL_ADDED), deps);
    // The same event sent again: a new send time, and a delivery header someone changed.
    const again = linearEvent({ ...LABEL_ADDED, webhookTimestamp: NOW - 30_000 });
    again.headers["Linear-Delivery"] = "something-else";
    await http(again, deps);
    // Another event on the same ticket.
    await http(linearEvent({ ...LABEL_ADDED, updatedFrom: { labelIds: [] } }), deps);

    const ids = jobs.map((job) => (job as StartJob).deliveryId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it("passes on the labels the event itself reports", async () => {
    const { deps, jobs } = setup();
    await http(
      linearEvent({ ...LABEL_ADDED, data: { id: ISSUE.id, labelIds: ["label-bug", "label-auto"] } }),
      deps,
    );
    expect((jobs[0] as StartJob).candidate).toEqual({
      issueId: ISSUE.id,
      action: "update",
      previousLabelIds: ["label-bug"],
      currentLabelIds: ["label-bug", "label-auto"],
    });
  });

  it("refuses a wrong signature", async () => {
    const { deps, jobs } = setup();
    const response = await http(linearEvent(LABEL_ADDED, { secret: "not-the-secret" }), deps);
    expect(response.statusCode).toBe(401);
    expect(jobs).toHaveLength(0);
  });

  it("acknowledges but ignores an old delivery", async () => {
    const { deps, jobs } = setup();
    const old = linearEvent({ ...LABEL_ADDED, webhookTimestamp: NOW - 5 * 60_000 });
    const response = await http(old, deps);
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).ignored).toMatch(/older than a minute/);
    expect(jobs).toHaveLength(0);
  });

  it("ignores events that cannot be the label being added", async () => {
    const { deps, jobs } = setup();
    for (const payload of [
      { ...LABEL_ADDED, updatedFrom: { title: "old title" } },
      { ...LABEL_ADDED, action: "remove" },
      { type: "Comment", action: "create", data: { id: "comment-1" } },
    ]) {
      const response = await http(linearEvent(payload), deps);
      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).ignored).toBeTruthy();
    }
    expect(jobs).toHaveLength(0);
  });

  it("does not guess its own address", async () => {
    const { deps, jobs } = setup();
    const response = await http(linearEvent(LABEL_ADDED, { host: "example.com" }), deps);
    expect(response.statusCode).toBe(500);
    expect(jobs).toHaveLength(0);
  });
});

describe("start job", () => {
  it("begins the run's own record as its task starts: how its Claude Code signs in", async () => {
    const { deps } = setup();
    const bucket = taggedObjects();
    (deps.ui as { development: unknown }).development = { writes: bucket };
    const outcome = await start(startJob(), deps);
    expect(outcome.outcome).toBe("started");
    const runId = runOf("delivery-1");
    expect(readRunRecord(bucket.saved.get(runRecordKey(runId)), runId)).toMatchObject({
      ticket: "ENG-42",
      title: "[FE-web] Replace manifest placeholders",
      kind: "code",
      model: "claude-opus-5-6",
      billing: "subscription",
      // Labelled in Linear: nobody pressed Send.
      sentBy: null,
      endedAt: null,
    });
    // Open in the daily sums until it hands in its result.
    const doc = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!;
    expect(doc.open!.map((one) => one.runId)).toEqual([runId]);
    // The ticket is named once, for the Usage page: its title and repository from the start, no call made for them.
    expect(doc.tickets).toEqual([{ key: "ENG-42", title: "[FE-web] Replace manifest placeholders", repo: expect.stringMatching(/\//) }]);
  });

  it("starts one task for a newly labelled ticket", async () => {
    const { deps, launches, comments, tokens, jobs } = setup();
    const outcome = await start(startJob(), deps);
    const runId = runOf("delivery-1");
    expect(outcome).toEqual({ outcome: "started", runId, taskArn: TASK_ARN });

    expect(launches).toHaveLength(1);
    const launch = launches[0]!;
    expect(launch).toMatchObject({ issueKey: "ENG-42" });
    expect(launch.clientToken).toMatch(/^[0-9a-f]{64}$/);
    expect(launch.environment).toMatchObject({
      AUTOPILOT_CONTROL_URL: BASE,
      AUTOPILOT_RUN_ID: runId,
    });
    expect(Object.keys(launch.environment).sort()).toEqual([
      "AUTOPILOT_CLAUDE_EFFORT",
      "AUTOPILOT_CLAUDE_MODEL",
      "AUTOPILOT_CLAUDE_PLAN",
      "AUTOPILOT_CONTROL_URL",
      "AUTOPILOT_RUN_ID",
      "AUTOPILOT_RUN_TOKEN",
    ]);
    // Nobody is linked to the ticket's assignee: the shared Claude token, and a run token that names no person (Team, step 3).
    expect(launch.environment.AUTOPILOT_CLAUDE_PLAN).toBe("shared");
    expect(verifyRunToken(launch.environment.AUTOPILOT_RUN_TOKEN, RUN_KEY, NOW / 1000)?.person).toBeUndefined();
    // Nobody picked a model for the ticket: the default.
    expect(launch.environment).toMatchObject({ AUTOPILOT_CLAUDE_MODEL: "claude-opus-5-6", AUTOPILOT_CLAUDE_EFFORT: "max" });

    const token = launch.environment.AUTOPILOT_RUN_TOKEN;
    expect(verifyRunToken(token, RUN_KEY, NOW / 1000)).toEqual({
      v: 1,
      runId,
      issueId: ISSUE.id,
      issueKey: "ENG-42",
      repo: REPO,
      branch: BRANCH,
      // 45 minutes of work, 2 hours of waiting on the person at most, and time to report.
      exp: NOW / 1000 + 14 * 24 * 60 * 60,
      // The ticket was never started over, as its launch read it.
      startOvers: 0,
    });

    // Checking for an existing branch must not mint a token that can write.
    expect(tokens).toEqual([{ repo: "site", access: "read" }]);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("started on this ticket");
    expect(comments[0]).toContain(BRANCH);
    expect(comments[0]).toContain("0123abcd");
    expect(comments[0]).toContain(`Run ${runId} started.`);
    // It says what Claude Code works with: the run page reads it back.
    expect(comments[0]).toContain("- Model: `claude-opus-5-6` at `max` effort");
    // The new task is handed to the watcher.
    expect(jobs).toEqual([watchJob({ runId })]);
  });

  it("starts the run on the model and effort picked when the ticket was sent", async () => {
    const bucket = (getJson: ObjectStorePort["getJson"]): ObjectStorePort => ({
      getJson: async (key) => getJson(checkedKey(key)),
      putJson: async (key) => void checkedKey(key),
      uploadUrl: async (key) => (checkedKey(key), ""),
      downloadUrl: async (key) => (checkedKey(key), ""),
    });
    const picked = setup();
    const read: string[] = [];
    picked.deps.ui.objects = bucket(async (key) => {
      read.push(key);
      return { v: 1, model: "claude-haiku-5-5", effort: "low", by: "octo-cat", at: "2026-12-09T00:00:00.000Z" };
    });
    await start(startJob(), picked.deps);
    // Read once as the run starts, and kept with it: the run's own settings (none yet), the pick,
    // and the repository's settings for the skills its input gives. Then the pick once more, as
    // the task has started, for who sent it (the run's own record).
    const once = [
      expect.stringMatching(/^transcripts\/sessions\/[0-9a-f]{12}\/settings\.json$/),
      "config/claude/ENG-42.json",
      "config/skills/settings.json",
      "config/claude/ENG-42.json",
    ];
    expect(read).toEqual(once);
    expect(picked.launches[0]!.environment).toMatchObject({
      AUTOPILOT_CLAUDE_MODEL: "claude-haiku-5-5",
      AUTOPILOT_CLAUDE_EFFORT: "low",
    });
    // Its note says the pick it was started with, read once.
    expect(picked.comments[0]).toContain("- Model: `claude-haiku-5-5` at `low` effort");
    expect(read).toEqual(once);

    // A skill picked with it goes to the worker, and the note says so.
    const withSkill = setup();
    withSkill.deps.ui.objects = bucket(async () => ({ v: 1, model: "claude-sonnet-5-6", effort: "high", skill: "team-task", by: "octo-cat" }));
    await start(startJob(), withSkill.deps);
    expect(withSkill.launches[0]!.environment).toMatchObject({
      AUTOPILOT_CLAUDE_MODEL: "claude-sonnet-5-6",
      AUTOPILOT_CLAUDE_EFFORT: "high",
      AUTOPILOT_CLAUDE_SKILL: "team-task",
    });
    expect(withSkill.comments[0]).toContain("- Skill: `team-task`, as picked when it was sent");
    // An imported skill's name is never said: only that one was picked.
    expect(say.startedComment({ repo: "example-org/web", branch: "b", runId: RUN_ID, taskId: "t", claude: { model: "claude-sonnet-5-6", effort: "high", skill: "safe-migrations" }, skillImported: true })).toContain(
      "- Skill: an imported skill, as picked when it was sent",
    );
    // One that is not a skill's name is dropped: Claude decides, and the model still holds.
    const badSkill = setup();
    badSkill.deps.ui.objects = bucket(async () => ({ v: 1, model: "claude-sonnet-5-6", effort: "high", skill: "../etc/passwd" }));
    await start(startJob(), badSkill.deps);
    expect(badSkill.launches[0]!.environment).toMatchObject({ AUTOPILOT_CLAUDE_MODEL: "claude-sonnet-5-6" });
    expect(badSkill.launches[0]!.environment).not.toHaveProperty("AUTOPILOT_CLAUDE_SKILL");
    expect(badSkill.comments[0]).not.toContain("- Skill:");
    // Without a skill, nothing about one.
    expect(picked.launches[0]!.environment).not.toHaveProperty("AUTOPILOT_CLAUDE_SKILL");
    expect(picked.comments[0]).not.toContain("- Skill:");

    // A pick that cannot be read, or is not one Autopilot offers, does not hold the run back.
    for (const getJson of [
      async () => {
        throw new Error("S3 is down");
      },
      async () => ({ v: 1, model: "claude-opus-4-1", effort: "max" }),
    ]) {
      const other = setup();
      other.deps.ui.objects = bucket(getJson);
      expect(await start(startJob(), other.deps)).toMatchObject({ outcome: "started" });
      expect(other.launches[0]!.environment).toMatchObject({
        AUTOPILOT_CLAUDE_MODEL: "claude-opus-5-6",
        AUTOPILOT_CLAUDE_EFFORT: "max",
      });
    }
  });

  it("does nothing when the same delivery arrives a second time", async () => {
    const { deps, launches, comments, jobs } = setup();
    await start(startJob(), deps);
    const second = await start(startJob(), deps);
    expect(second).toMatchObject({ outcome: "ignored" });
    expect(launches).toHaveLength(1);
    expect(comments).toHaveLength(1);
    expect(jobs).toHaveLength(1);
  });

  it("does not repeat a refusal either", async () => {
    const { deps, comments } = setup({ branchExists: true });
    expect((await start(startJob(), deps)).outcome).toBe("rejected");
    expect((await start(startJob(), deps)).outcome).toBe("ignored");
    expect(comments).toHaveLength(1);
    // Labelling the ticket again is a new delivery, and gets a new answer.
    expect((await start(startJob({ deliveryId: "delivery-2" }), deps)).outcome).toBe("rejected");
    expect(comments).toHaveLength(2);
  });

  const tokenFor = (state: string) =>
    createHash("sha256").update(`launch\n${ISSUE_ID}\n${state}`).digest("hex");
  /** The token requests share for ten minutes when ECS holds one that nothing alive stands behind. */
  const sharedFor = (refused: string, at: number) =>
    createHash("sha256")
      .update(`held by nothing alive\n${refused}\n${Math.floor(at / (10 * 60_000))}`)
      .digest("hex");
  const firstLines = (comments: string[]) => comments.map((comment) => comment.split("\n")[0]);
  const CAME_FIRST = { outcome: "rejected", reason: "another request for this ticket came first" };

  it("gives ECS one token for a ticket from one run's end to the next", async () => {
    // The same delivery twice is the very same request: ECS hands back the same task.
    const one = setup();
    const two = setup();
    await start(startJob(), one.deps);
    await start(startJob(), two.deps);
    expect(two.launches[0]).toEqual(one.launches[0]);
    expect(one.launches[0]!.clientToken).toBe(tokenFor("no run has ended"));

    // Another delivery for the ticket as it stands is another run under the same token.
    // ECS does not start it next to the first.
    const other = setup();
    await start(startJob({ deliveryId: "delivery-2" }), other.deps);
    expect(other.launches[0]!.clientToken).toBe(one.launches[0]!.clientToken);
    expect(other.launches[0]!.environment.AUTOPILOT_RUN_ID).toBe(runOf("delivery-2"));
    expect(other.launches[0]!.environment).not.toEqual(one.launches[0]!.environment);

    // Only a run's end makes the token a new one. Not a note that a run started, not one
    // that a request was turned away, and not somebody's own comment.
    const noEnding = [
      say.startedComment({ repo: REPO, branch: BRANCH, runId: "a".repeat(12), taskId: "0123abcd" }),
      say.alreadyRunningComment("b".repeat(12)),
      say.busyComment("c".repeat(12), 2, 2),
      say.couldNotStartComment("d".repeat(12), "ECS said no"),
      "Run 0123456789ab ended.",
    ];
    const still = setup();
    still.comments.push(...noEnding);
    await start(startJob(), still.deps);
    expect(still.launches[0]!.clientToken).toBe(tokenFor("no run has ended"));

    const later = setup();
    const before = runOf("delivery-0");
    const ended = say.workerWentQuietComment(before, { lastStatus: "STOPPED" });
    later.comments.push(ended, ...noEnding);
    await start(startJob(), later.deps);
    expect(later.launches[0]!.clientToken).toBe(tokenFor(`${before} ended`));

    // A run ends once. A second note about an older end, landing late, takes nothing back.
    const older = say.workerWentQuietComment("e".repeat(12), { lastStatus: "STOPPED" });
    expect(say.lastEndedRun([older, ended, older])).toBe(before);
    expect(say.lastEndedRun([ended, older])).toBe("e".repeat(12));
    expect(say.lastEndedRun(noEnding)).toBeNull();
  });

  it("starts no second task when the label comes again before ECS lists the first", async () => {
    // ECS lists a task only a moment after it started. Here it never does.
    const { deps, launches, comments, world } = setup();
    expect((await start(startJob(), deps)).outcome).toBe("started");
    expect(firstLines(comments)).toEqual(["**Autopilot** started on this ticket."]);

    // The ticket says the run started. That is no ending, so to ECS the ticket is where it
    // was, and ECS refuses the second request.
    expect(await start(startJob({ deliveryId: "delivery-2" }), deps)).toEqual(CAME_FIRST);
    // Being turned away is no ending either: not as "already working", not for a full house.
    world.running = 2;
    expect(await start(startJob({ deliveryId: "delivery-3" }), deps)).toMatchObject({
      reason: "at the concurrency limit",
    });
    world.running = 0;
    expect(await start(startJob({ deliveryId: "delivery-4" }), deps)).toEqual(CAME_FIRST);
    expect(launches).toHaveLength(1);
    expect(firstLines(comments).slice(1)).toEqual([
      "**Autopilot** is already working on this ticket. It did not start a second run.",
      "**Autopilot** did not start: 2 runs are in progress and the limit is 2.",
      "**Autopilot** is already working on this ticket. It did not start a second run.",
    ]);
  });

  it("takes a task that ECS cannot describe for one that is alive", async () => {
    const { deps, launches, world } = setup();
    await start(startJob(), deps);
    // A task that was started a second ago may not be known to DescribeTasks yet.
    world.taskState = null;
    expect(await start(startJob({ deliveryId: "delivery-2" }), deps)).toEqual(CAME_FIRST);
    world.describeError = new Error("ThrottlingException");
    expect(await start(startJob({ deliveryId: "delivery-3" }), deps)).toEqual(CAME_FIRST);
    // Nor is a task on its way down a task that has stopped.
    world.describeError = undefined;
    world.taskState = { lastStatus: "DEPROVISIONING", stopCode: "EssentialContainerExited" };
    expect(await start(startJob({ deliveryId: "delivery-4" }), deps)).toEqual(CAME_FIRST);
    expect(launches).toHaveLength(1);
  });

  it("starts again after a run whose task stopped without a word", async () => {
    const { deps, launches, comments, world, jobs } = setup();
    await start(startJob(), deps);
    // The worker died after the watcher had stopped looking, so the ticket never heard.
    // ECS no longer lists the task, and still holds its token.
    world.taskStates[TASK_ARN] = {
      lastStatus: "STOPPED",
      stopCode: "EssentialContainerExited",
      exitCode: 137,
    };

    const again = await start(startJob({ deliveryId: "delivery-2" }), deps);
    expect(again).toEqual({ outcome: "started", runId: runOf("delivery-2"), taskArn: taskArn(2) });
    expect(launches).toHaveLength(2);
    // The dead run gets its last word first. That is the ending the new task starts after.
    expect(firstLines(comments)).toEqual([
      "**Autopilot** started on this ticket.",
      "**Autopilot**'s worker stopped without reporting a result, so this run is over.",
      "**Autopilot** started on this ticket.",
    ]);
    expect(comments[1]).toContain("exit code: 137");
    expect(comments[1]!.split("\n").at(-1)).toBe(`Run ${runOf("delivery-1")} ended.`);
    expect(launches[1]!.clientToken).toBe(tokenFor(`${runOf("delivery-1")} ended`));
    expect(jobs.at(-1)).toEqual(watchJob({ runId: runOf("delivery-2"), taskArn: taskArn(2) }));
  });

  it("starts one task when two requests find the same dead run", async () => {
    const { deps, launches, comments, world } = setup();
    await start(startJob(), deps);
    world.taskStates[TASK_ARN] = { lastStatus: "STOPPED" };
    world.launchesAtOnce = 2;
    const outcomes = await Promise.all([
      start(startJob({ deliveryId: "delivery-2" }), deps),
      start(startJob({ deliveryId: "delivery-3" }), deps),
    ]);
    // Both are refused under the dead run's token, both say the run is over, and both ask
    // again under the token that follows. ECS takes one.
    expect(launches).toHaveLength(2);
    expect(outcomes.map((outcome) => outcome.outcome).sort()).toEqual(["rejected", "started"]);
    expect(outcomes.find((outcome) => outcome.outcome === "rejected")).toEqual(CAME_FIRST);
    expect(firstLines(comments).filter((line) => line === "**Autopilot** started on this ticket.")).toHaveLength(2);
  });

  it("does not take a dead run's ending for its own when the ticket cannot be told", async () => {
    const { deps, launches, comments, world } = setup();
    await start(startJob(), deps);
    world.taskStates[TASK_ARN] = { lastStatus: "STOPPED" };
    const linear = await deps.linear();
    deps.linear = async () => ({
      ...linear,
      createComment: async (issueId, body) => {
        if (body.includes("stopped without reporting")) throw new Error("Linear answered 502");
        await linear.createComment(issueId, body);
      },
    });
    // Without the ending on the ticket there is no new token to ask under. Nothing starts.
    const outcome = await start(startJob({ deliveryId: "delivery-2" }), deps);
    expect(outcome).toMatchObject({ outcome: "failed" });
    expect(launches).toHaveLength(1);
    expect(firstLines(comments).at(-1)).toBe("**Autopilot** could not start.");
  });

  it("works through more than one dead run, and stops asking at some point", async () => {
    const { deps, launches, comments, world, rereadNotes } = setup();
    await start(startJob(), deps);
    world.taskStates[TASK_ARN] = { lastStatus: "STOPPED" };
    await start(startJob({ deliveryId: "delivery-2" }), deps);
    // The second run dies without a word as well, and the note that the first one ended is gone,
    // from Autopilot's record too. The ticket is back where it began, and ECS remembers both tasks.
    world.taskStates[taskArn(2)] = { lastStatus: "STOPPED" };
    comments.splice(1, 1);
    rereadNotes();
    expect(firstLines(comments)).toEqual([
      "**Autopilot** started on this ticket.",
      "**Autopilot** started on this ticket.",
    ]);

    const third = await start(startJob({ deliveryId: "delivery-3" }), deps);
    expect(third).toEqual({ outcome: "started", runId: runOf("delivery-3"), taskArn: taskArn(3) });
    expect(launches[2]!.clientToken).toBe(tokenFor(`${runOf("delivery-2")} ended`));
    expect(comments.slice(2).map((comment) => comment.split("\n").at(-1))).toEqual([
      `Run ${runOf("delivery-1")} ended.`,
      `Run ${runOf("delivery-2")} ended.`,
      `Run ${runOf("delivery-3")} started.`,
    ]);

    // An ECS that refuses whatever it is asked is asked three times, and no more.
    const stuck = setup();
    let asked = 0;
    stuck.deps.launcher.launch = async () => {
      asked++;
      throw new LaunchConflict([]);
    };
    const outcome = await start(startJob(), stuck.deps);
    expect(outcome).toMatchObject({ outcome: "failed" });
    expect(asked).toBe(3);
    expect(stuck.comments[0]).toContain("**Autopilot** could not start.");
    expect(stuck.comments[0]).toContain("ECS still holds this ticket for runs that have stopped");
  });

  it("starts one task when ECS holds a token that no task stands behind", async () => {
    // ECS says the token is taken and names no task. No task of this ticket can be alive
    // under it then, and there is no run to write an ending for.
    const refused = tokenFor("no run has ended");
    const { deps, launches } = setup({ heldForNoTask: [refused] });
    expect((await start(startJob(), deps)).outcome).toBe("started");
    expect(launches[0]!.clientToken).toBe(sharedFor(refused, NOW));

    // A second request meets the same refusal and goes on under the same token, where ECS
    // has the first one's task. It is not listed yet, and still no second task starts.
    expect(await start(startJob({ deliveryId: "delivery-2" }), deps)).toEqual(CAME_FIRST);
    expect(launches).toHaveLength(1);

    // Ten minutes on, the token is another one: a ticket cannot stay shut.
    const later = setup({ heldForNoTask: [refused] });
    later.deps.now = () => NOW + 10 * 60_000;
    await start(startJob({ receivedAt: NOW + 10 * 60_000 }), later.deps);
    expect(later.launches[0]!.clientToken).toBe(sharedFor(refused, NOW + 10 * 60_000));
    expect(later.launches[0]!.clientToken).not.toBe(launches[0]!.clientToken);
  });

  it("still starts when a dead run's ending is on the ticket and moves it nowhere new", async () => {
    // A ticket with more notes than Autopilot reads. An old run's ending has dropped out of
    // sight and a late second copy of it has not, so the ticket seems to be back where the
    // dead run started from.
    const old = "e".repeat(12);
    const oldEnded = say.workerWentQuietComment(old, { lastStatus: "STOPPED" });
    const { deps, launches, comments, world, rereadNotes } = setup();
    comments.push(oldEnded);
    await start(startJob(), deps);
    expect(launches[0]!.clientToken).toBe(tokenFor(`${old} ended`));
    world.taskStates[TASK_ARN] = { lastStatus: "STOPPED" };
    const dead = say.workerWentQuietComment(runOf("delivery-1"), { lastStatus: "STOPPED" });
    comments.splice(0, comments.length, comments[1]!, dead, oldEnded);
    // Autopilot's own record of the notes says the same.
    rereadNotes();

    const again = await start(startJob({ deliveryId: "delivery-2" }), deps);
    expect(again).toMatchObject({ outcome: "started", runId: runOf("delivery-2") });
    // Every task under the token has stopped, so nothing is alive there, and the ticket's
    // notes give no other token. The dead run is not given a second ending.
    expect(launches[1]!.clientToken).toBe(sharedFor(tokenFor(`${old} ended`), NOW));
    expect(firstLines(comments.slice(3))).toEqual(["**Autopilot** started on this ticket."]);
  });

  it("starts one run when the label is added twice in the same moment", async () => {
    // Neither request sees the other's task: ECS lists a task only a moment after it started.
    const { deps, launches, comments, jobs } = setup({ launchesAtOnce: 2 });
    const outcomes = await Promise.all([
      start(startJob(), deps),
      start(startJob({ deliveryId: "delivery-2" }), deps),
    ]);
    expect(launches).toHaveLength(1);
    expect(outcomes.map((outcome) => outcome.outcome).sort()).toEqual(["rejected", "started"]);
    expect(outcomes.find((outcome) => outcome.outcome === "rejected")).toMatchObject({
      reason: "another request for this ticket came first",
    });
    expect(comments.map((comment) => comment.split("\n")[0]).sort()).toEqual([
      "**Autopilot** is already working on this ticket. It did not start a second run.",
      "**Autopilot** started on this ticket.",
    ]);
    // One task, one watcher.
    expect(jobs).toHaveLength(1);
  });

  it("takes up its own task when its delivery comes again and the ticket still says nothing", async () => {
    const { deps, launches, comments } = setup();
    // The note that the run started is lost on its way to Linear.
    const linear = await deps.linear();
    let lost = true;
    deps.linear = async () => ({
      ...linear,
      createComment: async (issueId, body) => {
        if (lost) {
          lost = false;
          throw new Error("Linear answered 502");
        }
        await linear.createComment(issueId, body);
      },
    });
    expect((await start(startJob(), deps)).outcome).toBe("started");
    expect(comments).toHaveLength(0);

    // The same delivery, received a second later: the same run, but its token would end a
    // second later, so to ECS it is another request under the same token.
    const again = await start(startJob({ receivedAt: NOW + 1_000 }), deps);
    expect(again).toEqual({ outcome: "started", runId: runOf("delivery-1"), taskArn: TASK_ARN });
    expect(launches).toHaveLength(1);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("started on this ticket");
  });

  it("finishes what an earlier pass began when that pass died after starting the task", async () => {
    // The task for this very delivery is there, and the ticket says nothing yet.
    const { deps, launches, comments, jobs } = setup({
      tasksForIssue: [TASK_ARN],
      taskState: { lastStatus: "PENDING", runId: runOf("delivery-1") },
    });
    const outcome = await start(startJob(), deps);
    expect(outcome).toMatchObject({ outcome: "started", taskArn: TASK_ARN });
    expect(launches).toHaveLength(0);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("started on this ticket");
    expect(jobs).toEqual([watchJob({ runId: runOf("delivery-1") })]);
  });

  it("starts nothing while the ticket's notes cannot be read, and says so", async () => {
    // The notes are all Autopilot remembers of a ticket: whether a run is under way, and
    // which run ended last. Without them it cannot tell ECS which launch this is.
    const { deps, launches, comments } = setup({ commentsError: new Error("Linear answered 500") });
    const outcome = await start(startJob(), deps);
    expect(outcome.outcome).toBe("failed");
    expect(launches).toHaveLength(0);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("**Autopilot** could not start.");
    expect(comments[0]).toContain("Linear did not hand over this ticket's comments");
    expect(comments[0]).toContain("Linear answered 500");
    expect(comments[0]!.split("\n").at(-1)).toBe(`Run ${runOf("delivery-1")} did not start.`);
  });

  it("asks Linear for the notes a second time before it gives up", async () => {
    const { deps, launches } = setup();
    const linear = await deps.linear();
    let asked = 0;
    const waited: number[] = [];
    deps.sleep = async (ms) => void waited.push(ms);
    deps.linear = async () => ({
      ...linear,
      commentBodies: async (issueId) => {
        if (++asked === 1) throw new Error("Linear answered 502");
        return await linear.commentBodies(issueId);
      },
    });
    expect((await start(startJob(), deps)).outcome).toBe("started");
    expect(launches).toHaveLength(1);
    expect(waited).toEqual([1_000]);
  });

  it("still says it started when the watcher could not be handed the task", async () => {
    const { deps, comments } = setup();
    deps.enqueue = async () => {
      throw new Error("TooManyRequestsException");
    };
    expect((await start(startJob(), deps)).outcome).toBe("started");
    expect(comments[0]).toContain("started on this ticket");
    expect(noted(deps)).toContain("watch | not handed over: Error: TooManyRequestsException");
  });

  it("starts nothing, and says nothing, when the label came off while the start was under way", async () => {
    const { deps, launches, comments } = setup();
    const linear = await deps.linear();
    let reads = 0;
    // The first read finds the label; the ticket is taken off Autopilot before ECS is asked.
    deps.linear = async () => ({
      ...linear,
      getIssue: async (id) => {
        const issue = await linear.getIssue(id);
        return ++reads === 1 || !issue ? issue : { ...issue, labels: issue.labels.filter((label) => label.id !== "label-auto") };
      },
    });
    expect(await start(startJob(), deps)).toEqual({ outcome: "ignored", reason: "the ticket no longer carries the label" });
    expect(launches).toHaveLength(0);
    expect(comments).toHaveLength(0);
    // A ticket that cannot be read again is told the run could not start, and nothing starts.
    reads = 0;
    deps.linear = async () => ({
      ...linear,
      getIssue: async (id) => {
        if (++reads > 1) throw new Error("Linear answered 502");
        return await linear.getIssue(id);
      },
    });
    expect((await start(startJob(), deps)).outcome).toBe("failed");
    expect(launches).toHaveLength(0);
    expect(comments[0]).toContain("Linear answered 502");
  });

  it("stays silent unless this event really put the label on the ticket", async () => {
    const candidate = (change: Partial<StartJob["candidate"]>): Partial<StartJob> => ({
      candidate: { issueId: ISSUE.id, action: "update", previousLabelIds: ["label-bug"], ...change },
    });
    const quiet: [Partial<World>, Partial<StartJob>][] = [
      [{ issue: null }, {}],
      [{ issue: { ...ISSUE, teamKey: "OPS" } }, {}],
      [{ issue: { ...ISSUE, labels: [{ id: "label-bug", name: "Bug" }] } }, {}],
      // The label was there before this event.
      [{}, candidate({ previousLabelIds: ["label-auto"] })],
      // Another label was added, and by the time the ticket is read the trigger label has
      // followed in a later event. That later event starts the run, not this one.
      [{}, candidate({ previousLabelIds: [], currentLabelIds: ["label-bug"] })],
      // The ticket was created without the label, which came a moment later.
      [{}, candidate({ action: "create", previousLabelIds: undefined, currentLabelIds: [] })],
      [{}, { baseUrl: "https://example.com" }],
    ];
    for (const [worldChange, jobChange] of quiet) {
      const { deps, launches, comments, jobs } = setup(worldChange);
      const outcome = await start(startJob(jobChange), deps);
      expect(outcome.outcome).toBe("ignored");
      expect(launches).toHaveLength(0);
      expect(comments).toHaveLength(0);
      expect(jobs).toHaveLength(0);
    }
    const { deps, launches } = setup();
    expect((await start({ kind: "start", candidate: {} }, deps)).outcome).toBe("ignored");
    expect(launches).toHaveLength(0);
  });

  it("starts when the event's own labels include the trigger label", async () => {
    for (const candidate of [
      { issueId: ISSUE.id, action: "create" as const },
      { issueId: ISSUE.id, action: "create" as const, currentLabelIds: ["label-auto"] },
      {
        issueId: ISSUE.id,
        action: "update" as const,
        previousLabelIds: ["label-bug"],
        currentLabelIds: ["label-bug", "label-auto"],
      },
    ]) {
      const { deps, launches } = setup();
      expect((await start(startJob({ candidate }), deps)).outcome).toBe("started");
      expect(launches).toHaveLength(1);
    }
  });

  it("says on the ticket why it did not start", async () => {
    const cases: [Partial<World>, RegExp, Partial<StartJob>?][] = [
      [{ tasksForIssue: [TASK_ARN] }, /already working on this ticket/],
      [{ running: 2 }, /2 runs are in progress and the limit is 2/],
      [{ installationId: null }, /not installed on `acme\/site`/],
      [{ branchExists: true }, /`autopilot\/eng-42-replace-manifest-placeholders` already exists/],
      // Lambda held the job back for a long time.
      [{}, /reached it 7 minutes late/, { receivedAt: NOW - 7 * 60_000 }],
    ];
    for (const [worldChange, wording, jobChange] of cases) {
      const { deps, launches, comments, jobs } = setup(worldChange);
      const outcome = await start(startJob(jobChange), deps);
      expect(outcome.outcome).toBe("rejected");
      expect(launches).toHaveLength(0);
      expect(jobs).toHaveLength(0);
      expect(comments).toHaveLength(1);
      expect(comments[0]).toMatch(wording);
      expect(comments[0]).toContain(`Run ${runOf("delivery-1")} did not start.`);
    }
  });

  it("goes by Settings' runs at once: a limit set there, and no limit when none is", async () => {
    // The world keeps a limit of 2, as a person may set it: with five running, the house is full.
    const { deps, launches, comments, config } = setup({ running: 5 });
    expect(await start(startJob(), deps)).toMatchObject({ outcome: "rejected", reason: "at the concurrency limit" });
    expect(comments[0]).toContain("5 runs are in progress and the limit is 2.");

    // Lifted in Settings, the limit is gone for the very next start: nothing is deployed.
    delete config.saved["runs-at-once"];
    expect((await start(startJob({ deliveryId: "delivery-2" }), deps)).outcome).toBe("started");
    expect(launches).toHaveLength(1);
  });

  it("reports a failed launch without leaking a credential", async () => {
    const leaked = `ghs_${"A".repeat(36)}`;
    const { deps, comments, jobs } = setup({
      launchError: new Error(`ECS did not start the task: bad thing ${leaked}`),
    });
    const outcome = await start(startJob(), deps);
    expect(outcome.outcome).toBe("failed");
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("could not start");
    expect(comments[0]).toContain("ECS did not start the task");
    expect(comments[0]).not.toContain(leaked);
    expect(jobs).toHaveLength(0);
  });

  it("fails loudly before the ticket is known, so that Lambda tries again", async () => {
    const { deps, comments } = setup();
    const linear = await deps.linear();
    deps.linear = async () => ({
      ...linear,
      getIssue: async () => {
        throw new Error("Linear answered 503");
      },
    });
    await expect(handle(startJob(), deps)).rejects.toThrow("Linear answered 503");
    expect(comments).toHaveLength(0);
    expect(noted(deps)).toEqual(["start job | failed: Error: Linear answered 503"]);
  });
});

describe("watching a new task", () => {
  it("looks for forty seconds, then hands the watch to the next pass", async () => {
    const { deps, comments, jobs } = setup({ taskState: { lastStatus: "PENDING" } });
    const clock = movingClock(deps);
    let looks = 0;
    const describeTask = deps.launcher.describe;
    deps.launcher.describe = async (arn) => {
      looks += 1;
      return describeTask(arn);
    };

    expect(await watch(watchJob(), deps)).toEqual({ outcome: "still watching" });
    expect(looks).toBe(9);
    expect(clock.elapsed()).toBe(40_000);
    expect(jobs).toEqual([watchJob({ pass: 2 })]);
    expect(comments).toHaveLength(0);
    // A task that is simply still there is not worth a line in the self-check.
    expect(noted(deps)).toEqual([]);
  });

  it("keeps watching a running task: one that dies at once must still be seen", async () => {
    const { deps, comments, jobs } = setup({ taskState: { lastStatus: "RUNNING" } });
    movingClock(deps);
    await watch(watchJob({ pass: 3 }), deps);
    expect(jobs).toEqual([watchJob({ pass: 4 })]);
    expect(comments).toHaveLength(0);
  });

  it("says so on the ticket when ECS could not start the task", async () => {
    const { deps, comments, jobs } = setup({
      taskState: {
        lastStatus: "STOPPED",
        stopCode: "TaskFailedToStart",
        stoppedReason: "CannotPullContainerError: image :live not found",
      },
    });
    const outcome = await watch(watchJob(), deps);
    expect(outcome.outcome).toContain("did not start");
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("worker task did not start");
    expect(comments[0]).toContain("CannotPullContainerError");
    expect(comments[0]).toContain(`Run ${RUN_ID} ended.`);
    expect(jobs).toHaveLength(0);
    expect(noted(deps)).toEqual([
      `watch | run ${RUN_ID}: the task did not start, said so on the ticket`,
    ]);
  });

  it("closes the stopped task's run in the daily sums, and says the same when the bucket fails", async () => {
    const stopped = { lastStatus: "STOPPED", stopCode: "TaskFailedToStart", stoppedReason: "CannotPullContainerError: image :live not found" } as const;
    const { deps } = setup({ taskState: stopped });
    const bucket = taggedObjects();
    (deps.ui as { development: unknown }).development = { writes: bucket };
    bucket.saved.set(USAGE_ROLLUP_KEY, { v: 1, since: new Date(NOW).toISOString(), days: [], ids: ["handed-in-1"], open: [{ runId: RUN_ID, at: NOW - 60_000 }] });
    const outcome = await watch(watchJob(), deps);
    const doc = readUsageRollup(bucket.saved.get(USAGE_ROLLUP_KEY))!;
    expect(doc.open).toEqual([]);
    expect(doc.lost).toEqual([{ runId: RUN_ID, from: NOW - 60_000, to: NOW }]);
    // A bucket that fails changes nothing about what the watch says.
    const failing = setup({ taskState: stopped });
    (failing.deps.ui as { development: unknown }).development = {
      writes: { getJsonTagged: async () => { throw new Error("bucket down"); }, putJsonIf: async () => { throw new Error("bucket down"); } },
    };
    const same = await watch(watchJob(), failing.deps);
    expect(same.outcome).toBe(outcome.outcome);
    expect(failing.comments).toHaveLength(1);
  });

  it("says so when the task ran and stopped without a result", async () => {
    const { deps, comments, jobs } = setup({
      taskState: {
        lastStatus: "STOPPED",
        stopCode: "EssentialContainerExited",
        stoppedReason: "Essential container in task exited",
        exitCode: 137,
      },
    });
    await watch(watchJob({ pass: 4 }), deps);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("stopped without reporting a result");
    expect(comments[0]).toContain("exit code: 137 (killed, most often for using too much memory)");
    expect(comments[0]).toContain(`Run ${RUN_ID} ended.`);
    // Its worker died: the run starts again by itself, once, as if the label had just been added.
    expect(comments[0]!.split("\n")).toContain(`It has most likely pushed nothing. ${say.STARTS_AGAIN}`);
    expect(jobs).toEqual([
      {
        kind: "start",
        candidate: { issueId: ISSUE.id, action: "update", previousLabelIds: ["label-bug"], currentLabelIds: ["label-auto", "label-bug"] },
        deliveryId: `restart-${RUN_ID}`,
        baseUrl: BASE,
        receivedAt: NOW,
      },
    ]);
  });

  it("starts a run that AWS stopped again by itself, once, and the start job takes it", async () => {
    const { deps, comments, jobs, launches } = setup({
      taskState: { lastStatus: "STOPPED", stopCode: "TerminationNotice", stoppedReason: "Task stopped due to a Fargate maintenance event" },
    });
    await watch(watchJob({ pass: 2 }), deps);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.split("\n")[0]).toBe(
      "**Autopilot**'s worker stopped without reporting a result: AWS stopped its task, so this run is over.",
    );
    expect(comments[0]).toContain("stop code: TerminationNotice");
    // A note that the task was found stopped: the worker's own result still counts if it comes.
    expect(say.readNote(comments[0]!)).toMatchObject({ kind: "worker_quiet", state: "ended", runId: RUN_ID });
    expect(noted(deps)).toEqual([
      `start again | run ${RUN_ID}: started again as run ${restartRunId(RUN_ID, ISSUE_ID)}`,
      `watch | run ${RUN_ID}: the task stopped without a result (aws), said so on the ticket, and started it again`,
    ]);

    // The start job takes the ticket as it takes a label put on: one new run.
    const job = jobs.find((entry) => entry.kind === "start")!;
    expect(await start(job, deps)).toMatchObject({ outcome: "started", runId: restartRunId(RUN_ID, ISSUE_ID) });
    expect(launches).toHaveLength(1);
    // Asked twice, it starts nothing more.
    expect(await start(job, deps)).toMatchObject({ outcome: "ignored" });
    expect(launches).toHaveLength(1);
  });

  it("starts a run a self-hosted install stopped again by itself, and says the install stopped it, not AWS", async () => {
    const { deps, comments, jobs } = setup({
      taskState: { lastStatus: "STOPPED", stopCode: INSTALL_STOP_CODE, stoppedReason: "Autopilot was stopped or upgraded", exitCode: 143 },
    });
    await watch(watchJob({ pass: 2 }), deps);
    expect(comments[0]!.split("\n")[0]).toBe("**Autopilot**'s worker stopped without reporting a result: Autopilot was stopped or upgraded, so this run is over.");
    expect(comments[0]!.split("\n")).toContain(`It has most likely pushed nothing. ${say.STARTS_AGAIN}`);
    expect(say.readNote(comments[0]!)).toMatchObject({ kind: "worker_quiet", state: "ended" });
    expect(jobs).toEqual([expect.objectContaining({ kind: "start", deliveryId: `restart-${RUN_ID}` })]);
  });

  it("leaves a promised restart for the next minute when its claim cannot be read or written, and still writes an ending", async () => {
    const { deps, jobs, launches } = setup({
      taskState: { lastStatus: "STOPPED", stopCode: "TerminationNotice", stoppedReason: "Task stopped due to a Fargate maintenance event" },
    });
    await watch(watchJob({ pass: 2 }), deps);
    const job = jobs.find((entry) => entry.kind === "start")!;
    const kept = deps.ui.ops.writes;
    deps.ui.ops = {
      ...deps.ui.ops,
      writes: {
        getJsonTagged: async () => {
          throw new Error("SlowDown");
        },
        putJsonIf: async () => {
          throw new Error("SlowDown");
        },
      },
    };
    // The cutoff may hold it: the start waits, and nothing is written on the ticket.
    expect(await claimPromise(deps, restartRunId(RUN_ID, ISSUE_ID))).toBe(false);
    expect(await start(job, deps)).toMatchObject({ outcome: "ignored" });
    expect(launches).toHaveLength(0);
    // An ending written twice is better than never.
    expect(await claimEnding(deps, "aaaa11112222")).toBe(true);

    // The next hand-over, with the bucket back, starts it.
    deps.ui.ops = { ...deps.ui.ops, writes: kept };
    expect(await start(job, deps)).toMatchObject({ outcome: "started", runId: restartRunId(RUN_ID, ISSUE_ID) });
    expect(launches).toHaveLength(1);
  });

  it("leaves a run a person stopped in AWS stopped", async () => {
    const { deps, comments, jobs } = setup({
      taskState: { lastStatus: "STOPPED", stopCode: "UserInitiated", stoppedReason: "Task stopped by user" },
    });
    await watch(watchJob({ pass: 2 }), deps);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.split("\n")[0]).toBe("**Autopilot**'s worker stopped without reporting a result, so this run is over.");
    expect(comments[0]).toContain("To try again, remove the `autopilot` label and add it back.");
    expect(comments[0]).not.toContain(say.STARTS_AGAIN);
    expect(jobs).toHaveLength(0);
  });

  it("leaves a run that AWS stopped stopped when the ticket is over in Linear", async () => {
    // ENG-634's shape: the ticket's pull request was merged on GitHub while a run was still on
    // it, and Linear marked the ticket done. Had AWS lost that run, nothing was left to redo.
    const lost = { lastStatus: "STOPPED", stopCode: "TerminationNotice", stoppedReason: "Task stopped due to a Fargate maintenance event" };
    for (const stateType of ["completed", "canceled", "duplicate"]) {
      const { deps, comments, jobs } = setup({ taskState: lost, issue: { ...structuredClone(ISSUE), stateType } });
      await watch(watchJob({ pass: 2 }), deps);
      expect(comments, stateType).toHaveLength(1);
      // The note says what happened, and does not promise a start that will not come.
      expect(comments[0], stateType).toContain("AWS stopped its task, so this run is over.");
      expect(comments[0], stateType).not.toContain(say.STARTS_AGAIN);
      expect(comments[0], stateType).toContain("To try again, remove the `autopilot` label and add it back.");
      expect(jobs, stateType).toHaveLength(0);
    }
  });

  it("still starts a planned ticket's run again when Linear has the ticket as done", async () => {
    // Linear marks a ticket done when its first pull request merges: a plan's other parts may
    // still be to do, and the run on one of them is started again as before.
    const { deps, comments, jobs } = setup({
      taskState: { lastStatus: "STOPPED", stopCode: "TerminationNotice" },
      issue: { ...structuredClone(ISSUE), title: "Replace manifest placeholders everywhere", stateType: "completed" },
    });
    await watch(watchJob({ pass: 2 }), deps);
    expect(comments[0]!.split("\n")).toContain(`It has most likely pushed nothing. ${say.STARTS_AGAIN}`);
    expect(jobs).toEqual([expect.objectContaining({ kind: "start", deliveryId: `restart-${RUN_ID}` })]);
  });

  it("starts nothing again on a ticket that was closed after its note was written", async () => {
    // The note said it starts again, and the ticket was cancelled before the start was handed on.
    const { deps, jobs } = setup({ issue: { ...structuredClone(ISSUE), stateType: "canceled" } });
    expect(await startAgain(deps, { issueId: ISSUE_ID, runId: RUN_ID, baseUrl: BASE })).toBe("over");
    expect(jobs).toHaveLength(0);
    expect(noted(deps)).toEqual([`start again | run ${RUN_ID}: not started again, the ticket is canceled in Linear`]);
    // What over means: dropped, or done with one pull request and no plan.
    expect(overInLinear({ title: "[BE] Export orders", stateType: "completed" })).toBe(true);
    expect(overInLinear({ title: "Export orders", stateType: "completed" })).toBe(false);
    expect(overInLinear({ title: "Export orders", stateType: "duplicate" })).toBe(true);
    expect(overInLinear({ title: "[BE] Export orders", stateType: "started" })).toBe(false);
    expect(overInLinear({ title: "[BE] Export orders" })).toBe(false);
  });

  it("does not start a third time a run that was itself started again", async () => {
    const first = "fedcba987654";
    const again = restartRunId(first, ISSUE_ID);
    const { deps, comments, jobs } = setup({
      taskState: { lastStatus: "STOPPED", stopCode: "InfrastructureHealth" },
    });
    // The first run was stopped by AWS and started again: the run watched now is that one.
    comments.push(say.workerWentQuietComment(first, { lastStatus: "STOPPED", stopCode: "InfrastructureHealth" }, "again", true));
    await watch(watchJob({ runId: again, pass: 2 }), deps);
    expect(comments).toHaveLength(2);
    expect(comments[1]).toContain("This run was itself started again after a stop, so it is not started a third time.");
    expect(comments[1]).not.toContain(say.STARTS_AGAIN);
    expect(jobs).toHaveLength(0);
  });

  it("starts nothing again for a watch handed over before the watcher knew the address", async () => {
    const { deps, comments, jobs } = setup({
      taskState: { lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 1 },
    });
    await watch(watchJob({ pass: 2, baseUrl: undefined }), deps);
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain("To try again, remove the `autopilot` label and add it back.");
    expect(jobs).toHaveLength(0);
  });

  it("writes one note when two find the task stopped at once", async () => {
    const { deps, comments, jobs } = setup({
      taskState: { lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 137 },
    });
    await Promise.all([watch(watchJob({ pass: 2 }), deps), watch(watchJob({ pass: 7 }), deps)]);
    expect(comments).toHaveLength(1);
    expect(jobs.filter((job) => job.kind === "start")).toHaveLength(1);
  });

  it("says nothing when the worker has already reported", async () => {
    const { deps, comments, jobs } = setup({
      taskState: { lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 1 },
    });
    await http(
      asWorker(
        "/runs/result",
        { status: "failed", summary: "The Claude token was not accepted." },
        signRunToken(claims({ runId: RUN_ID }), RUN_KEY),
      ),
      deps,
    );
    expect(comments).toHaveLength(1);
    const outcome = await watch(watchJob(), deps);
    expect(outcome.outcome).toContain("the ticket has its result");
    expect(comments).toHaveLength(1);
    expect(jobs).toHaveLength(0);
  });

  it("does not report twice", async () => {
    const { deps, comments } = setup({
      taskState: { lastStatus: "STOPPED", stopCode: "TaskFailedToStart" },
    });
    await watch(watchJob(), deps);
    await watch(watchJob(), deps);
    expect(comments).toHaveLength(1);
  });

  it("goes on to the next pass when ECS or Linear cannot be asked", async () => {
    const ecsDown = setup({ describeError: new Error("ThrottlingException") });
    movingClock(ecsDown.deps);
    await watch(watchJob(), ecsDown.deps);
    expect(ecsDown.jobs).toEqual([watchJob({ pass: 2 })]);
    expect(ecsDown.comments).toHaveLength(0);
    expect(noted(ecsDown.deps)[0]).toContain("ThrottlingException");

    const linearDown = setup({
      taskState: { lastStatus: "STOPPED", stopCode: "TaskFailedToStart" },
      commentsError: new Error("Linear answered 502"),
    });
    await watch(watchJob(), linearDown.deps);
    expect(linearDown.jobs).toEqual([watchJob({ pass: 2 })]);
    expect(linearDown.comments).toHaveLength(0);
  });

  it("stops after the last pass, and never hands on a tenth", async () => {
    const still = setup({ taskState: { lastStatus: "RUNNING" } });
    movingClock(still.deps);
    await watch(watchJob({ pass: 9 }), still.deps);
    expect(still.jobs).toHaveLength(0);
    expect(still.comments).toHaveLength(0);
    expect(noted(still.deps)).toEqual([
      `watch | run ${RUN_ID}: stopped watching, task is RUNNING`,
    ]);

    // On its way down when the watching ends: nobody will look again, so say it now. Its
    // container ended by itself, so it starts again; the watch hands on nothing.
    const stopping = setup({
      taskState: { lastStatus: "DEPROVISIONING", stopCode: "EssentialContainerExited" },
    });
    movingClock(stopping.deps);
    await watch(watchJob({ pass: 9 }), stopping.deps);
    expect(stopping.comments).toHaveLength(1);
    expect(stopping.jobs).toEqual([expect.objectContaining({ kind: "start", deliveryId: `restart-${RUN_ID}` })]);
  });

  it("ignores a job it cannot read, and never fails", async () => {
    for (const bad of [
      watchJob({ pass: 10 }),
      watchJob({ pass: 0 }),
      watchJob({ runId: "not-a-run" }),
      watchJob({ taskArn: "https://example.com/task" }),
    ]) {
      const { deps, comments, jobs } = setup({
        taskState: { lastStatus: "STOPPED", stopCode: "TaskFailedToStart" },
      });
      expect(await watch(bad, deps)).toEqual({ outcome: "ignored: malformed job" });
      expect(comments).toHaveLength(0);
      expect(jobs).toHaveLength(0);
    }

    // Lambda runs a failed job again, so even a broken hand-over ends quietly.
    const { deps } = setup({ taskState: { lastStatus: "PENDING" } });
    movingClock(deps);
    deps.enqueue = async () => {
      throw new Error("ServiceException");
    };
    expect(await watch(watchJob(), deps)).toEqual({ outcome: "failed" });
    expect(noted(deps)).toEqual(["watch | failed: Error: ServiceException"]);
  });
});

describe("worker routes", () => {
  it("refuses a missing, forged or expired run token", async () => {
    const { deps, tokens, comments } = setup();
    const expired = signRunToken(claims({ exp: NOW / 1000 - 1 }), RUN_KEY);
    const forged = signRunToken(claims(), "x".repeat(40));
    for (const event of [
      httpEvent("POST", "/runs/input"),
      asWorker("/runs/input", undefined, expired),
      asWorker("/runs/token", undefined, forged),
      asWorker("/runs/result", { status: "failed", summary: "x" }, "not-a-token"),
    ]) {
      expect((await http(event, deps)).statusCode).toBe(401);
    }
    expect(tokens).toHaveLength(0);
    expect(comments).toHaveLength(0);
  });

  it("gives a worker its ticket, its repository and a token for that repository only", async () => {
    const { deps, tokens } = setup();
    const response = await http(asWorker("/runs/input", undefined), deps);
    expect(response.statusCode).toBe(200);
    // With the repositories in force, which the worker goes by (repositories.ts).
    expect(JSON.parse(response.body)).toEqual({
      repositories: TEST_REPOS,
      runId: "aaaa11112222",
      issue: {
        id: ISSUE.id,
        key: "ENG-42",
        title: ISSUE.title,
        description: ISSUE.description,
        url: ISSUE.url,
      },
      repo: {
        owner: "acme",
        name: "site",
        cloneUrl: `https://github.com/${REPO}.git`,
        defaultBranch: "main",
      },
      branch: BRANCH,
      github: { token: "token-write", expiresAt: "2030-01-01T00:00:00Z" },
      author: {
        name: "autopilot[bot]",
        email: "999+autopilot[bot]@users.noreply.github.com",
      },
      // The repository's settings for skills: the defaults, until Settings → Skills keeps any.
      skills: defaultRunSkills(null),
      // The other repositories in Settings, which it may read and never change (run-context.ts).
      others: [
        { name: "backend", kind: "backend", what: "the backend: the API and the services behind both apps" },
        { name: "mobile", kind: "mobile", what: "the mobile app (React Native)" },
      ],
    });
    expect(tokens).toEqual([{ repo: "site", access: "write" }]);
  });

  it("issues a fresh token on request", async () => {
    const { deps } = setup();
    const response = await http(asWorker("/runs/token/", undefined), deps);
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).token).toBe("token-write");
  });

  it("refuses a run token for a repository Autopilot does not know", async () => {
    const { deps, tokens } = setup();
    const other = signRunToken(claims({ repo: "acme/something-else" }), RUN_KEY);
    expect((await http(asWorker("/runs/token", undefined, other), deps)).statusCode).toBe(403);
    expect(tokens).toHaveLength(0);
  });

  it("posts the pull request on the ticket", async () => {
    const { deps, comments } = setup();
    const response = await http(
      asWorker("/runs/result", {
        status: "pr_opened",
        summary: "Replaced the placeholders. Thanks @someone.",
        prUrl: `https://github.com/${REPO}/pull/17`,
      }),
      deps,
    );
    expect(response.statusCode).toBe(200);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.split("\n")[0]).toBe(
      `**Autopilot** opened a pull request: https://github.com/${REPO}/pull/17`,
    );
    expect(comments[0]).toContain("> Replaced the placeholders.");
    expect(comments[0]!.split("\n").at(-1)).toBe("Run aaaa11112222 ended.");
    expect(comments[0]).not.toContain("@someone");
  });

  it("says a run its worker was told to stop was stopped, not that it could not finish", async () => {
    const { deps, comments } = setup();
    const response = await http(
      asWorker("/runs/result", {
        status: "failed",
        summary: "The task was stopped from outside before starting Claude Code.",
        logTail: "git clone ...",
        stopped: true,
      }),
      deps,
    );
    expect(response.statusCode).toBe(200);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.split("\n")[0]).toBe(
      "**Autopilot** stopped this run before it finished. Its worker was told to stop.",
    );
    expect(comments[0]).toContain("> The task was stopped from outside before starting Claude Code.");
    expect(comments[0]).not.toContain("could not finish");
    expect(comments[0]).not.toContain("Last output");
    expect(say.readNote(comments[0]!)).toMatchObject({ kind: "stopped", state: "ended", runId: "aaaa11112222" });
  });

  describe("a run its worker was told to stop: ECS says who stopped it", () => {
    const TASK_ID = "0123456789abcdef0123456789abcdef";
    const stoppedRun = (state: TaskState | null) => {
      // ECS is asked by the task's ARN, made from the cluster's.
      const scene = setup({ taskStates: { [`arn:aws:ecs:us-east-1:111111111111:task/acme-production/${TASK_ID}`]: state } });
      scene.comments.push(say.startedComment({ repo: REPO, branch: BRANCH, runId: "aaaa11112222", taskId: TASK_ID }));
      return scene;
    };
    const stoppedResult = {
      status: "failed",
      summary: "The task was stopped from outside before opening the pull request.",
      stopped: true,
    };

    it("says AWS stopped it, and starts it again by itself, once", async () => {
      const { deps, comments, jobs } = stoppedRun({
        lastStatus: "DEACTIVATING",
        stopCode: "TerminationNotice",
        stoppedReason: "Task stopped due to a Fargate maintenance event",
      });
      const response = await http(asWorker("/runs/result", stoppedResult), deps);
      expect(response.statusCode).toBe(200);
      expect(comments).toHaveLength(2);
      const lines = comments[1]!.split("\n");
      expect(lines[0]).toBe("**Autopilot**'s worker was stopped by AWS before it finished.");
      expect(lines).toContain(say.STARTS_AGAIN);
      expect(comments[1]).toContain("> The task was stopped from outside before opening the pull request.");
      expect(say.readNote(comments[1]!)).toMatchObject({ kind: "interrupted", state: "ended", runId: "aaaa11112222" });
      expect(jobs).toEqual([expect.objectContaining({ kind: "start", deliveryId: "restart-aaaa11112222", baseUrl: BASE })]);

      // The worker asks again because its answer was lost: the same job, which starts one run.
      expect((await http(asWorker("/runs/result", stoppedResult), deps)).statusCode).toBe(200);
      expect(comments).toHaveLength(2);
      expect(new Set(jobs.map((job) => JSON.stringify(job))).size).toBe(1);
    });

    it("says AWS stopped it, and starts nothing again on a ticket that is over in Linear", async () => {
      const scene = stoppedRun({ lastStatus: "DEACTIVATING", stopCode: "TerminationNotice" });
      scene.world.issue = { ...structuredClone(ISSUE), stateType: "completed" };
      expect((await http(asWorker("/runs/result", stoppedResult), scene.deps)).statusCode).toBe(200);
      const lines = scene.comments[1]!.split("\n");
      expect(lines[0]).toBe("**Autopilot**'s worker was stopped by AWS before it finished.");
      expect(lines).not.toContain(say.STARTS_AGAIN);
      expect(scene.jobs).toHaveLength(0);
    });

    it("says a self-hosted install stopped it as it was stopped or upgraded, and starts it again by itself", async () => {
      // A Docker worker reports while it is being stopped: the stop code is there from the moment it is asked.
      const { deps, comments, jobs } = stoppedRun({ lastStatus: "RUNNING", stopCode: INSTALL_STOP_CODE, stoppedReason: "Autopilot was stopped or upgraded" });
      expect((await http(asWorker("/runs/result", stoppedResult), deps)).statusCode).toBe(200);
      const lines = comments[1]!.split("\n");
      expect(lines[0]).toBe("**Autopilot**'s worker was stopped before it finished, when Autopilot was stopped or upgraded.");
      expect(lines).toContain(say.STARTS_AGAIN);
      expect(comments[1]).not.toContain("AWS");
      expect(say.readNote(comments[1]!)).toMatchObject({ kind: "interrupted", state: "ended", runId: "aaaa11112222", by: "install" });
      expect(jobs).toEqual([expect.objectContaining({ kind: "start", deliveryId: "restart-aaaa11112222", baseUrl: BASE })]);
    });

    it("starts a run the install stopped again however often that happens, and others once", () => {
      const before = "bbbb11112222";
      const again = restartRunId(before, ISSUE.id);
      const said = [say.startedComment({ repo: REPO, branch: BRANCH, runId: before, taskId: TASK_ID })];
      expect(causeOf({ lastStatus: "STOPPED", stopCode: INSTALL_STOP_CODE })).toBe("install");
      expect(againOf("install", again, said, ISSUE.id, true)).toBe("again");
      expect(againOf("aws", again, said, ISSUE.id, true)).toBe("once_already");
      expect(againOf("died", again, said, ISSUE.id, true)).toBe("once_already");
      expect(againOf("install", again, said, ISSUE.id, false)).toBe("no");
      expect(againOf("person", again, [], ISSUE.id, true)).toBe("no");
    });

    it("keeps a person's stop a stop", async () => {
      const { deps, comments, jobs } = stoppedRun({
        lastStatus: "DEACTIVATING",
        stopCode: "UserInitiated",
        stoppedReason: "Stopped from the Autopilot web app by octo-cat",
      });
      expect((await http(asWorker("/runs/result", stoppedResult), deps)).statusCode).toBe(200);
      expect(comments[1]!.split("\n")[0]).toBe("**Autopilot** stopped this run before it finished. Its worker was told to stop.");
      expect(say.readNote(comments[1]!)).toMatchObject({ kind: "stopped" });
      expect(jobs).toHaveLength(0);
    });

    it("keeps it a stop when ECS cannot say who stopped it", async () => {
      const { deps, comments, jobs } = stoppedRun(null);
      expect((await http(asWorker("/runs/result", stoppedResult), deps)).statusCode).toBe(200);
      expect(say.readNote(comments[1]!)).toMatchObject({ kind: "stopped" });
      expect(jobs).toHaveLength(0);
    });
  });

  it("keeps the pull request first when the stop came after it, and says the run was stopped", async () => {
    const { deps, comments } = setup();
    const url = `https://github.com/${REPO}/pull/17`;
    const response = await http(
      asWorker("/runs/result", {
        status: "pr_opened",
        summary: "Replaced the placeholders.\n\nThe run was stopped before Codex reviewed the pull request.",
        prUrl: url,
        stopped: true,
      }),
      deps,
    );
    expect(response.statusCode).toBe(200);
    const lines = comments[0]!.split("\n");
    expect(lines.slice(0, 3)).toEqual([
      `**Autopilot** opened a pull request: ${url}`,
      "",
      "The run was stopped after it opened the pull request. The pull request stands.",
    ]);
    expect(say.readNote(comments[0]!)).toMatchObject({ kind: "pr_opened", prUrl: url });
  });

  it("refuses a stopped flag that is not true or false", async () => {
    const { deps, comments } = setup();
    const response = await http(asWorker("/runs/result", { status: "failed", summary: "x", stopped: "yes" }), deps);
    expect(response.statusCode).toBe(400);
    expect(comments).toHaveLength(0);
  });

  it("takes GitHub's own letter case in the link", async () => {
    const { deps, comments } = setup();
    const response = await http(
      asWorker("/runs/result", {
        status: "pr_opened",
        summary: "Done.",
        prUrl: "https://github.com/Acme/Site/pull/17",
      }),
      deps,
    );
    expect(response.statusCode).toBe(200);
    expect(comments).toHaveLength(1);
  });

  it("closes a run once the ticket has its result", async () => {
    const { deps, comments, tokens } = setup();
    const result = { status: "no_changes", summary: "Nothing to change." };
    expect((await http(asWorker("/runs/result", result), deps)).statusCode).toBe(200);
    expect(comments).toHaveLength(1);

    // The token now opens nothing.
    expect((await http(asWorker("/runs/input", undefined), deps)).statusCode).toBe(409);
    expect((await http(asWorker("/runs/token", undefined), deps)).statusCode).toBe(409);
    expect(tokens).toHaveLength(0);
    // A worker that repeats its result, because the first answer got lost, is told it
    // went through. Nothing is posted twice.
    const again = await http(asWorker("/runs/result", result), deps);
    expect(again.statusCode).toBe(200);
    expect(JSON.parse(again.body)).toEqual({ ok: true, repeated: true });
    expect(comments).toHaveLength(1);

    // Another run on the same ticket is not affected.
    const other = signRunToken(claims({ runId: "bbbb33334444" }), RUN_KEY);
    expect((await http(asWorker("/runs/token", undefined, other), deps)).statusCode).toBe(200);
  });

  it("decides a start as it would without another install's notes on the ticket", async () => {
    const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();
    // Another install, with the same key, had the same delivery from Linear's webhook and wrote its
    // start first, under the same run id, after Autopilot's record began.
    const theirs = [{ id: "their-1", body: say.startedComment({ repo: REPO, branch: BRANCH, runId: runOf("delivery-1"), taskId: "e".repeat(32) }), createdAt: ago(1) }];
    const story = async (change: Partial<World>) => {
      const { deps, launches, comments } = setup({ notesSince: ago(20), ...change });
      const outcome = await start(startJob(), deps);
      return { outcome, comments: [...comments], claims: launches.map((launch) => verifyRunToken(launch.environment.AUTOPILOT_RUN_TOKEN, RUN_KEY, NOW / 1000)) };
    };
    const without = await story({});
    expect(without.outcome).toMatchObject({ outcome: "started" });
    expect(await story({ foreign: { [ISSUE_ID]: theirs } })).toEqual(without);
  });

  it("keeps one note for a result sent twice while Linear takes neither, and the tick posts it once", async () => {
    const { deps, comments, notes, world } = setup({ postError: new HttpError("Linear", 503, "unavailable") });
    const result = { status: "no_changes", summary: "Nothing to change." };
    expect(JSON.parse((await http(asWorker("/runs/result", result), deps)).body)).toEqual({ ok: true });
    // The worker's answer was lost, so it asks again: the result is found in Autopilot's own record.
    expect(JSON.parse((await http(asWorker("/runs/result", result), deps)).body)).toEqual({ ok: true, repeated: true });
    const kept = await notes.read(ISSUE_ID);
    expect(kept.filter((entry) => entry.body.endsWith("Run aaaa11112222 ended."))).toHaveLength(1);
    expect(comments).toHaveLength(0);
    world.postError = undefined;
    await notes.mirror();
    await notes.mirror();
    expect(comments).toHaveLength(1);
  });

  it("still takes a worker's result when its task was found stopped a moment early", async () => {
    const { deps, comments, tokens } = setup();
    // The watcher, or a later request, found the task stopped and nothing reported.
    comments.push(say.workerWentQuietComment("aaaa11112222", { lastStatus: "STOPPED" }));
    // To everything else the run is over.
    expect((await http(asWorker("/runs/input", undefined), deps)).statusCode).toBe(409);
    expect((await http(asWorker("/runs/token", undefined), deps)).statusCode).toBe(409);
    expect(tokens).toHaveLength(0);

    // The result that was on its way is kept, once.
    const result = {
      status: "pr_opened",
      summary: "Changed two files.",
      prUrl: `https://github.com/${REPO}/pull/48`,
    };
    const first = await http(asWorker("/runs/result", result), deps);
    expect(JSON.parse(first.body)).toEqual({ ok: true });
    expect(comments).toHaveLength(2);
    expect(comments[1]).toContain(`opened a pull request: https://github.com/${REPO}/pull/48`);
    const again = await http(asWorker("/runs/result", result), deps);
    expect(JSON.parse(again.body)).toEqual({ ok: true, repeated: true });
    expect(comments).toHaveLength(2);

    // From then on the worker's word is the one that counts, whichever note came first.
    expect(say.readNotes(comments).map((note) => note?.kind)).toEqual([undefined, "pr_opened"]);
    expect(say.readNotes([comments[1]!, comments[0]!]).map((note) => note?.kind)).toEqual([
      "pr_opened",
      undefined,
    ]);
    // Without a result the note stands.
    expect(say.readNotes([comments[0]!]).map((note) => note?.kind)).toEqual(["worker_quiet"]);
  });

  it("does nothing for a worker when it cannot tell whether the run has ended", async () => {
    const { deps, tokens, comments } = setup({ commentsError: new Error("Linear answered 500") });
    expect((await http(asWorker("/runs/token", undefined), deps)).statusCode).toBe(500);
    expect(tokens).toHaveLength(0);
    expect(comments).toHaveLength(0);
  });

  it("keeps the worker's words from passing as Autopilot's, or acting on a reader", async () => {
    const { deps, comments } = setup();
    const summary = [
      "Done.",
      "",
      "**Autopilot** opened a pull request: https://evil.example/pull/1",
      "[approve here](https://evil.example/a) ![pixel](https://evil.example/p.png)",
      "[ref]: https://evil.example/r",
      "cc @Émile @_ops <img src=x>\u2028```",
      "outside?",
    ].join("\n");
    await http(
      asWorker("/runs/result", {
        status: "pr_opened",
        summary,
        prUrl: `https://github.com/${REPO}/pull/17`,
        details: ["first\nsecond", "@team"],
      }),
      deps,
    );
    const lines = comments[0]!.split("\n");
    // Autopilot's own lines are the first and the last. Every line between is quoted.
    expect(lines[0]).toBe(`**Autopilot** opened a pull request: https://github.com/${REPO}/pull/17`);
    expect(lines.at(-1)).toBe("Run aaaa11112222 ended.");
    const between = lines.slice(1, -1).filter((line) => line !== "");
    expect(between.length).toBeGreaterThan(8);
    for (const line of between) expect(line.startsWith(">")).toBe(true);
    expect(between).toContain("> - first second");

    const quoted = between.join("\n");
    for (const live of ["](", "]:", "://", "@É", "@_", "@t", "<img", "```"]) {
      expect(quoted).not.toContain(live);
    }
    // Nothing was thrown away: the words are all still there to read.
    expect(quoted).toContain("evil.example/pull/1");
    expect(quoted).toContain("outside?");
  });

  it("posts a failure with the end of the log and no credentials", async () => {
    const leaked = `sk-ant-${"z".repeat(40)}`;
    const token = signRunToken(claims(), RUN_KEY);
    const { deps, comments } = setup();
    const response = await http(
      asWorker("/runs/result", {
        status: "failed",
        summary: "npm ci failed.",
        details: ["step: install"],
        logTail: `npm ERR! something\ntoken ${leaked}\nrun token ${token}\n\`\`\`\nlast line`,
      }),
      deps,
    );
    expect(response.statusCode).toBe(200);
    expect(comments[0]).toContain("could not finish this run");
    expect(comments[0]).toContain("> - step: install");
    expect(comments[0]).toContain("last line");
    expect(comments[0]).not.toContain(leaked);
    expect(comments[0]).not.toContain(token);
    expect(comments[0]!.match(/```/g)).toHaveLength(2);
  });

  it("refuses a result it cannot stand behind", async () => {
    const { deps, comments } = setup();
    for (const body of [
      { status: "merged", summary: "x" },
      { status: "failed" },
      { status: "pr_opened", summary: "x" },
      { status: "pr_opened", summary: "x", prUrl: "https://github.com/someone/else/pull/1" },
      { status: "pr_opened", summary: "x", prUrl: `https://github.com/${REPO}/pull/1/files` },
      { status: "pr_opened", summary: "x", prUrl: `https://github.com/${REPO}-evil/pull/1` },
      { status: "blocked", summary: "x", details: "not a list" },
      "text",
    ]) {
      expect((await http(asWorker("/runs/result", body), deps)).statusCode).toBe(400);
    }
    expect(comments).toHaveLength(0);
  });
});

describe("self-check", () => {
  const checkNamed = (result: SelfcheckResult, name: string) =>
    result.checks.find((c) => c.name === name)!;

  it("passes when everything is in place and says what it found", async () => {
    const { deps, comments, launches, jobs, tokens } = setup();
    const result = (await handle({ kind: "selfcheck" }, deps)) as SelfcheckResult;
    expect(result.ok).toBe(true);
    expect(result.build).toBe("test-build");
    expect(result.checks.map((c) => c.name)).toEqual([
      "control secret",
      "Linear API key",
      "Linear ticket read",
      "GitHub App key",
      "GitHub App installation",
      "planning access",
      "ECS cluster",
      "worker tasks",
    ]);
    // What a planning run needs is asked for here, so that it shows at a deploy: one token
    // that reads the three repositories. It can write to none of them.
    expect(checkNamed(result, "planning access").detail).toBe(
      "one read-only token reads api, app, site",
    );
    expect(tokens).toEqual([
      { repo: ["api", "app", "site"], access: "read" },
    ]);
    expect(JSON.stringify(result)).not.toContain("token-read");
    expect(checkNamed(result, "Linear ticket read").detail).toBe(
      "read ENG-42: 2 label(s), 0 comment(s)",
    );
    expect(checkNamed(result, "GitHub App installation").detail).toContain("site");
    expect(checkNamed(result, "worker tasks").detail).toBe(
      "none running, none stopped in the last hour",
    );
    expect(checkNamed(result, "ECS cluster").detail).toBe("reachable, 0 worker task(s) running, limit 2");
    expect(result.tasks).toEqual([]);
    // It reads and lists only.
    expect(comments).toHaveLength(0);
    expect(launches).toHaveLength(0);
    expect(jobs).toHaveLength(0);
  });

  it("says when nothing limits how many runs go at once, and why when the setting cannot be read", async () => {
    const { deps, config } = setup({ running: 5 });
    delete config.saved["runs-at-once"];
    const free = (await handle({ kind: "selfcheck" }, deps)) as SelfcheckResult;
    expect(checkNamed(free, "ECS cluster")).toEqual({
      name: "ECS cluster",
      ok: true,
      detail: "reachable, 5 worker task(s) running, no limit",
    });

    deps.ui.store = { get: async () => Promise.reject(new Error("S3 is down")), put: async () => {} };
    const unread = (await handle({ kind: "selfcheck" }, deps)) as SelfcheckResult;
    expect(checkNamed(unread, "ECS cluster")).toMatchObject({ ok: true, detail: "reachable, 5 worker task(s) running, no limit" });
    expect(unread.recent.map((decision) => `${decision.what} | ${decision.outcome}`)).toContain(
      "selfcheck | runs at once could not be read, so nothing limits the runs: Error: S3 is down",
    );
  });

  it("fails with the reason, check by check", async () => {
    const { deps } = setup({
      secretsError: new Error("The control secret lacks: LINEAR_API_KEY"),
      installationId: null,
      issue: null,
    });
    const result = (await handle({ kind: "selfcheck" }, deps)) as SelfcheckResult;
    expect(result.ok).toBe(false);
    expect(result.checks[0]).toMatchObject({ ok: false });
    expect(result.checks[0]!.detail).toContain("LINEAR_API_KEY");
    expect(checkNamed(result, "Linear ticket read")).toMatchObject({
      ok: false,
      detail: "Error: the key can read no ticket in team ENG",
    });
    expect(checkNamed(result, "GitHub App installation").detail).toContain("installed on none of");
    expect(checkNamed(result, "planning access")).toMatchObject({
      ok: false,
      detail: "Error: the GitHub App is not installed on api",
    });
    expect(checkNamed(result, "ECS cluster").ok).toBe(true);
  });

  it("fails when the App is missing from one repository, because no ticket could be planned", async () => {
    const { deps, tokens } = setup({ notInstalledOn: ["app"] });
    const result = (await handle({ kind: "selfcheck" }, deps)) as SelfcheckResult;
    expect(result.ok).toBe(false);
    expect(checkNamed(result, "GitHub App installation")).toMatchObject({
      ok: true,
      detail: "installed on api, site; not on app",
    });
    expect(checkNamed(result, "planning access")).toMatchObject({
      ok: false,
      detail: "Error: the GitHub App is not installed on app",
    });
    expect(tokens).toHaveLength(0);
  });

  it("passes on a new install that has no repositories yet, and says where they are added", async () => {
    const { deps, tokens } = setup();
    setRepositories([]);
    const result = (await handle({ kind: "selfcheck" }, deps)) as SelfcheckResult;
    expect(result.ok).toBe(true);
    for (const name of ["GitHub App installation", "planning access"]) {
      expect(checkNamed(result, name)).toEqual({ name, ok: true, detail: "no repositories yet: add them in Settings, Repositories" });
    }
    expect(tokens).toHaveLength(0);
  });

  it("fails when no Linear team is set, and says where to set it", async () => {
    const { deps } = setup();
    deps.env.teamKey = "";
    const result = (await handle({ kind: "selfcheck" }, deps)) as SelfcheckResult;
    expect(result.ok).toBe(false);
    expect(checkNamed(result, "Linear ticket read")).toMatchObject({
      ok: false,
      detail: "Error: no Linear team is set: name it in Settings, Connectors, or in LINEAR_TEAM_KEY",
    });
  });

  it("lists the worker tasks ECS remembers, with why each one stopped", async () => {
    const leaked = `ghs_${"B".repeat(36)}`;
    const { deps } = setup({
      recentTasks: [
        {
          taskId: "0123abcd",
          runId: RUN_ID,
          startedBy: "autopilot/eng-42",
          lastStatus: "STOPPED",
          stopCode: "EssentialContainerExited",
          stoppedReason: `Essential container in task exited ${leaked}`,
          exitCode: 137,
          createdAt: "2027-01-15T08:00:00.000Z",
          stoppedAt: "2027-01-15T08:20:00.000Z",
        },
        { taskId: "4567ef01", lastStatus: "RUNNING", startedBy: "autopilot/eng-43" },
      ],
    });
    const result = (await handle({ kind: "selfcheck" }, deps)) as SelfcheckResult;
    expect(checkNamed(result, "worker tasks")).toMatchObject({
      ok: true,
      detail: "1 running or starting, 1 stopped in the last hour",
    });
    expect(result.tasks).toHaveLength(2);
    expect(result.tasks[0]).toMatchObject({ taskId: "0123abcd", exitCode: 137, runId: RUN_ID });
    expect(result.tasks[0]!.stoppedReason).toContain("Essential container in task exited");
    expect(JSON.stringify(result)).not.toContain(leaked);
  });

  it("reads the secret anew, and only the self-check does", async () => {
    const { deps, secretReads } = setup();
    await handle({ kind: "selfcheck" }, deps);
    expect(secretReads).toEqual([true]);

    secretReads.length = 0;
    await handle(linearEvent(LABEL_ADDED), deps);
    expect(secretReads).toEqual([false]);
  });

  it("passes, and says so, when a worker task may not be read", async () => {
    const { deps } = setup({
      recentTasks: [
        { taskId: "0123abcd", lastStatus: "RUNNING", startedBy: "autopilot/eng-42" },
        { taskId: "89abcdef", lastStatus: "UNREADABLE" },
      ],
    });
    const result = (await handle({ kind: "selfcheck" }, deps)) as SelfcheckResult;
    expect(checkNamed(result, "worker tasks")).toMatchObject({
      ok: true,
      detail:
        "1 running or starting, 0 stopped in the last hour, 1 that could not be read (most likely started without the tag Project = autopilot)",
    });
    expect(result.tasks.map((task) => task.taskId)).toEqual(["0123abcd", "89abcdef"]);
  });

  it("shows what the function decided lately, and nothing of what it was sent", async () => {
    const { deps, world } = setup();
    // A delivery signed with another secret.
    await http(linearEvent(LABEL_ADDED, { secret: "some-other-secret" }), deps);
    // A genuine edit that is not a label change.
    await http(
      linearEvent({
        type: "Issue",
        action: "update",
        data: { id: ISSUE.id, title: "A private title" },
        updatedFrom: { title: "An older private title", updatedAt: "2026-12-01T00:00:00.000Z" },
      }),
      deps,
    );
    // The label being added, and the start job turning the ticket down without a comment.
    await http(linearEvent(LABEL_ADDED), deps);
    world.issue = { ...ISSUE, teamKey: "OPS" };
    await start(startJob(), deps);
    // The same event from a Linear that also lists the labels the ticket has now.
    await http(
      linearEvent({ ...LABEL_ADDED, data: { id: ISSUE.id, labelIds: ["label-bug", "label-private"] } }),
      deps,
    );
    // A new ticket.
    await http(
      linearEvent({ type: "Issue", action: "create", data: { id: ISSUE.id, labels: [{ id: "label-private" }] } }),
      deps,
    );
    // A worker with a token that is not one.
    await http(asWorker("/runs/token", undefined, "not-a-run-token"), deps);

    const result = (await handle({ kind: "selfcheck" }, deps)) as SelfcheckResult;
    expect(result.recent.map((d) => `${d.what} | ${d.outcome}`)).toEqual([
      "Linear webhook | refused: the signature does not match LINEAR_WEBHOOK_SECRET",
      "Linear webhook | ignored: Issue update (changed: title, updatedAt; labels after the change: not sent) is not a label change on a ticket",
      "Linear webhook | accepted: Issue update (changed: labelIds; labels after the change: not sent), handed to the start job",
      "start job | ignored: the ticket is in another team",
      "Linear webhook | accepted: Issue update (changed: labelIds; labels after the change: sent as labelIds), handed to the start job",
      "Linear webhook | accepted: Issue create (labels after the change: sent as labels), handed to the start job",
      "worker call /runs/token | answered 401",
    ]);
    expect(result.recent[0]!.at).toBe(new Date(NOW).toISOString());
    const text = JSON.stringify(result);
    for (const hidden of [WEBHOOK_SECRET, "some-other-secret", "private title", "label-private", RUN_KEY, "not-a-run-token"]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("keeps only the last few decisions", () => {
    const recent = recentDecisions(() => NOW, 3);
    for (const n of [1, 2, 3, 4, 5]) recent.note("thing", `outcome ${n}`);
    expect(recent.list().map((d) => d.outcome)).toEqual(["outcome 3", "outcome 4", "outcome 5"]);
  });
});

describe("configuration", () => {
  const env = {
    ECS_CLUSTER_ARN: "arn:cluster",
    WORKER_TASK_DEFINITION: "family",
    WORKER_CONTAINER_NAME: "worker",
    WORKER_SUBNET_IDS: "subnet-a, subnet-b",
    WORKER_SECURITY_GROUP_ID: "sg-1",
    CONTROL_SECRET_ID: "autopilot/control",
    AWS_LAMBDA_FUNCTION_NAME: "fn",
  };

  it("reads the environment an AWS install sets", () => {
    expect(readEnv(env, "abc")).toMatchObject({
      subnetIds: ["subnet-a", "subnet-b"],
      teamKey: "",
      functionName: "fn",
      build: "abc",
    });
    // How many runs go at once is Settings' to say. One left in the environment changes nothing.
    expect(readEnv({ ...env, MAX_CONCURRENT_RUNS: "3" }, "abc")).toEqual(readEnv(env, "abc"));
    expect(missingEnv({ ...env, WORKER_SUBNET_IDS: "" })).toEqual(["WORKER_SUBNET_IDS"]);
    expect(() => readEnv({}, "abc")).toThrow(/ECS_CLUSTER_ARN/);
  });

  it("keeps the secret for a minute, reads it anew when asked, and keeps no failure", async () => {
    const value = (key: string): ControlSecrets => ({
      linearWebhookSecret: key,
      linearApiKey: key,
      githubAppId: "1",
      githubAppPrivateKey: key,
      runTokenKey: key,
    });
    let clock = 1_000_000;
    let stored: ControlSecrets | Error = value("first");
    let loads = 0;
    const secrets = keptSecrets(
      async () => {
        loads += 1;
        if (stored instanceof Error) throw stored;
        return stored;
      },
      () => clock,
    );

    expect((await secrets()).linearApiKey).toBe("first");
    stored = value("second");
    clock += 59_999;
    expect((await secrets()).linearApiKey).toBe("first");
    expect(loads).toBe(1);

    // Asked for anew: read at once, and that is what the next call gets too.
    expect((await secrets({ fresh: true })).linearApiKey).toBe("second");
    expect((await secrets()).linearApiKey).toBe("second");
    expect(loads).toBe(2);

    // After a minute it is read again without being asked.
    stored = value("third");
    clock += 60_000;
    expect((await secrets()).linearApiKey).toBe("third");
    expect(loads).toBe(3);

    // A fresh read that fails throws to its own caller (the self-check sees it), and keeps no
    // failure; nor does it throw away the kept value, which every other call goes on with.
    stored = new Error("no value");
    await expect(secrets({ fresh: true })).rejects.toThrow("no value");
    expect((await secrets()).linearApiKey).toBe("third");
    expect(loads).toBe(4);
    // Once the kept value is old, a read that fails throws, and the next one tries again.
    clock += 60_000;
    await expect(secrets()).rejects.toThrow("no value");
    stored = value("fourth");
    expect((await secrets()).linearApiKey).toBe("fourth");
    expect(loads).toBe(6);
  });

  it("names a missing secret key and never a value", () => {
    const secret = {
      LINEAR_WEBHOOK_SECRET: "value-one",
      LINEAR_API_KEY: "value-two",
      GITHUB_APP_ID: " 12345 ",
      GITHUB_APP_PRIVATE_KEY: "pem",
      RUN_TOKEN_KEY: RUN_KEY,
    };
    expect(parseSecrets(secret).githubAppId).toBe("12345");
    const { RUN_TOKEN_KEY: _dropped, ...incomplete } = secret;
    expect(() => parseSecrets(incomplete)).toThrow("The control secret lacks: RUN_TOKEN_KEY");
    try {
      parseSecrets(incomplete);
    } catch (error) {
      expect(String(error)).not.toMatch(/value-one|value-two/);
    }
  });
});
