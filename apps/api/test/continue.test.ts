import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MAX_REQUESTED_CHARS,
  repositories,
  fitRequested,
  requestedFindingText,
  requestedParts,
  type SettledFinding,
  repoFullName,
  signRunToken,
  verifyRunToken,
  type CodeClaims,
  type Plan,
  type RunInput,
} from "@autopilot/core";
import type { PullState } from "@autopilot/connectors/github";
import type { LinearIssue } from "@autopilot/connectors/linear";
import { handle } from "../src/handler";
import { postComment } from "../src/web/development/features";
import * as say from "../src/messages";
import type { Deps, NextJob, ObjectStorePort, StartJob } from "../src/ports";
import { pullToContinue, type StartOutcome } from "../src/start";
import type { ConditionalObjects } from "../src/web/settings/lease";
import { BASE, BRANCH, ISSUE, ISSUE_ID, NOW, REPO, RUN_KEY, TASK_ARN, checkedKey, http, httpEvent, setup } from "./world";

/**
 * A ticket labelled again while Autopilot's pull request for it is open (a person asked for
 * changes) gets a run that adds to that pull request. The start job finds the candidate in the
 * ticket's notes, the launcher checks it on GitHub and signs it into the run's token, and the
 * run's input carries it to the worker.
 */

const WEB = repositories().find((target) => repoFullName(target) === REPO)!;
const PULL_URL = `https://github.com/${REPO}/pull/7`;
const OURS: PullState = {
  number: 7,
  url: PULL_URL,
  state: "open",
  endedAt: null,
  mergedBy: null,
  head: { ref: BRANCH, repo: REPO },
  author: "autopilot[bot]",
};

const runOf = (deliveryId: string) =>
  createHash("sha256").update(`${deliveryId}\n${ISSUE_ID}`).digest("hex").slice(0, 12);
const startJob = (change: Partial<StartJob> = {}): StartJob => ({
  kind: "start",
  candidate: { issueId: ISSUE_ID, action: "update", previousLabelIds: ["label-bug"] },
  deliveryId: "delivery-1",
  baseUrl: BASE,
  receivedAt: NOW,
  ...change,
});
const run = async (event: unknown, deps: Deps) => (await handle(event, deps)) as StartOutcome;
const asWorker = (token: string, path: string, body?: unknown) =>
  httpEvent("POST", path, body === undefined ? "" : JSON.stringify(body), { authorization: `Bearer ${token}` });
const claimsOf = (launch: { environment: Record<string, string> }) =>
  verifyRunToken(launch.environment.AUTOPILOT_RUN_TOKEN, RUN_KEY, NOW / 1000) as CodeClaims;

const codeClaims = (change: Partial<CodeClaims> = {}): CodeClaims => ({
  v: 1,
  runId: "aaaaaaaaaaaa",
  issueId: ISSUE_ID,
  issueKey: "ENG-42",
  repo: REPO,
  branch: BRANCH,
  exp: NOW / 1000 + 3600,
  ...change,
});

/** The note an earlier run left when it opened a pull request. */
const openedNote = (url = PULL_URL, runId = "aaaaaaaaaaaa") =>
  say.resultComment(codeClaims({ runId }), { status: "pr_opened", summary: "Replaced the placeholders.", prUrl: url });

