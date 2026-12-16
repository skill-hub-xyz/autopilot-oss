import { describe, expect, it } from "vitest";
import {
  HISTORY_LIMITS,
  defaultRunSkills,
  ledgerKey,
  readLedger,
  signRunToken,
  signTaskToken,
  type CodeClaims,
  type KeptSession,
  type PendingAsk,
  type RunInput,
  type RunResult,
} from "@autopilot/core";

import { claudeChoiceKey } from "../src/claude-choice";
import { earlierEnds } from "../src/history";
import * as say from "../src/messages";
import type { Deps, ObjectStorePort } from "../src/ports";
import { keptKey, resumableRun, whyNotPickedUp } from "../src/resume";
import { answerPending, pendingKey, type SessionObjects } from "../src/web/runs/sessions";
import { stopNote } from "../src/web/runs/notes";
import { ISSUE_ID, NOW, REPO, RUN_KEY, checkedKey, http, httpEvent, setup } from "./world";

/**
 * Every new run on a ticket goes on from the ticket's last kept session where it can, and is told
 * the ticket's history either way (core's history.ts, docs/sessions.md).
 */

const BRANCH = "autopilot/eng-42-replace-manifest-placeholders";
const EARLIER = "aaaaaaaaaaaa";
const NEXT = "bbbbbbbbbbbb";
const TASK_ID = "0123abcd0123abcd0123abcd0123abcd";
const PULL = `https://github.com/${REPO}/pull/7`;
const KEPT: KeptSession = {
  sessionId: "0f1e2d3c-4b5a-4968-8776-655443322110",
  base: "a".repeat(40),
  folder: "run-Ab12cd",
  session: { bytes: 2_000, sha256: "b".repeat(64) },
  patch: null,
};
const claims = (change: Partial<CodeClaims> = {}): CodeClaims => ({
  v: 1,
  runId: EARLIER,
  issueId: ISSUE_ID,
  issueKey: "ENG-42",
  repo: REPO,
  branch: BRANCH,
  exp: NOW / 1000 + 3600,
  ...change,
});
const started = (runId = EARLIER, repo = REPO, branch = BRANCH) => say.startedComment({ repo, branch, runId, taskId: TASK_ID });
/** A run's end as the ticket has it, with Autopilot's line that its session is kept. */
const ended = (result: RunResult, kept = true, runId = EARLIER) => say.resultComment(claims({ runId }), result, [], undefined, false, kept);
const asWorker = (token: string, path: string, body?: unknown) =>
  httpEvent("POST", path, body === undefined ? "" : JSON.stringify(body), { authorization: `Bearer ${token}` });

/** The bucket in memory: plain reads and writes, and S3's conditional writes, over one map. */
function bucket(deps: Deps) {
  const kept = new Map<string, { value: unknown; etag: string }>();
  let version = 0;
  const put = (key: string, value: unknown) => kept.set(checkedKey(key), { value: structuredClone(value), etag: `"v${++version}"` });
  const objects: ObjectStorePort = {
    getJson: async (key) => structuredClone(kept.get(checkedKey(key))?.value) ?? null,
    putJson: async (key, value) => {
      put(key, value);
    },
    uploadUrl: async (key) => `https://example-bucket.s3.amazonaws.com/${checkedKey(key)}?signed-put`,
    downloadUrl: async (key) => `https://example-bucket.s3.amazonaws.com/${checkedKey(key)}?signed-get`,
  };
  const sessions: SessionObjects = {
    getJson: objects.getJson,
    getJsonTagged: async (key) => {
      const got = kept.get(checkedKey(key));
      return got ? { value: structuredClone(got.value), etag: got.etag } : null;
    },
    putJsonIf: async (key, value, condition) => {
      const got = kept.get(checkedKey(key));
      if ("ifNoneMatch" in condition ? got !== undefined : got?.etag !== condition.ifMatch) return null;
      put(key, value);
      return kept.get(key)!.etag;
    },
  };
  deps.ui.objects = objects;
  deps.ui.runs = { ...deps.ui.runs, sessions };
  return { get: (key: string) => kept.get(key)?.value, put, sessions };
}

