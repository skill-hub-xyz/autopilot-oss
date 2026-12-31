import { afterEach, describe, expect, it, vi } from "vitest";
import { readRunRecord, runRecordKey, type CodeClaims, type RunRecord } from "@autopilot/core";
import type { PullState } from "@autopilot/connectors/github";
import type { BlockingIssue } from "@autopilot/connectors/linear";
import { SENT_WITHIN_MS, claudeChoiceKey, pickSlot, sentByOfPick, sentOf } from "../src/claude-choice";
import { handle } from "../src/handler";
import { HELD_KEY, heldListOf, letGoHeld } from "../src/held";
import { START_KEEPING_MS } from "../src/launch";
import * as say from "../src/messages";
import type { Deps, ObjectStorePort, StartJob } from "../src/ports";
import type { StartOutcome } from "../src/start";
import type { ConditionalObjects } from "../src/web/settings/lease";
import { BASE, BRANCH, ISSUE_ID, NOW, REPO, checkedKey, noted, setup, taggedObjects, type World } from "./world";

/**
 * Who sent a run, kept with its record as it starts (claude-choice.ts, sentOf): a Send within the
 * hour before, as it always was; beyond it, the Send that put the label on goes to the first run
 * that starts after it, however long its start waited, and to no later run. Every name is made up.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const SENDER = "web-dev";
const OTHER = "qa-tester";
const PICK = claudeChoiceKey("ENG-42");
const iso = (ms: number) => new Date(ms).toISOString();

afterEach(() => {
  vi.useRealTimers();
});

/** The bucket, in memory, as S3 is: the ticket's pick, the runs' records and the rest, in one map. */
function withBucket(deps: Deps) {
  const bucket = taggedObjects();
  const objects: ObjectStorePort & ConditionalObjects & { saved: Map<string, unknown> } = {
    ...bucket,
    getJson: async (key) => structuredClone(bucket.saved.get(checkedKey(key)) ?? null),
    putJson: async (key, value) => void bucket.saved.set(checkedKey(key), structuredClone(value)),
    uploadUrl: async () => {
      throw new Error("nothing is uploaded here");
    },
    downloadUrl: async () => {
      throw new Error("nothing is downloaded here");
    },
  };
  deps.ui.objects = objects;
  (deps.ui as { development: unknown }).development = { writes: objects };
  return objects;
}

/** The clock at `ms`. */
const at = (deps: Deps, ms: number) => {
  deps.now = () => ms;
};

/** A Send of ENG-42 by `by` at `ms`, as the Send route keeps its pick: marked as sent when it put the label on. */
async function sendAt(deps: Deps, ms: number, by = SENDER, labelled = true) {
  const was = deps.now;
  at(deps, ms);
  const slot = await pickSlot(deps, "ENG-42");
  const held = await slot.keep({ model: "claude-opus-5-6", effort: "max" }, by);
  await held!.letGo(labelled);
  deps.now = was;
}

const startJob = (ms: number, deliveryId = "delivery-1"): StartJob => ({
  kind: "start",
  candidate: { issueId: ISSUE_ID, action: "update", previousLabelIds: ["label-bug"] },
  deliveryId,
  baseUrl: BASE,
  receivedAt: ms,
});
const run = async (job: unknown, deps: Deps) => (await handle(job, deps)) as StartOutcome;

const recordOf = (bucket: { saved: Map<string, unknown> }, runId: string): RunRecord | null => readRunRecord(bucket.saved.get(runRecordKey(runId)), runId);
const sentOfRecord = (bucket: { saved: Map<string, unknown> }, runId: string) => {
  const record = recordOf(bucket, runId);
  return record && { by: record.sentBy, at: record.sentAt };
};
const markOf = (bucket: { saved: Map<string, unknown> }) => (bucket.saved.get(PICK) as { sent?: unknown } | undefined)?.sent;

/** The run's end on its ticket: it failed, so a later label starts a new run with nothing in its way. */
function ended(comments: string[], runId: string) {
  const claims: CodeClaims = { v: 1, runId, issueId: ISSUE_ID, issueKey: "ENG-42", repo: REPO, branch: BRANCH, exp: NOW / 1000 + 3600 };
  comments.push(say.resultComment(claims, { status: "failed", summary: "It broke." }));
}