describe("a ticket with a prefix, labelled again while its pull request is open", () => {
  it("gets a run that adds to the pull request, from the token to the worker's input to the note", async () => {
    const { deps, launches, comments } = setup({ branchExists: true, pulls: { 7: OURS } });
    comments.push(openedNote());
    const outcome = await run(startJob(), deps);
    expect(outcome).toMatchObject({ outcome: "started", runId: runOf("delivery-1") });
    const token = launches[0]!.environment.AUTOPILOT_RUN_TOKEN!;
    expect(claimsOf(launches[0]!)).toMatchObject({ branch: BRANCH, continues: 7 });

    const input = await http(asWorker(token, "/runs/input"), deps);
    expect(input.statusCode).toBe(200);
    expect(JSON.parse(input.body)).toMatchObject({ branch: BRANCH, continues: 7 });

    const result = await http(
      asWorker(token, "/runs/result", { status: "pr_opened", summary: "Made the change asked for.", prUrl: PULL_URL }),
      deps,
    );
    expect(result.statusCode).toBe(200);
    const note = comments.at(-1)!;
    expect(note.split("\n")[0]).toBe(`**Autopilot** added to its pull request: ${PULL_URL}`);
    expect(say.readNote(note)).toMatchObject({ kind: "pr_opened", state: "ended", prUrl: PULL_URL });
  });

  it("stops at the branch as before when the ticket's notes name no pull request of that repository", async () => {
    const backend = repositories().find((target) => target.name !== WEB.name)!;
    const { deps, launches, comments } = setup({ branchExists: true, pulls: { 7: OURS } });
    comments.push(openedNote(`https://github.com/${repoFullName(backend)}/pull/7`));
    expect(await run(startJob(), deps)).toEqual({ outcome: "rejected", reason: "the branch exists" });
    expect(launches).toEqual([]);
  });

  it("is an ordinary run once the branch is gone", async () => {
    const { deps, launches, comments } = setup({ pulls: { 7: OURS } });
    comments.push(openedNote());
    expect((await run(startJob(), deps)).outcome).toBe("started");
    expect(claimsOf(launches[0]!)).not.toHaveProperty("continues");
  });
});

describe("a run that adds to a pull request, found started by a later pass", () => {
  const AT = "a".repeat(40);
  const MOVED = "b".repeat(40);
  /** The bucket as a map. */
  const bucket = (deps: Deps) => {
    const kept = new Map<string, unknown>();
    const objects: ObjectStorePort = {
      getJson: async (key) => structuredClone(kept.get(checkedKey(key))) ?? null,
      putJson: async (key, value) => void kept.set(checkedKey(key), structuredClone(value)),
      uploadUrl: async () => "https://example.com/put",
      downloadUrl: async () => "https://example.com/get",
    };
    deps.ui.objects = objects;
  };
  /** The first pass starts the task and dies before its start note reaches the ticket. */
  const firstPassDies = async (withBucket: boolean) => {
    const scene = setup({ branchExists: true, pulls: { 7: { ...OURS, head: { ref: BRANCH, repo: REPO, sha: AT } } } });
    if (withBucket) bucket(scene.deps);
    scene.comments.push(openedNote());
    const linear = await scene.deps.linear();
    let lost = true;
    scene.deps.linear = async () => ({
      ...linear,
      createComment: async (issueId, body) => {
        if (lost) {
          lost = false;
          throw new Error("Linear answered 502");
        }
        await linear.createComment(issueId, body);
      },
    });
    await run(startJob(), scene.deps).catch(() => undefined);
    expect(scene.launches).toHaveLength(1);
    expect(scene.comments).toHaveLength(1);
    // The task is there, and the run has pushed since: the pull request's head moved.
    scene.world.tasksForIssue = [TASK_ARN];
    scene.world.taskState = { lastStatus: "RUNNING" };
    scene.world.pulls[7] = { ...OURS, head: { ref: BRANCH, repo: REPO, sha: MOVED } };
    return scene;
  };

  it("writes the start note the first pass would have written, Adds to line and all", async () => {
    const scene = await firstPassDies(true);
    const outcome = await run(startJob({ receivedAt: NOW + 1_000 }), scene.deps);
    expect(outcome).toMatchObject({ outcome: "started", taskArn: TASK_ARN });
    expect(scene.launches).toHaveLength(1);
    const note = scene.comments.at(-1)!;
    expect(note).toContain("started on this ticket");
    expect(note).toContain(`- Branch: \`${BRANCH}\``);
    expect(say.addsToIn(note)).toEqual({ url: PULL_URL, sha: AT });
  });

  it("still names the pull request when nothing was kept, without a commit it cannot be sure of", async () => {
    const scene = await firstPassDies(false);
    const outcome = await run(startJob({ receivedAt: NOW + 1_000 }), scene.deps);
    expect(outcome).toMatchObject({ outcome: "started", taskArn: TASK_ARN });
    expect(scene.launches).toHaveLength(1);
    expect(say.addsToIn(scene.comments.at(-1)!)).toEqual({ url: PULL_URL, sha: null });
  });
});