/** The input a run of the ticket is given, as its worker asks for it. */
async function inputOf(deps: Deps, change: Partial<CodeClaims> = {}): Promise<RunInput> {
  const token = signRunToken(claims({ runId: NEXT, ...change }), RUN_KEY);
  const answer = await http(asWorker(token, "/runs/input"), deps);
  expect(answer.statusCode).toBe(200);
  return JSON.parse(answer.body) as RunInput;
}

const QUESTIONS: PendingAsk = {
  v: 1,
  runId: EARLIER,
  askId: "a111111111111",
  kind: "questions",
  questions: [{ question: "Which name should the manifest use?", options: [{ label: "Acme" }, { label: "Acme Co" }] }],
  askedAt: new Date(NOW - 60_000).toISOString(),
  waitUntil: new Date(NOW + 3_600_000).toISOString(),
  ticket: "ENG-42",
  repo: REPO,
};
const PLAN: PendingAsk = {
  ...QUESTIONS,
  askId: "a222222222222",
  kind: "plan",
  plan: { summary: "Rename the app in the manifest.", steps: ["Change short_name and name.", "Add a test."], doneWhen: "The app installs as Acme." },
} as PendingAsk;

describe("a new run on a ticket goes on from the ticket's last session, however the run before ended", () => {
  it("goes on from a run that changed nothing, could not do the ticket, or failed after Claude Code finished, when its session is kept", () => {
    for (const result of [
      { status: "no_changes", summary: "Nothing needed changing." },
      { status: "blocked", summary: "Claude Code could not do this ticket." },
      { status: "failed", summary: "The change could not be committed." },
    ] as RunResult[]) {
      expect(resumableRun([started(), ended(result)], REPO, BRANCH), result.status).toBe(EARLIER);
      // Without Autopilot's line, nothing was kept: the run starts afresh, and says why.
      expect(resumableRun([started(), ended(result, false)], REPO, BRANCH), result.status).toBeNull();
      expect(whyNotPickedUp([started(), ended(result, false)], REPO, BRANCH), result.status).toEqual({ runId: EARLIER, why: "it kept no session to go on from" });
    }
  });

  it("goes on from a run that opened a pull request only in a run that adds to that pull request", () => {
    const notes = [started(), ended({ status: "pr_opened", summary: "Renamed the app.", prUrl: PULL, prNumber: 7 })];
    expect(notes[1]).toContain(say.KEPT_LINE);
    expect(resumableRun(notes, REPO, BRANCH, 7)).toBe(EARLIER);
    expect(resumableRun(notes, REPO, BRANCH)).toBeNull();
    expect(resumableRun(notes, REPO, BRANCH, 8)).toBeNull();
    expect(whyNotPickedUp(notes, REPO, BRANCH)).toEqual({ runId: EARLIER, why: "its pull request is not the one this run adds to" });
  });

  it("goes on from a run AWS stopped, from its saves on the shared disk", () => {
    const interrupted = say.resultComment(claims(), { status: "failed", summary: "Stopped.", stopped: true }, [], undefined, true);
    expect(say.readNote(interrupted)?.kind).toBe("interrupted");
    expect(resumableRun([started(), interrupted], REPO, BRANCH)).toBe(EARLIER);
  });

  it("starts afresh, saying why, after a person's Stop, on another repository or branch, and says nothing after a plan", () => {
    const kept = ended({ status: "no_changes", summary: "Nothing needed changing." });
    const stopped = say.resultComment(claims(), { status: "failed", summary: "Stopped.", stopped: true });
    expect(whyNotPickedUp([started(), stopped], REPO, BRANCH)).toEqual({ runId: EARLIER, why: "it was stopped from Autopilot" });
    expect(whyNotPickedUp([started(), kept, stopNote(EARLIER, "octo-cat")], REPO, BRANCH)?.why).toBe("it was stopped from Autopilot");
    expect(whyNotPickedUp([started(), kept], "acme/api", BRANCH)?.why).toBe("it worked in another repository");
    // The ticket's next round, after its pull request was merged or closed (core's roundBranch).
    expect(whyNotPickedUp([started(), kept], REPO, `${BRANCH}-2`)?.why).toBe("its pull request was merged or closed, so this run works on a new branch");
    expect(resumableRun([started(), kept], REPO, `${BRANCH}-2`)).toBeNull();
    expect(whyNotPickedUp([started(), kept], REPO, BRANCH)).toBeNull();
    expect(whyNotPickedUp([], REPO, BRANCH)).toBeNull();
  });

  it("never goes on from a run whose pull request was merged or closed, and still hands on its notes and how it ended", async () => {
    const over = say.pullOverComment(EARLIER, { url: PULL, state: "merged", by: "octo-cat" });
    expect(say.readNote(over)?.kind).toBe("pull_over");
    for (const branch of [BRANCH, `${BRANCH}-2`]) {
      expect(resumableRun([started(), over], REPO, branch, 7)).toBeNull();
      expect(whyNotPickedUp([started(), over], REPO, branch, 7)?.why).toBe("its pull request was merged or closed, so this run starts on a new branch");
    }
    const { deps, comments } = setup();
    bucket(deps);
    comments.push(started());
    const token = signRunToken(claims({ continues: 7 }), RUN_KEY);
    const notes = "The theme colour is set in two places.";
    await http(asWorker(token, "/runs/result", { status: "blocked", summary: "The pull request was merged.", pullOver: true, notes }), deps);
    expect(say.readNote(comments.at(-1)!)?.kind).toBe("pull_over");
    const input = await inputOf(deps, { branch: `${BRANCH}-2` });
    expect(input.resume).toBeUndefined();
    expect(input.afresh?.why).toBe("its pull request was merged or closed, so this run starts on a new branch");
    expect(input.history?.notes.map((note) => note.text)).toEqual([notes]);
    expect(input.history?.ends[0]).toMatchObject({ runId: EARLIER, how: expect.stringContaining("pull request was merged") });
  });

  it("hands the run the repository's settings for skills, the defaults for now, with the skill picked for the ticket", async () => {
    const { deps } = setup();
    const store = bucket(deps);
    expect((await inputOf(deps)).skills).toEqual(defaultRunSkills(null));
    store.put(claudeChoiceKey("ENG-42"), { v: 1, model: "claude-opus-5-5", effort: "max", skill: "team-task", by: "octo-cat", at: new Date(NOW).toISOString() });
    expect((await inputOf(deps)).skills).toEqual(defaultRunSkills("team-task"));
  });

  it("tells the run why it starts afresh, and when the session it goes on from was kept", async () => {
    const { deps, comments } = setup();
    const store = bucket(deps);
    comments.push(started(), ended({ status: "no_changes", summary: "Nothing needed changing." }, false));
    expect((await inputOf(deps)).afresh).toEqual({ runId: EARLIER, why: "it kept no session to go on from" });

    const at = new Date(NOW - 3_600_000).toISOString();
    store.put(keptKey(EARLIER), { v: 1, runId: EARLIER, issueId: ISSUE_ID, repo: REPO, branch: BRANCH, at, ...KEPT, stop: "no_changes" });
    const input = await inputOf(deps, { resumes: EARLIER });
    expect(input.resume).toMatchObject({ runId: EARLIER, stop: "no_changes", at });
    expect(input.afresh).toBeUndefined();
  });

  it("keeps the session of every kind of end the worker reports, and the ticket's note says so", async () => {
    for (const [status, stop] of [
      ["no_changes", "no_changes"],
      ["blocked", "cannot_do"],
      ["pr_opened", "pull_request"],
    ] as const) {
      const { deps, comments } = setup();
      bucket(deps);
      comments.push(started());
      const token = signRunToken(claims(), RUN_KEY);
      expect((await http(asWorker(token, "/runs/resume", { ...KEPT, stop }), deps)).statusCode, status).toBe(200);
      const result = { status, summary: "Done.", ...(status === "pr_opened" ? { prUrl: PULL } : {}) };
      expect((await http(asWorker(token, "/runs/result", result), deps)).statusCode, status).toBe(200);
      expect(comments.at(-1), status).toContain(`\n${say.KEPT_LINE}\n`);
    }
  });
});