describe("a run that starts long after its Send", () => {
  it("keeps who sent it and when, a day later, and the Send is marked as taken by that run", async () => {
    const scene = setup();
    const bucket = withBucket(scene.deps);
    await sendAt(scene.deps, NOW);
    const later = NOW + 21 * HOUR;
    at(scene.deps, later);
    const outcome = await run(startJob(later), scene.deps);
    expect(outcome.outcome).toBe("started");
    const runId = (outcome as { runId: string }).runId;
    expect(sentOfRecord(bucket, runId)).toEqual({ by: SENDER, at: NOW });
    expect(recordOf(bucket, runId)?.startedAt).toBe(later);
    expect(markOf(bucket)).toEqual({ by: SENDER, at: iso(NOW), run: runId });
    // The door's word on the ticket is the same: its last sender.
    expect(sentByOfPick(bucket.saved.get(PICK))).toBe(SENDER);
  });

  it("gives a Send to one run beyond the hour: a second run, two hours after a Send the first took, is given none", async () => {
    const scene = setup();
    const bucket = withBucket(scene.deps);
    await sendAt(scene.deps, NOW);
    at(scene.deps, NOW + 5 * MIN);
    const first = (await run(startJob(NOW + 5 * MIN), scene.deps)) as { outcome: string; runId: string };
    expect(first.outcome).toBe("started");
    expect(sentOfRecord(bucket, first.runId)).toEqual({ by: SENDER, at: NOW });
    expect(markOf(bucket)).toMatchObject({ run: first.runId });

    // It ended, and the label was put on again in Linear two hours after the Send.
    ended(scene.comments, first.runId);
    scene.rereadNotes();
    at(scene.deps, NOW + 2 * HOUR);
    const second = (await run(startJob(NOW + 2 * HOUR, "delivery-2"), scene.deps)) as { outcome: string; runId: string };
    expect(second.outcome).toBe("started");
    expect(second.runId).not.toBe(first.runId);
    expect(sentOfRecord(bucket, second.runId)).toEqual({ by: null, at: null });
    // The mark still names the run that took it, and the ticket's sender.
    expect(markOf(bucket)).toMatchObject({ by: SENDER, run: first.runId });
  });

  it("is as before within the hour: every run that starts within it is given the pick's last Send", async () => {
    const scene = setup();
    const bucket = withBucket(scene.deps);
    await sendAt(scene.deps, NOW);
    at(scene.deps, NOW + 5 * MIN);
    const first = (await run(startJob(NOW + 5 * MIN), scene.deps)) as { runId: string };
    ended(scene.comments, first.runId);
    scene.rereadNotes();
    at(scene.deps, NOW + 30 * MIN);
    const second = (await run(startJob(NOW + 30 * MIN, "delivery-2"), scene.deps)) as { outcome: string; runId: string };
    expect(second.outcome).toBe("started");
    expect(sentOfRecord(bucket, first.runId)).toEqual({ by: SENDER, at: NOW });
    expect(sentOfRecord(bucket, second.runId)).toEqual({ by: SENDER, at: NOW });
    // The first took the mark; the second leaves it as it found it.
    expect(markOf(bucket)).toEqual({ by: SENDER, at: iso(NOW), run: first.runId });
  });

  it("gives a later pass of the same launch what the first was given, though the first's record was lost", async () => {
    const scene = setup();
    const bucket = withBucket(scene.deps);
    await sendAt(scene.deps, NOW);
    const later = NOW + 21 * HOUR;
    at(scene.deps, later);
    const first = (await run(startJob(later), scene.deps)) as { runId: string; taskArn: string };
    expect(markOf(bucket)).toMatchObject({ run: first.runId });

    // The first pass's record never landed, and its note never reached the ticket: the same
    // delivery, a second later, is another request to ECS under the same token, which holds the
    // run's own task (found), and the pass finishes what the first began.
    bucket.saved.delete(runRecordKey(first.runId));
    scene.comments.length = 0;
    scene.rereadNotes();
    at(scene.deps, later + 1_000);
    const again = await run(startJob(later + 1_000), scene.deps);
    expect(again).toMatchObject({ outcome: "started", runId: first.runId, taskArn: first.taskArn });
    expect(scene.launches).toHaveLength(1);
    expect(sentOfRecord(bucket, first.runId)).toEqual({ by: SENDER, at: NOW });
    expect(markOf(bucket)).toEqual({ by: SENDER, at: iso(NOW), run: first.runId });
  });

  it("goes as before for a pick kept before the mark was, and writes nothing to it", async () => {
    const scene = setup();
    const bucket = withBucket(scene.deps);
    const old = { v: 1, model: "claude-opus-5-6", effort: "max", by: SENDER, at: iso(NOW) };
    bucket.saved.set(PICK, structuredClone(old));
    at(scene.deps, NOW + 21 * HOUR);
    const late = (await run(startJob(NOW + 21 * HOUR), scene.deps)) as { runId: string };
    expect(sentOfRecord(bucket, late.runId)).toEqual({ by: null, at: null });
    expect(bucket.saved.get(PICK)).toEqual(old);

    const soon = setup();
    const kept = withBucket(soon.deps);
    kept.saved.set(PICK, structuredClone(old));
    at(soon.deps, NOW + 10 * MIN);
    const early = (await run(startJob(NOW + 10 * MIN), soon.deps)) as { runId: string };
    expect(sentOfRecord(kept, early.runId)).toEqual({ by: SENDER, at: NOW });
    expect(kept.saved.get(PICK)).toEqual(old);
  });

  it("goes as before for a mark kept before runs took it: a run may have taken it already", async () => {
    // Marked by a Send before this, and its first run started within the hour then: a later run
    // a day on is given none, and the mark is left as it is.
    const scene = setup();
    const bucket = withBucket(scene.deps);
    const old = { v: 1, model: "claude-opus-5-6", effort: "max", by: SENDER, at: iso(NOW), sent: { by: SENDER, at: iso(NOW) } };
    bucket.saved.set(PICK, structuredClone(old));
    at(scene.deps, NOW + 21 * HOUR);
    const late = (await run(startJob(NOW + 21 * HOUR), scene.deps)) as { runId: string };
    expect(sentOfRecord(bucket, late.runId)).toEqual({ by: null, at: null });
    expect(bucket.saved.get(PICK)).toEqual(old);
    expect(sentByOfPick(bucket.saved.get(PICK))).toBe(SENDER);

    // Within the hour, the pick's last Send, as before.
    at(scene.deps, NOW + 10 * MIN);
    expect(await sentOf(scene.deps, "ENG-42", "aaaaaaaaaaaa")).toEqual({ by: SENDER, at: NOW });
    expect(bucket.saved.get(PICK)).toEqual(old);
  });

  it("keeps the Send that put the label on through a later Send that did not, and the run that took it", async () => {
    // Sent, then sent again by another, whose Send could not put the label on: the run a day
    // later is the first Send's.
    const scene = setup();
    const bucket = withBucket(scene.deps);
    await sendAt(scene.deps, NOW);
    await sendAt(scene.deps, NOW + 30 * MIN, OTHER, false);
    expect(bucket.saved.get(PICK)).toMatchObject({ by: OTHER, sent: { by: SENDER, at: iso(NOW) } });
    at(scene.deps, NOW + 21 * HOUR);
    const late = (await run(startJob(NOW + 21 * HOUR), scene.deps)) as { runId: string };
    expect(sentOfRecord(bucket, late.runId)).toEqual({ by: SENDER, at: NOW });

    // A Send that did not put the label on, after a run took the mark, keeps it taken.
    ended(scene.comments, late.runId);
    scene.rereadNotes();
    await sendAt(scene.deps, NOW + 22 * HOUR, OTHER, false);
    expect(markOf(bucket)).toEqual({ by: SENDER, at: iso(NOW), run: late.runId });
    at(scene.deps, NOW + 24 * HOUR);
    const next = (await run(startJob(NOW + 24 * HOUR, "delivery-2"), scene.deps)) as { outcome: string; runId: string };
    expect(next.outcome).toBe("started");
    expect(sentOfRecord(bucket, next.runId)).toEqual({ by: null, at: null });

    // A Send that puts the label on again marks it afresh, for the next run to take.
    await sendAt(scene.deps, NOW + 25 * HOUR, OTHER);
    expect(markOf(bucket)).toEqual({ by: OTHER, at: iso(NOW + 25 * HOUR), run: null });
  });

  it("starts the run and gives it the Send when the mark cannot be written, and notes it", async () => {
    const scene = setup();
    const bucket = withBucket(scene.deps);
    await sendAt(scene.deps, NOW);
    const put = bucket.putJsonIf;
    bucket.putJsonIf = async (key, value, condition) => {
      if (key === PICK) throw new Error("the bucket is down");
      return await put(key, value, condition);
    };
    at(scene.deps, NOW + 21 * HOUR);
    const outcome = (await run(startJob(NOW + 21 * HOUR), scene.deps)) as { outcome: string; runId: string };
    expect(outcome.outcome).toBe("started");
    expect(sentOfRecord(bucket, outcome.runId)).toEqual({ by: SENDER, at: NOW });
    expect(markOf(bucket)).toEqual({ by: SENDER, at: iso(NOW), run: null });
    expect(noted(scene.deps).some((line) => line.includes(`run ${outcome.runId} was given ENG-42's Send, which could not be marked as taken`))).toBe(true);
  });

  it("tells the ticket within the limit when the mark's write never answers, and starts the run", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const scene = setup();
    const bucket = withBucket(scene.deps);
    await sendAt(scene.deps, NOW);
    const put = bucket.putJsonIf;
    bucket.putJsonIf = async (key, value, condition) => (key === PICK ? await new Promise<never>(() => undefined) : await put(key, value, condition));
    at(scene.deps, NOW + 21 * HOUR);
    let settled = false;
    const launch = run(startJob(NOW + 21 * HOUR), scene.deps).finally(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(START_KEEPING_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect((await launch).outcome).toBe("started");
    expect(scene.comments.filter((body) => say.readNote(body)?.state === "started")).toHaveLength(1);
  });
});

/** ENG-633, which blocks ENG-42: its pull request #31, open until a test merges it. */
const BLOCKER_ID = "issue-uuid-633";
const BLOCKER: BlockingIssue = { id: BLOCKER_ID, identifier: "ENG-633", title: "Add the tables", url: "https://linear.app/acme/issue/ENG-633/add-the-tables", teamKey: "ENG", stateType: "started" };
const BLOCKER_PULL = (state: PullState["state"]): PullState => ({
  number: 31,
  url: "https://github.com/acme/api/pull/31",
  state,
  endedAt: state === "open" ? null : iso(NOW),
  mergedBy: state === "merged" ? "octo-cat" : null,
});
const blockerNotes = (): string[] => {
  const claims: CodeClaims = { v: 1, runId: "b10c4e000633", issueId: BLOCKER_ID, issueKey: "ENG-633", repo: "acme/api", branch: "autopilot/eng-633-add-the-tables", exp: NOW / 1000 + 600 };
  return [
    say.startedComment({ repo: claims.repo, branch: claims.branch, runId: claims.runId, taskId: "task633" }),
    say.resultComment(claims, { status: "pr_opened", summary: "Added the tables.", prUrl: BLOCKER_PULL("open").url, prNumber: 31 }),
  ];
};

describe("a run that starts after each wait a sent ticket can sit in", () => {
  /** ENG-42, sent at NOW and held behind ENG-633 by its start job. */
  async function sentAndHeld(change: Partial<World> = {}) {
    const scene = setup({ blockedBy: { [ISSUE_ID]: [structuredClone(BLOCKER)] }, notesOf: { [BLOCKER_ID]: blockerNotes() }, pulls: { 31: BLOCKER_PULL("open") }, ...change });
    const bucket = withBucket(scene.deps);
    await sendAt(scene.deps, NOW);
    expect((await run(startJob(NOW), scene.deps)).outcome).toBe("rejected");
    const ops = scene.deps.ui.ops.writes as ReturnType<typeof taggedObjects>;
    const held = () => heldListOf(ops.saved.get(HELD_KEY)).tickets;
    expect(held()).toHaveLength(1);
    return { ...scene, bucket, held };
  }

  /** The newest start the tick handed on, run: its record's sender and Send time. */
  async function startHandedOn(scene: Awaited<ReturnType<typeof sentAndHeld>>) {
    const outcome = (await run(scene.jobs.at(-1), scene.deps)) as { outcome: string; runId: string };
    expect(outcome.outcome).toBe("started");
    return sentOfRecord(scene.bucket, outcome.runId);
  }

  it("held behind another ticket, and let go by itself a day later", async () => {
    const scene = await sentAndHeld();
    scene.world.pulls[31] = BLOCKER_PULL("merged");
    at(scene.deps, NOW + 21 * HOUR);
    expect(await letGoHeld(scene.deps)).toBe("held tickets: started ENG-42");
    expect(await startHandedOn(scene)).toEqual({ by: SENDER, at: NOW });
  });

  it("let go, then waiting its turn for hours, every slot in use and then Autopilot paused", async () => {
    const scene = await sentAndHeld({ running: 2 });
    scene.world.pulls[31] = BLOCKER_PULL("merged");
    at(scene.deps, NOW + 2 * HOUR);
    await letGoHeld(scene.deps);
    expect(scene.held()[0]).toMatchObject({ turn: "busy" });
    scene.world.running = 0;
    scene.config.saved.pause = { paused: true, by: "octo-cat", at: iso(NOW) };
    at(scene.deps, NOW + 8 * HOUR);
    await letGoHeld(scene.deps);
    expect(scene.held()[0]).toMatchObject({ turn: "paused" });
    expect(scene.jobs).toEqual([]);
    delete scene.config.saved.pause;
    at(scene.deps, NOW + 21 * HOUR);
    expect(await letGoHeld(scene.deps)).toBe("held tickets: started ENG-42");
    expect(await startHandedOn(scene)).toEqual({ by: SENDER, at: NOW });
  });

  it("let go, back on hold as its start found every slot taken, and started when there was room", async () => {
    const scene = await sentAndHeld();
    scene.world.pulls[31] = BLOCKER_PULL("merged");
    at(scene.deps, NOW + 3 * HOUR);
    await letGoHeld(scene.deps);
    scene.world.running = 2;
    expect((await run(scene.jobs.at(-1), scene.deps)).outcome).toBe("rejected");
    expect(scene.held()[0]).toMatchObject({ turn: "busy" });
    scene.world.running = 0;
    at(scene.deps, NOW + 21 * HOUR);
    await letGoHeld(scene.deps);
    expect(scene.jobs).toHaveLength(2);
    expect(await startHandedOn(scene)).toEqual({ by: SENDER, at: NOW });
  });

  it("refused while Autopilot was paused, and labelled again in Linear a day later", async () => {
    const scene = setup();
    const bucket = withBucket(scene.deps);
    await sendAt(scene.deps, NOW);
    scene.config.saved.pause = { paused: true, by: "octo-cat", at: iso(NOW) };
    expect((await run(startJob(NOW), scene.deps)).outcome).toBe("rejected");
    delete scene.config.saved.pause;
    at(scene.deps, NOW + 21 * HOUR);
    const outcome = (await run(startJob(NOW + 21 * HOUR, "delivery-2"), scene.deps)) as { outcome: string; runId: string };
    expect(outcome.outcome).toBe("started");
    expect(sentOfRecord(bucket, outcome.runId)).toEqual({ by: SENDER, at: NOW });
  });
});

describe("who sent a run, as the launch asks", () => {
  /** A pick sent by SENDER at NOW and marked, in a bucket as S3 is, or as the volume store is (`sameIsNull`). */
  function bucketWithSend(sameIsNull = false) {
    const { deps } = setup();
    const bucket = withBucket(deps);
    bucket.saved.set(PICK, { v: 1, model: "claude-opus-5-6", effort: "max", by: SENDER, at: iso(NOW), sent: { by: SENDER, at: iso(NOW), run: null } });
    if (sameIsNull) {
      // The volume store refuses a write over a version gone, even of what is there now; S3 (and
      // the stand-in) answers such a write with the version.
      const put = bucket.putJsonIf;
      bucket.putJsonIf = async (key, value, condition) => {
        const there = bucket.saved.get(key);
        if ("ifMatch" in condition && (there === undefined || JSON.stringify(there) !== condition.ifMatch)) return null;
        return await put(key, value, condition);
      };
    }
    at(deps, NOW + 21 * HOUR);
    return { deps, bucket };
  }

  it("gives the Send to one of two runs that take it at the same moment", async () => {
    for (const sameIsNull of [false, true]) {
      const { deps, bucket } = bucketWithSend(sameIsNull);
      const [one, two] = await Promise.all([sentOf(deps, "ENG-42", "aaaaaaaaaaaa"), sentOf(deps, "ENG-42", "bbbbbbbbbbbb")]);
      const run = (markOf(bucket) as { run: string }).run;
      expect([run === "aaaaaaaaaaaa" ? one : two, run === "aaaaaaaaaaaa" ? two : one]).toEqual([{ by: SENDER, at: NOW }, null]);
    }
  });

  it("gives it to both passes of one run at the same moment, as the bucket answers a write of what is there", async () => {
    for (const sameIsNull of [false, true]) {
      const { deps, bucket } = bucketWithSend(sameIsNull);
      const passes = await Promise.all([sentOf(deps, "ENG-42", "aaaaaaaaaaaa"), sentOf(deps, "ENG-42", "aaaaaaaaaaaa")]);
      expect(passes).toEqual([{ by: SENDER, at: NOW }, { by: SENDER, at: NOW }]);
      expect(markOf(bucket)).toEqual({ by: SENDER, at: iso(NOW), run: "aaaaaaaaaaaa" });
    }
  });

  it("takes a newer Send's mark for no run that started before it came", async () => {
    const { deps, bucket } = bucketWithSend();
    const put = bucket.putJsonIf;
    let once = true;
    bucket.putJsonIf = async (key, value, condition) => {
      if (key === PICK && once) {
        // Another person sent the ticket again, and its label went on, as this run took the old Send.
        once = false;
        bucket.saved.set(PICK, { v: 1, model: "claude-opus-5-6", effort: "max", by: OTHER, at: iso(NOW + 21 * HOUR), sent: { by: OTHER, at: iso(NOW + 21 * HOUR), run: null } });
      }
      return await put(key, value, condition);
    };
    expect(await sentOf(deps, "ENG-42", "aaaaaaaaaaaa")).toBeNull();
    expect(markOf(bucket)).toEqual({ by: OTHER, at: iso(NOW + 21 * HOUR), run: null });
  });

  it("takes it with a plain write in a bucket without conditional writes", async () => {
    const { deps } = setup();
    const saved = new Map<string, unknown>([[PICK, { v: 1, model: "claude-opus-5-6", effort: "max", by: SENDER, at: iso(NOW), sent: { by: SENDER, at: iso(NOW), run: null } }]]);
    deps.ui.objects = {
      getJson: async (key) => structuredClone(saved.get(key) ?? null),
      putJson: async (key, value) => void saved.set(key, structuredClone(value)),
      uploadUrl: async () => "",
      downloadUrl: async () => "",
    };
    at(deps, NOW + 21 * HOUR);
    expect(await sentOf(deps, "ENG-42", "aaaaaaaaaaaa")).toEqual({ by: SENDER, at: NOW });
    expect(saved.get(PICK)).toMatchObject({ sent: { by: SENDER, at: iso(NOW), run: "aaaaaaaaaaaa" } });
    expect(await sentOf(deps, "ENG-42", "bbbbbbbbbbbb")).toBeNull();
    expect(await sentOf(deps, "ENG-42", "aaaaaaaaaaaa")).toEqual({ by: SENDER, at: NOW });
  });

  it("goes by the hour as before for a Send within it, whoever took the mark", async () => {
    const { deps, bucket } = bucketWithSend();
    bucket.saved.set(PICK, { ...(bucket.saved.get(PICK) as object), sent: { by: SENDER, at: iso(NOW), run: "bbbbbbbbbbbb" } });
    at(deps, NOW + SENT_WITHIN_MS);
    expect(await sentOf(deps, "ENG-42", "aaaaaaaaaaaa")).toEqual({ by: SENDER, at: NOW });
    at(deps, NOW + SENT_WITHIN_MS + 1);
    expect(await sentOf(deps, "ENG-42", "aaaaaaaaaaaa")).toBeNull();
  });

  it("names nobody for a mark from a later clock, or one that does not read", async () => {
    const { deps, bucket } = bucketWithSend();
    const pick = bucket.saved.get(PICK) as object;
    bucket.saved.set(PICK, { ...pick, sent: { by: SENDER, at: iso(NOW + 22 * HOUR), run: null } });
    expect(await sentOf(deps, "ENG-42", "aaaaaaaaaaaa")).toBeNull();
    bucket.saved.set(PICK, { ...pick, sent: { by: SENDER, at: "not a time", run: null } });
    expect(await sentOf(deps, "ENG-42", "aaaaaaaaaaaa")).toBeNull();
    bucket.saved.set(PICK, { ...pick, sent: "someone" });
    expect(await sentOf(deps, "ENG-42", "aaaaaaaaaaaa")).toBeNull();
    expect(bucket.saved.get(PICK)).toEqual({ ...pick, sent: "someone" });
  });
});