describe("two passes of one run that read different pull request heads", () => {
  const AT = "a".repeat(40);
  const MOVED = "b".repeat(40);

  it("go by the settings kept first: the task's token and its start note are that pass's", async () => {
    const scene = setup({ branchExists: true, pulls: { 7: { ...OURS, head: { ref: BRANCH, repo: REPO, sha: AT } } } });
    scene.comments.push(openedNote());
    // The bucket with S3's conditional writes. Between this pass's read of the run's settings and
    // its write, the other pass, which read the pull request's head after it moved, kept its own.
    const kept = new Map<string, { value: unknown; etag: string }>();
    let version = 0;
    const key = `transcripts/sessions/${runOf("delivery-1")}/settings.json`;
    let other = true;
    const objects: ObjectStorePort & ConditionalObjects = {
      getJson: async (k) => structuredClone(kept.get(checkedKey(k))?.value) ?? null,
      putJson: async (k, value) => void kept.set(checkedKey(k), { value: structuredClone(value), etag: `"v${++version}"` }),
      getJsonTagged: async (k) => {
        const got = kept.get(checkedKey(k));
        return got ? { value: structuredClone(got.value), etag: got.etag } : null;
      },
      putJsonIf: async (k, value, condition) => {
        if (k === key && other) {
          other = false;
          const theirs = structuredClone(value) as { start: { addsTo: { sha: string } } };
          theirs.start.addsTo.sha = MOVED;
          kept.set(key, { value: theirs, etag: `"v${++version}"` });
        }
        const got = kept.get(checkedKey(k));
        if ("ifNoneMatch" in condition ? got !== undefined : got?.etag !== condition.ifMatch) return null;
        kept.set(k, { value: structuredClone(value), etag: `"v${++version}"` });
        return `"v${version}"`;
      },
      uploadUrl: async () => "https://example.com/put",
      downloadUrl: async () => "https://example.com/get",
    };
    scene.deps.ui.objects = objects;

    expect(await run(startJob(), scene.deps)).toMatchObject({ outcome: "started" });
    expect(claimsOf(scene.launches[0]!)).toMatchObject({ branch: BRANCH, continues: 7 });
    expect(say.addsToIn(scene.comments.at(-1)!)).toEqual({ url: PULL_URL, sha: MOVED });
    expect((kept.get(key)!.value as { start: unknown }).start).toEqual({ branch: BRANCH, addsTo: { url: PULL_URL, sha: MOVED } });
  });
});