describe("the ticket's history, handed to every new run", () => {
  it("has the answers given on the run's page, and the plan the person approved, newest first", async () => {
    const { deps, comments } = setup();
    const store = bucket(deps);
    comments.push(started());
    // The run that asked read the ticket as it was then.
    await inputOf(deps, { runId: EARLIER });
    comments.push(ended({ status: "blocked", summary: "Claude Code needs answers.", details: ["Which name?"] }, false));
    store.put(pendingKey(EARLIER), QUESTIONS);
    expect(await answerPending(store.sessions, EARLIER, QUESTIONS.askId, { kind: "questions", answers: [{ picked: ["Acme"] }] }, "octo-cat", NOW, false, deps)).toMatchObject({ ok: true });
    store.put(pendingKey(EARLIER), PLAN);
    expect(await answerPending(store.sessions, EARLIER, PLAN.askId, { kind: "plan", approved: true }, "octo-cat", NOW + 1_000, false, deps)).toMatchObject({ ok: true });

    const { history } = await inputOf(deps);
    expect(history?.answered).toEqual([
      expect.objectContaining({ runId: EARLIER, by: "octo-cat", ask: expect.objectContaining({ askId: QUESTIONS.askId }), answer: { kind: "questions", answers: [{ picked: ["Acme"] }] } }),
    ]);
    expect(history?.plan).toEqual({ runId: EARLIER, at: new Date(NOW + 1_000).toISOString(), by: "octo-cat", plan: (PLAN as Extract<PendingAsk, { kind: "plan" }>).plan });
    expect(history?.ends).toEqual([{ runId: EARLIER, how: "ended without pushing anything. It needs your input.", why: "Claude Code needs answers.\n- Which name?" }]);
    // Kept in the ticket's ledger, outside the session's folder that empties after 30 days.
    expect(readLedger(store.get(ledgerKey("ENG-42")), "ENG-42").entries.map((entry) => entry.kind)).toEqual(["ticket", "answer", "answer"]);
  });

  it("says what the ticket read when the plan was approved, once its text has changed since; answers added to it are no change", async () => {
    const { deps, comments, world } = setup();
    const store = bucket(deps);
    comments.push(started());
    await inputOf(deps, { runId: EARLIER });
    comments.push(ended({ status: "blocked", summary: "Paused." }, false));
    store.put(pendingKey(EARLIER), PLAN);
    await answerPending(store.sessions, EARLIER, PLAN.askId, { kind: "plan", approved: true }, "octo-cat", NOW, false, deps);
    world.issue!.description = "Change short_name and name.\n\n## Answers to Claude's questions\n\nFrom octo-cat: Acme.";
    expect((await inputOf(deps)).history?.plan?.changedFrom).toBeUndefined();
    world.issue!.description = "Change short_name, name and the icons.";
    expect((await inputOf(deps, { runId: "cccccccccccc" })).history?.plan?.changedFrom).toEqual({
      title: "[FE-web] Replace manifest placeholders",
      description: "Change short_name and name.",
    });
  });

  it("has the notes a run left for the next one, whatever it ended with, cleaned of credentials", async () => {
    const { deps, comments } = setup();
    const store = bucket(deps);
    comments.push(started());
    const token = signRunToken(claims(), RUN_KEY);
    const notes = "The manifest is generated by scripts/manifest.js: change it there. token=abc123def456ghi";
    expect((await http(asWorker(token, "/runs/result", { status: "no_changes", summary: "Nothing to change.", notes }), deps)).statusCode).toBe(200);
    // Never posted on the ticket.
    expect(comments.at(-1)).not.toContain("scripts/manifest.js");
    const { history } = await inputOf(deps);
    expect(history?.notes).toEqual([{ runId: EARLIER, at: new Date(NOW).toISOString(), text: "The manifest is generated by scripts/manifest.js: change it there. token=[redacted]" }]);
    expect(JSON.stringify(store.get(ledgerKey("ENG-42")))).not.toContain("abc123def456ghi");
  });

  it("is bounded in size, the oldest pieces left out first, and says how many", async () => {
    const { deps, comments } = setup();
    bucket(deps);
    for (let i = 0; i < 12; i++) {
      const runId = `${i.toString(16).padStart(2, "0")}${"e".repeat(10)}`;
      comments.push(started(runId));
      const token = signRunToken(claims({ runId }), RUN_KEY);
      await http(asWorker(token, "/runs/result", { status: "no_changes", summary: "Nothing.", notes: `Run ${i}: ${"x".repeat(3_000)}` }), deps);
    }
    const { history } = await inputOf(deps);
    expect(JSON.stringify(history).length).toBeLessThanOrEqual(HISTORY_LIMITS.handover);
    expect(history!.left).toBeGreaterThan(0);
    // Newest first: the last run's notes are kept.
    expect(history!.notes[0]!.text.startsWith("Run 11:")).toBe(true);
  });

  it("reads how each earlier run ended from the ticket's notes, newest first, never this run's own", () => {
    const said = [
      started(),
      ended({ status: "no_changes", summary: "Nothing needed changing." }),
      started(NEXT),
      ended({ status: "failed", summary: "The tests did not pass." }, false, NEXT),
      started("cccccccccccc"),
    ];
    expect(earlierEnds(said, "cccccccccccc")).toEqual([
      { runId: NEXT, how: "could not finish this run.", why: "The tests did not pass." },
      { runId: EARLIER, how: "finished without changing any files.", why: "Nothing needed changing." },
    ]);
    expect(earlierEnds(said, NEXT)).toEqual([{ runId: EARLIER, how: "finished without changing any files.", why: "Nothing needed changing." }]);
  });

  it("takes nothing from an explanation run: it keeps no session and writes nothing to the ticket's history", async () => {
    const { deps, comments } = setup();
    const store = bucket(deps);
    comments.push(started());
    const task = signTaskToken({ v: 1, kind: "explain", runId: "0123456789bc", repo: REPO, pull: 7, exp: NOW / 1000 + 600 }, RUN_KEY);
    expect((await http(asWorker(task, "/runs/resume", { ...KEPT, stop: "pull_request" }), deps)).statusCode).toBe(403);
    await http(asWorker(task, "/runs/result", { status: "no_changes", summary: "Explained.", notes: "Not for the ticket." }), deps);
    expect(store.get(ledgerKey("ENG-42"))).toBeUndefined();
    expect(store.get(keptKey("0123456789bc"))).toBeUndefined();
    // And the ticket's next coding run is told nothing of it.
    expect((await inputOf(deps)).history).toBeUndefined();
  });

  it("goes on without a history when the bucket cannot be read, and the run still starts", async () => {
    const { deps, comments } = setup();
    const store = bucket(deps);
    comments.push(started(), ended({ status: "no_changes", summary: "Nothing." }, false));
    store.sessions.getJson = async () => {
      throw new Error("S3 is down");
    };
    store.sessions.getJsonTagged = store.sessions.getJson as never;
    const input = await inputOf(deps);
    // The ends come from the ticket, not the bucket.
    expect(input.history?.ends).toHaveLength(1);
    expect(input.history?.answered).toEqual([]);
  });
});