describe("a planned ticket, labelled again while its pull request is open", () => {
  const PLAIN: LinearIssue = { ...ISSUE, title: "[Feature] Phone invites for teams" };
  const PLAN_BRANCH = "autopilot/eng-42-phone-invites-for-teams";
  const plan = (repos: string[]): Plan => ({
    summary: "Invites by phone.",
    parts: repos.map((repo) => ({ repo: repo as Plan["parts"][number]["repo"], task: `Do the ${repo} part.` })),
    outside: [],
  });
  const nextJob = (part: number): NextJob => ({
    kind: "next",
    issueId: ISSUE_ID,
    planRunId: runOf("delivery-1"),
    chain: runOf("delivery-1"),
    part,
    baseUrl: BASE,
    receivedAt: NOW,
  });

  it("adds to the one pull request of a plan of one part", async () => {
    const scene = setup({ issue: structuredClone(PLAIN), pulls: { 7: { ...OURS, head: { ref: PLAN_BRANCH, repo: REPO } } } });
    expect((await run(startJob(), scene.deps)).outcome).toBe("started");
    const planToken = scene.launches[0]!.environment.AUTOPILOT_RUN_TOKEN!;
    const planned = { status: "planned", summary: "Planned.", plan: plan(["web"]) };
    expect((await http(asWorker(planToken, "/runs/result", planned), scene.deps)).statusCode).toBe(200);
    expect((await run(nextJob(0), scene.deps)).outcome).toBe("started");
    const partToken = scene.launches[1]!.environment.AUTOPILOT_RUN_TOKEN!;
    const opened = { status: "pr_opened", summary: "Added the form.", prUrl: PULL_URL };
    expect((await http(asWorker(partToken, "/runs/result", opened), scene.deps)).statusCode).toBe(200);

    // Its branch is there now: the second request adds to its pull request.
    scene.world.branchExists = true;
    const outcome = await run(startJob({ deliveryId: "delivery-2" }), scene.deps);
    expect(outcome).toMatchObject({ outcome: "started", runId: runOf("delivery-2") });
    expect(claimsOf(scene.launches[2]!)).toMatchObject({
      branch: PLAN_BRANCH,
      continues: 7,
      plan: { runId: runOf("delivery-1"), chain: runOf("delivery-2"), part: 0 },
    });
  });
});

describe("a run's input", () => {
  it("names the pull request the run's token names, and none otherwise", async () => {
    const { deps } = setup();
    const named = signRunToken(codeClaims({ continues: 7 }), RUN_KEY);
    const answer = await http(asWorker(named, "/runs/input"), deps);
    expect(answer.statusCode).toBe(200);
    expect(JSON.parse(answer.body)).toMatchObject({ runId: "aaaaaaaaaaaa", branch: BRANCH, continues: 7 });

    const plain = signRunToken(codeClaims({ runId: "bbbbbbbbbbbb" }), RUN_KEY);
    const other = await http(asWorker(plain, "/runs/input"), deps);
    expect(other.statusCode).toBe(200);
    expect(JSON.parse(other.body)).not.toHaveProperty("continues");
  });

  it("carries what people asked of the pull request since Autopilot last wrote that it opened it or added to it", async () => {
    const { deps, comments, personSays } = setup();
    // The web app posts Request changes with Autopilot's own key.
    const fromWeb = "**Changes requested** by octo-cat from the web app:\n\nKeep the old name in the footer.";
    const long = `${"x ".repeat(2_500)}end`;
    comments.push(openedNote(PULL_URL, "aaaaaaaaaaa1"));
    personSays("Asked before the last change, and done in it.");
    comments.push(
      say.resultComment(codeClaims({ runId: "aaaaaaaaaaa2", continues: 7 }), {
        status: "pr_opened",
        summary: "Added the footer.",
        prUrl: PULL_URL,
        prNumber: 7,
      }),
    );
    // A person's own comment in Linear.
    personSays("  Use the brand blue for the button.  ");
    // A person's copy of Autopilot's notes moves nothing: not where the requests start, and not
    // how this run stands.
    personSays(openedNote(PULL_URL, "aaaaaaaaaaa3"));
    personSays(say.resultComment(codeClaims({ runId: "cccccccccccc" }), { status: "failed", summary: "Faked." }));
    comments.push("**Autopilot** started on this ticket.\n\nRun bbbbbbbbbbbb started.", fromWeb);
    personSays(long);

    const token = signRunToken(codeClaims({ runId: "cccccccccccc", continues: 7 }), RUN_KEY);
    const answer = await http(asWorker(token, "/runs/input"), deps);
    expect(answer.statusCode).toBe(200);
    const input = JSON.parse(answer.body) as RunInput;
    expect(input.continues).toBe(7);
    // Oldest first, and nothing that begins like Autopilot's notes.
    expect(input.requested).toHaveLength(3);
    expect(input.requested!.slice(0, 2)).toEqual(["Use the brand blue for the button.", fromWeb]);
    expect(input.requested![2]!.length).toBeLessThanOrEqual(MAX_REQUESTED_CHARS);
    expect(input.requested![2]).toMatch(/^x x x .*x…$/);

    // The newest ten, when there are more.
    for (let i = 1; i <= 12; i++) personSays(`Request ${i}`);
    const many = JSON.parse((await http(asWorker(token, "/runs/input"), deps)).body) as RunInput;
    expect(many.requested).toEqual(Array.from({ length: 10 }, (_, i) => `Request ${i + 3}`));

    // A run that adds to no pull request is told of none.
    const plain = signRunToken(codeClaims({ runId: "dddddddddddd" }), RUN_KEY);
    expect(JSON.parse((await http(asWorker(plain, "/runs/input"), deps)).body)).not.toHaveProperty("requested");
  });

  it("carries every comment of a request for changes that went as several, each whole and in order", async () => {
    const { deps, comments } = setup();
    comments.push(openedNote(PULL_URL, "aaaaaaaaaaa1"));
    const finding = (id: string): SettledFinding => ({
      id,
      round: 1,
      severity: "high",
      dimension: "bugs",
      title: `The ${id} finding`,
      place: `src/${id}.ts:1`,
      why: "w".repeat(1_000),
      fix: "f".repeat(1_000),
      outcome: "left",
    });
    const findings = ["F1", "F2", "F3"].map((id) => {
      const text = requestedFindingText(finding(id));
      return { id, severity: "high" as const, size: text.length, text };
    });
    // The splitter's limits are the run's: as many comments as a run is given, each as long as it reads.
    const fit = fitRequested(0, [{ repo: "example-org/web", pull: 7, findings }]);
    expect(fit).toMatchObject({ left: 0, parts: 3 });
    const posted = requestedParts("", fit.groups).map((part) => postComment("changes", "a".repeat(39), part));
    comments.push(...posted);
    const token = signRunToken(codeClaims({ runId: "cccccccccccc", continues: 7 }), RUN_KEY);
    const input = JSON.parse((await http(asWorker(token, "/runs/input"), deps)).body) as RunInput;
    expect(input.requested).toEqual(posted);
  });
});

describe("the note a continued run leaves", () => {
  it("says the run added to the pull request only when that is the one it ended with", () => {
    const claims = codeClaims({ continues: 7 });
    const added = say.resultComment(claims, { status: "pr_opened", summary: "s", prUrl: PULL_URL, prNumber: 7 });
    expect(added.split("\n")[0]).toBe(`**Autopilot** added to its pull request: ${PULL_URL}`);
    const own = `https://github.com/${REPO}/pull/8`;
    const opened = say.resultComment(claims, { status: "pr_opened", summary: "s", prUrl: own, prNumber: 8 });
    expect(opened.split("\n")[0]).toBe(`**Autopilot** opened a pull request: ${own}`);
    expect(say.readNote(opened)).toMatchObject({ kind: "pr_opened", prUrl: own });
  });
});

describe("the candidate pull request", () => {
  it("is the newest one Autopilot opened for the ticket in that repository", () => {
    const backend = repositories().find((target) => target.name !== WEB.name)!;
    const said = [
      openedNote(`https://github.com/${REPO}/pull/5`, "aaaaaaaaaaa1"),
      "**Autopilot** opened a pull request: https://github.com/acme/site/pull/99",
      openedNote(`https://github.com/${REPO}/pull/7`, "aaaaaaaaaaa2"),
      openedNote(`https://github.com/${repoFullName(backend)}/pull/8`, "aaaaaaaaaaa3"),
    ];
    expect(pullToContinue(said, WEB)).toBe(7);
    expect(pullToContinue(said, backend)).toBe(8);
    expect(pullToContinue([], WEB)).toBeUndefined();
  });
});
