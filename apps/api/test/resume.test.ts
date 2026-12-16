import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ASK_LIMITS,
  repositories,
  repoFullName,
  signRunToken,
  signTaskToken,
  verifyRunToken,
  type CodeClaims,
  type KeptSession,
  type RunInput,
} from "@autopilot/core";
import { LaunchConflict, type TaskState } from "@autopilot/connectors/aws";
import { handle } from "../src/handler";
import * as say from "../src/messages";
import type { Deps, ObjectStorePort, StartJob } from "../src/ports";
import { keptKey, resumableRun, savedOn } from "../src/resume";
import { parseRunResult } from "../src/runs";
import { answerPending, pendingKey, type Answered, type SessionObjects } from "../src/web/runs/sessions";
import type { StartOutcome } from "../src/start";
import { stopNote } from "../src/web/runs/notes";
import { BASE, BRANCH, ISSUE_ID, NOW, REPO, RUN_KEY, checkedKey, http, httpEvent, noted, setup } from "./world";

/**
 * A coding run that stops with Claude's questions keeps its session (POST /runs/resume). The
 * ticket's next coding run, on the same repository and branch, picks it up: its token names the
 * run, and its input gives that run's record with an address to download each file.
 */

const EARLIER = "aaaaaaaaaaaa";
const TASK_ID = "0123abcd0123abcd0123abcd0123abcd";
const KEPT: KeptSession = {
  sessionId: "0f1e2d3c-4b5a-4968-8776-655443322110",
  base: "a".repeat(40),
  folder: "run-Ab12cd",
  session: { bytes: 2_000, sha256: "b".repeat(64) },
  patch: { bytes: 300, sha256: "c".repeat(64) },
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
const start = async (deps: Deps) => (await handle(startJob(), deps)) as StartOutcome;
const asWorker = (token: string, path: string, body?: unknown) =>
  httpEvent("POST", path, body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body), {
    authorization: `Bearer ${token}`,
  });
const claimsOf = (launch: { environment: Record<string, string> }) =>
  verifyRunToken(launch.environment.AUTOPILOT_RUN_TOKEN, RUN_KEY, NOW / 1000) as CodeClaims;
const codeClaims = (change: Partial<CodeClaims> = {}): CodeClaims => ({
  v: 1,
  runId: EARLIER,
  issueId: ISSUE_ID,
  issueKey: "ENG-42",
  repo: REPO,
  branch: BRANCH,
  exp: NOW / 1000 + 3600,
  ...change,
});

/** The notes of a run that stopped with Claude's questions, as the ticket has them. */
const stoppedToAsk = (runId = EARLIER, repo = REPO, branch = BRANCH) => [
  say.startedComment({ repo, branch, runId, taskId: TASK_ID }),
  say.resultComment(codeClaims({ runId, repo, branch }), {
    status: "blocked",
    summary: "Nobody answered Claude Code in the time Autopilot waits for a person, so the run stopped with its questions.",
    details: ["Which file is meant: a or b?"],
  }),
];

/** The note Autopilot writes when a run's task is found stopped with no result: its worker was lost. */
const lostNote = (stopCode: string, runId = EARLIER) =>
  say.workerWentQuietComment(runId, { lastStatus: "STOPPED", stopCode, exitCode: 137 } as TaskState, "again", stopCode !== "EssentialContainerExited");

/**
 * Autopilot's bucket, in memory. Every address it signs is recorded. A kept session's files are
 * there at the sizes its record says, as when its worker's uploads went through, except those in
 * `lost` (an upload that failed) or in `sizes` (another size).
 */
function bucket(deps: Deps) {
  const saved = new Map<string, unknown>();
  const signed: string[] = [];
  const lost = new Set<string>();
  const sizes = new Map<string, number>();
  const objects: ObjectStorePort = {
    getJson: async (key) => saved.get(checkedKey(key)) ?? null,
    sizeOf: async (key) => {
      checkedKey(key);
      if (lost.has(key)) return null;
      if (sizes.has(key)) return sizes.get(key)!;
      const found = /^transcripts\/sessions\/([^/]+)\/(session\.jsonl|changes\.patch)$/.exec(key);
      const record = found ? (saved.get(keptKey(found[1]!)) as KeptSession | undefined) : undefined;
      const file = found?.[2] === "session.jsonl" ? record?.session : record?.patch;
      return file ? file.bytes : null;
    },
    putJson: async (key, value) => {
      saved.set(checkedKey(key), structuredClone(value));
    },
    uploadUrl: async (key, type, seconds, exact) => {
      signed.push(`upload ${checkedKey(key)} ${type} ${seconds}s ${exact?.bytes ?? "any"} bytes`);
      return `https://example-bucket.s3.amazonaws.com/${key}?signed-put`;
    },
    downloadUrl: async (key, seconds) => {
      signed.push(`download ${checkedKey(key)} ${seconds}s`);
      return `https://example-bucket.s3.amazonaws.com/${key}?signed-get`;
    },
  };
  deps.ui.objects = objects;
  return { saved, signed, objects, lost, sizes };
}

describe("a run's folder on the shared disk, archived as the run ends", () => {
  const archive = (deps: Deps, body: unknown, token = signRunToken(codeClaims(), RUN_KEY)) =>
    http(asWorker(token, "/runs/archive", body), deps);

  it("signs an upload for one packed run folder of its own ticket, for exactly its size", async () => {
    const { deps, comments } = setup();
    comments.push(say.startedComment({ repo: REPO, branch: BRANCH, runId: EARLIER, taskId: TASK_ID }));
    const { signed } = bucket(deps);
    const answer = await archive(deps, { runId: "bbbbbbbbbbbb", bytes: 1_234 });
    expect(answer.statusCode).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({
      url: "https://example-bucket.s3.amazonaws.com/transcripts/archive/ENG-42/bbbbbbbbbbbb.tar.gz?signed-put",
      contentType: "application/gzip",
    });
    expect(signed).toEqual(["upload transcripts/archive/ENG-42/bbbbbbbbbbbb.tar.gz application/gzip 300s 1234 bytes"]);
  });

  it("is refused anything that cannot name a run or a size, and a run that has ended", async () => {
    const { deps, comments } = setup();
    comments.push(say.startedComment({ repo: REPO, branch: BRANCH, runId: EARLIER, taskId: TASK_ID }));
    const { signed } = bucket(deps);
    for (const body of [
      { runId: "../../config", bytes: 10 },
      { runId: "bbbbbbbbbbbb", bytes: 0 },
      { runId: "bbbbbbbbbbbb", bytes: 200_000_001 },
      { runId: "bbbbbbbbbbbb", bytes: 1.5 },
      "not json",
    ]) {
      expect((await archive(deps, body)).statusCode).toBe(400);
    }
    // A planning run saves nothing to the disk.
    const plan = signRunToken({ v: 1, kind: "plan", runId: EARLIER, issueId: ISSUE_ID, issueKey: "ENG-42", exp: NOW / 1000 + 600 }, RUN_KEY);
    expect((await archive(deps, { runId: "bbbbbbbbbbbb", bytes: 10 }, plan)).statusCode).toBe(403);
    expect(signed).toEqual([]);
    // Over: its token opens nothing.
    comments.push(say.resultComment(codeClaims(), { status: "no_changes", summary: "Nothing to change." }));
    expect((await archive(deps, { runId: "bbbbbbbbbbbb", bytes: 10 })).statusCode).toBe(409);
    expect(signed).toEqual([]);
  });
});

describe("a run that stops with Claude's questions", () => {
  const keep = (deps: Deps, body: unknown, token = signRunToken(codeClaims(), RUN_KEY)) =>
    http(asWorker(token, "/runs/resume", body), deps);

  it("keeps what its worker says it keeps, and signs an upload for each file, for exactly its size", async () => {
    const { deps } = setup();
    const { saved, signed } = bucket(deps);
    const response = await keep(deps, KEPT);
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toEqual({
      contentType: "application/octet-stream",
      session: `https://example-bucket.s3.amazonaws.com/transcripts/sessions/${EARLIER}/session.jsonl?signed-put`,
      patch: `https://example-bucket.s3.amazonaws.com/transcripts/sessions/${EARLIER}/changes.patch?signed-put`,
    });
    expect(saved.get(keptKey(EARLIER))).toEqual({
      v: 1,
      runId: EARLIER,
      issueId: ISSUE_ID,
      repo: REPO,
      branch: BRANCH,
      at: new Date(NOW).toISOString(),
      ...KEPT,
    });
    expect(signed).toEqual([
      `upload transcripts/sessions/${EARLIER}/session.jsonl application/octet-stream 300s 2000 bytes`,
      `upload transcripts/sessions/${EARLIER}/changes.patch application/octet-stream 300s 300 bytes`,
    ]);

    // Claude had changed nothing: no patch.
    const none = await keep(deps, { ...KEPT, patch: null });
    expect(JSON.parse(none.body)).toMatchObject({ patch: null });
  });

  it("refuses what is not a session, a run that has no session or has ended, and says when there is no bucket", async () => {
    const { deps, comments } = setup();
    expect((await keep(deps, KEPT)).statusCode).toBe(409);
    const { saved, signed } = bucket(deps);
    for (const body of [{ ...KEPT, folder: "../trusted" }, { ...KEPT, session: null }, "{"]) {
      expect((await keep(deps, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    const plan = signRunToken({ v: 1, kind: "plan", runId: EARLIER, issueId: ISSUE_ID, issueKey: "ENG-42", exp: NOW / 1000 + 600 }, RUN_KEY);
    const task = signTaskToken({ v: 1, kind: "draft", runId: EARLIER, repos: [REPO], exp: NOW / 1000 + 600 }, RUN_KEY);
    for (const token of [plan, task]) {
      const refused = await keep(deps, KEPT, token);
      expect(refused.statusCode).toBe(403);
      expect(JSON.parse(refused.body)).toEqual({ error: "only a coding run has a session" });
    }
    comments.push(...stoppedToAsk());
    expect((await keep(deps, KEPT)).statusCode).toBe(409);
    expect(saved.size).toBe(0);
    expect(signed).toEqual([]);
  });
});

describe("the ticket's next run", () => {
  it("picks the session up: its token names the run, its note says so, and its input gives the files", async () => {
    const { deps, launches, comments } = setup();
    const { saved, signed } = bucket(deps);
    comments.push(...stoppedToAsk());
    saved.set(keptKey(EARLIER), { v: 1, runId: EARLIER, issueId: ISSUE_ID, repo: REPO, branch: BRANCH, at: new Date(NOW - 3_600_000).toISOString(), ...KEPT });

    expect(await start(deps)).toMatchObject({ outcome: "started", runId: runOf("delivery-1") });
    expect(claimsOf(launches[0]!)).toMatchObject({ runId: runOf("delivery-1"), resumes: EARLIER });
    const note = comments.at(-1)!;
    expect(note).toContain(`- Picks up the session of run ${EARLIER}, where it stopped`);
    expect(say.readNote(note)).toMatchObject({ state: "started", runId: runOf("delivery-1") });

    const input = await http(asWorker(launches[0]!.environment.AUTOPILOT_RUN_TOKEN!, "/runs/input"), deps);
    expect(input.statusCode).toBe(200);
    expect((JSON.parse(input.body) as RunInput).resume).toEqual({
      runId: EARLIER,
      ...KEPT,
      session: { ...KEPT.session, url: `https://example-bucket.s3.amazonaws.com/transcripts/sessions/${EARLIER}/session.jsonl?signed-get` },
      patch: { ...KEPT.patch!, url: `https://example-bucket.s3.amazonaws.com/transcripts/sessions/${EARLIER}/changes.patch?signed-get` },
      at: new Date(NOW - 3_600_000).toISOString(),
    });
    expect(signed).toEqual([
      `download transcripts/sessions/${EARLIER}/session.jsonl 1800s`,
      `download transcripts/sessions/${EARLIER}/changes.patch 1800s`,
    ]);
  });

  it("picks up a run that lost its worker from the shared disk: its token names the run, and its input says to look there", async () => {
    const { deps, launches, comments } = setup();
    const { signed } = bucket(deps);
    const [started] = stoppedToAsk();
    comments.push(started!, lostNote("EssentialContainerExited"));
    expect(await start(deps)).toMatchObject({ outcome: "started", runId: runOf("delivery-1") });
    expect(claimsOf(launches[0]!)).toMatchObject({ resumes: EARLIER });
    expect(comments.at(-1)).toContain(`- Picks up the session of run ${EARLIER}, where it stopped`);
    const input = JSON.parse((await http(asWorker(launches[0]!.environment.AUTOPILOT_RUN_TOKEN!, "/runs/input"), deps)).body) as RunInput;
    expect(input.resume).toBeUndefined();
    expect(input.resumeShared).toEqual({ runId: EARLIER });
    // Only the worker can read the shared disk: nothing is signed for it.
    expect(signed).toEqual([]);
  });

  it("looks on the shared disk when the bucket cannot be read, or there is none", async () => {
    for (const how of ["the bucket fails", "no bucket"] as const) {
      const { deps, launches, comments } = setup();
      const { objects } = bucket(deps);
      comments.push(...stoppedToAsk());
      expect((await start(deps)).outcome, how).toBe("started");
      if (how === "no bucket") deps.ui.objects = null;
      else
        objects.getJson = async () => {
          throw new Error("S3 answered 503: Slow Down");
        };
      const input = JSON.parse((await http(asWorker(launches[0]!.environment.AUTOPILOT_RUN_TOKEN!, "/runs/input"), deps)).body) as RunInput;
      expect(input.resume, how).toBeUndefined();
      expect(input.afresh, how).toBeUndefined();
      expect(input.resumeShared, how).toEqual({ runId: EARLIER });
    }
  });

  it("looks on the shared disk when the bucket has the record but not its files, or not at their sizes", async () => {
    for (const how of ["session missing", "patch missing", "session of another size"] as const) {
      const { deps, launches, comments } = setup();
      const { saved, signed, lost, sizes } = bucket(deps);
      comments.push(...stoppedToAsk());
      saved.set(keptKey(EARLIER), { v: 1, runId: EARLIER, issueId: ISSUE_ID, repo: REPO, branch: BRANCH, at: new Date(NOW - 3_600_000).toISOString(), ...KEPT });
      if (how === "session missing") lost.add(`transcripts/sessions/${EARLIER}/session.jsonl`);
      if (how === "patch missing") lost.add(`transcripts/sessions/${EARLIER}/changes.patch`);
      if (how === "session of another size") sizes.set(`transcripts/sessions/${EARLIER}/session.jsonl`, 1_999);
      expect((await start(deps)).outcome, how).toBe("started");
      const input = JSON.parse((await http(asWorker(launches[0]!.environment.AUTOPILOT_RUN_TOKEN!, "/runs/input"), deps)).body) as RunInput;
      expect(input.resume, how).toBeUndefined();
      expect(input.afresh, how).toBeUndefined();
      expect(input.resumeShared, how).toEqual({ runId: EARLIER });
      expect(signed.filter((one) => one.startsWith("download")), how).toEqual([]);
    }
  });

  it("starts afresh when nothing was kept, or what was kept is old or another's", async () => {
    const record = { v: 1, runId: EARLIER, issueId: ISSUE_ID, repo: REPO, branch: BRANCH, at: new Date(NOW).toISOString(), ...KEPT };
    for (const [why, kept] of [
      ["nothing kept", undefined],
      ["29 days old", { ...record, at: new Date(NOW - 29 * 24 * 3_600_000).toISOString() }],
      ["another branch", { ...record, branch: "autopilot/eng-42-other" }],
      ["another ticket", { ...record, issueId: "issue-uuid-2" }],
      ["another run", { ...record, runId: "bbbbbbbbbbbb" }],
      ["not a session", { ...record, sessionId: "x" }],
    ] as const) {
      const { deps, launches, comments } = setup();
      const { saved } = bucket(deps);
      comments.push(...stoppedToAsk());
      if (kept) saved.set(keptKey(EARLIER), kept);
      expect((await start(deps)).outcome, why).toBe("started");
      const input = JSON.parse((await http(asWorker(launches[0]!.environment.AUTOPILOT_RUN_TOKEN!, "/runs/input"), deps)).body) as RunInput;
      expect(input.resume, why).toBeUndefined();
      // Nothing kept in the bucket: the run looks on the shared disk, where the run saved as it went.
      expect(input.resumeShared, why).toEqual(kept ? undefined : { runId: EARLIER });
      // Kept, but not for this run: its page says why it starts afresh.
      if (kept) expect(input.afresh?.runId, why).toBe(EARLIER);
    }
  });
});

describe("which run a new run picks up", () => {
  const backend = repoFullName(repositories().find((target) => repoFullName(target) !== REPO)!);

  it("is the ticket's newest run, when it stopped with Claude's questions on the same repository and branch", () => {
    expect(resumableRun(stoppedToAsk(), REPO, BRANCH)).toBe(EARLIER);
    // A request that started nothing since does not count.
    expect(resumableRun([...stoppedToAsk(), say.busyComment("dddddddddddd", 2, 2)], REPO, BRANCH)).toBe(EARLIER);
    expect(resumableRun(stoppedToAsk(), backend, BRANCH)).toBeNull();
    expect(resumableRun(stoppedToAsk(), REPO, "autopilot/eng-42-other")).toBeNull();
  });

  it("is the newest run when its worker was lost, unless a person stopped its task", () => {
    const [started] = stoppedToAsk();
    expect(resumableRun([started!, lostNote("EssentialContainerExited")], REPO, BRANCH)).toBe(EARLIER);
    expect(resumableRun([started!, lostNote("TerminationNotice")], REPO, BRANCH)).toBe(EARLIER);
    expect(resumableRun([started!, lostNote("UserInitiated")], REPO, BRANCH)).toBeNull();
    expect(resumableRun([started!, lostNote("EssentialContainerExited")], REPO, "autopilot/eng-42-other")).toBeNull();
    // The worker's own result came after all: its word stands.
    const reported = say.resultComment(codeClaims(), { status: "failed", summary: "The tests did not pass." });
    expect(resumableRun([started!, lostNote("EssentialContainerExited"), reported], REPO, BRANCH)).toBeNull();
  });

  it("is none when the newest run ended otherwise, was stopped by a person, or is not over", () => {
    const [started] = stoppedToAsk();
    expect(resumableRun([], REPO, BRANCH)).toBeNull();
    expect(resumableRun([started!], REPO, BRANCH)).toBeNull();
    const failed = say.resultComment(codeClaims(), { status: "failed", summary: "The tests did not pass." });
    expect(resumableRun([started!, failed], REPO, BRANCH)).toBeNull();
    const cannot = say.resultComment(codeClaims(), { status: "blocked", summary: "Claude Code could not do this ticket." });
    expect(resumableRun([started!, cannot], REPO, BRANCH)).toBeNull();
    expect(resumableRun([...stoppedToAsk(), stopNote(EARLIER, "octo-cat")], REPO, BRANCH)).toBeNull();
    // A newer run that did something else.
    const newer = stoppedToAsk("cccccccccccc").slice(0, 1);
    expect(resumableRun([...stoppedToAsk(), ...newer], REPO, BRANCH)).toBeNull();
  });
});

/** The bucket's session records, with S3's conditional writes, in memory. */
function sessionRecords(deps: Deps) {
  const kept = new Map<string, { value: unknown; etag: string }>();
  let version = 0;
  const objects: SessionObjects = {
    getJson: async (key) => structuredClone(kept.get(checkedKey(key))?.value) ?? null,
    getJsonTagged: async (key) => {
      const got = kept.get(checkedKey(key));
      return got ? { value: structuredClone(got.value), etag: got.etag } : null;
    },
    putJsonIf: async (key, value, condition) => {
      const got = kept.get(checkedKey(key));
      if ("ifNoneMatch" in condition ? got !== undefined : got?.etag !== condition.ifMatch) return null;
      const etag = `"v${++version}"`;
      kept.set(key, { value: structuredClone(value), etag });
      return etag;
    },
  };
  deps.ui.runs = { ...deps.ui.runs, sessions: objects };
  return { get: (key: string) => kept.get(key)?.value, set: (key: string, value: unknown) => kept.set(checkedKey(key), { value, etag: `"v${++version}"` }) };
}

describe("a session paused with its question left for later", () => {
  const ASK = {
    askId: "a0123456789ab",
    kind: "questions" as const,
    questions: [{ question: "Which file is meant?", options: [{ label: "a" }, { label: "b" }] }],
  };
  const LEFT = {
    v: 1,
    ...ASK,
    runId: EARLIER,
    askedAt: new Date(NOW - 3 * 3_600_000).toISOString(),
    waitUntil: new Date(NOW - 3_600_000).toISOString(),
    parkedAt: new Date(NOW - 3_600_000).toISOString(),
    ticket: "ENG-42",
    repo: REPO,
  };
  const RECORD = { v: 1, askId: ASK.askId, answer: { kind: "questions", answers: [{ picked: ["a"] }] }, by: "octo-cat", at: new Date(NOW - 60_000).toISOString() };
  const SAVED = "5".repeat(40);
  const pausedNotes = (saved: string | null = SAVED) => [
    say.startedComment({ repo: REPO, branch: BRANCH, runId: EARLIER, taskId: TASK_ID }),
    say.resultComment(codeClaims(), {
      status: "blocked",
      summary: "Nobody answered Claude Code in the time Autopilot waits for a person, so the run paused with its questions.",
      details: ["Which file is meant?"],
      paused: true,
      ...(saved ? { saved } : {}),
    }),
  ];
  /** The next run of the ticket, started, and what it is given. */
  async function nextRun(setUp: (deps: Deps, records: ReturnType<typeof sessionRecords>) => void, branchExists = true) {
    const { deps, launches, comments } = setup({ branchExists });
    const { saved } = bucket(deps);
    const records = sessionRecords(deps);
    comments.push(...pausedNotes());
    saved.set(keptKey(EARLIER), { v: 1, runId: EARLIER, issueId: ISSUE_ID, repo: REPO, branch: BRANCH, at: new Date(NOW - 3_600_000).toISOString(), ...KEPT, base: SAVED, patch: null });
    setUp(deps, records);
    const outcome = await start(deps);
    const input = launches[0] ? (JSON.parse((await http(asWorker(launches[0].environment.AUTOPILOT_RUN_TOKEN!, "/runs/input"), deps)).body) as RunInput) : null;
    return { outcome, launches, input, records, comments };
  }

  it("says so in the run's last note, with the commit its work was saved to, and reads as a run that stopped to ask", () => {
    const [, ended] = pausedNotes();
    expect(ended!.split("\n")[0]).toBe(
      "**Autopilot** paused for your answers. Its question stays open in Autopilot, and the next run starts once it is answered.",
    );
    expect(ended).toContain(`\nClaude's work so far is saved on \`${BRANCH}\` at \`${SAVED}\`.\n`);
    expect(say.readNote(ended!)).toMatchObject({ kind: "blocked", state: "ended", runId: EARLIER });
    expect(resumableRun(pausedNotes(), REPO, BRANCH)).toBe(EARLIER);
    // Saved, though Claude finished with its questions itself: none is left open.
    const own = say.resultComment(codeClaims(), { status: "blocked", summary: "Claude Code needs answers before it can do this ticket.", details: ["Which file?"], saved: SAVED });
    expect(own.split("\n")[0]).toBe("**Autopilot** paused for your answers.");
  });

  it("takes from the worker only what a paused coding run may say", () => {
    const body = { status: "blocked", summary: "Paused.", paused: true, saved: SAVED };
    expect(parseRunResult(body, codeClaims())).toMatchObject({ paused: true, saved: SAVED });
    // Out of time, or Claude Code ended early: its work saved, and no question left open.
    for (const status of ["timed_out", "failed"]) {
      const read = parseRunResult({ ...body, status }, codeClaims());
      expect(read, status).toMatchObject({ saved: SAVED });
      expect(read, status).not.toHaveProperty("paused");
    }
    for (const odd of [{ ...body, paused: "yes", saved: "HEAD" }, { ...body, status: "no_changes" }]) {
      const read = parseRunResult(odd, codeClaims());
      expect(read, JSON.stringify(odd)).not.toHaveProperty("paused");
      expect(read).not.toHaveProperty("saved");
    }
    const plan = parseRunResult(body, { v: 1, kind: "plan", runId: EARLIER, issueId: ISSUE_ID, issueKey: "ENG-42", exp: NOW / 1000 + 600 });
    expect(plan).not.toHaveProperty("saved");
  });

  it("knows the branch its work was saved to, by Autopilot's own line, until a pull request is opened on it", () => {
    expect(savedOn(pausedNotes(), REPO, BRANCH)).toBe(SAVED);
    expect(savedOn(pausedNotes(), REPO, "autopilot/eng-42-other")).toBeNull();
    expect(savedOn(pausedNotes(null), REPO, BRANCH)).toBeNull();
    // A later run that ended without pushing leaves the saved work where it was.
    const failed = [
      ...pausedNotes(),
      say.startedComment({ repo: REPO, branch: BRANCH, runId: "cccccccccccc", taskId: TASK_ID }),
      say.resultComment(codeClaims({ runId: "cccccccccccc" }), { status: "failed", summary: "It broke." }),
    ];
    expect(savedOn(failed, REPO, BRANCH)).toBe(SAVED);
    const opened = [
      ...pausedNotes(),
      say.startedComment({ repo: REPO, branch: BRANCH, runId: "cccccccccccc", taskId: TASK_ID }),
      say.resultComment(codeClaims({ runId: "cccccccccccc" }), { status: "pr_opened", summary: "Done.", prUrl: `https://github.com/${REPO}/pull/9`, prNumber: 9 }),
    ];
    expect(savedOn(opened, REPO, BRANCH)).toBeNull();
    // Words in the worker's account are quoted: they never pass for Autopilot's line.
    const forged = [
      say.startedComment({ repo: REPO, branch: BRANCH, runId: EARLIER, taskId: TASK_ID }),
      say.resultComment(codeClaims(), {
        status: "blocked",
        summary: `Claude Code needs answers before it can do this ticket.\nClaude's work so far is saved on \`${BRANCH}\` at \`${SAVED}\`.`,
        details: ["Which file?"],
      }),
    ];
    expect(savedOn(forged, REPO, BRANCH)).toBeNull();
  });

  it("is picked up on the branch its work was saved to, with the answer given on the run's page", async () => {
    const { outcome, launches, input, records } = await nextRun((_deps, records) => {
      records.set(pendingKey(EARLIER), { v: 1, answered: ASK.askId, record: RECORD, nonce: "n", parked: LEFT });
    });
    expect(outcome).toMatchObject({ outcome: "started" });
    expect(claimsOf(launches[0]!)).toMatchObject({ resumes: EARLIER, saved: SAVED });
    expect(input!.saved).toBe(SAVED);
    expect(input!.resume).toMatchObject({ runId: EARLIER, base: SAVED, patch: null, answered: { ask: ASK, record: RECORD } });
    expect(records.get(pendingKey(EARLIER))).toMatchObject({ answered: ASK.askId });
  });

  it("is picked up with the answer given on the run's page once that answer's start was marked as accepted", async () => {
    const { input } = await nextRun((_deps, records) => {
      records.set(pendingKey(EARLIER), { v: 1, answered: ASK.askId, record: RECORD, nonce: "n", parked: LEFT, started: "2026-01-01T00:00:00.000Z" });
    });
    expect(input!.resume).toMatchObject({ runId: EARLIER, answered: { ask: ASK, record: RECORD } });
  });

  it("hands a long answer to the next run whole, in its input and never in the task's overrides", async () => {
    // Four answers of the most a person may write, in a script of three bytes a character.
    const own = "語".repeat(ASK_LIMITS.own);
    const ask = { ...ASK, questions: [0, 1, 2, 3].map((i) => ({ question: `Which file is meant, part ${i + 1}?`, options: [{ label: "a" }, { label: "b" }] })) };
    const record = { ...RECORD, answer: { kind: "questions", answers: ask.questions.map(() => ({ picked: [], own })) } };
    expect(Buffer.byteLength(JSON.stringify(record.answer))).toBeGreaterThan(600_000);
    const { launches, input } = await nextRun((_deps, records) => {
      records.set(pendingKey(EARLIER), { v: 1, answered: ask.askId, record, nonce: "n", parked: { ...LEFT, ...ask } });
    });
    expect(input!.resume?.answered?.record).toEqual(record);
    // What starts the task is small: the answer is read from the input, not carried by ECS.
    expect(Buffer.byteLength(JSON.stringify(launches[0]!.environment))).toBeLessThan(8_000);
    expect(JSON.stringify(launches[0])).not.toContain("語語語");
  });

  it("withdraws the question left open when it was answered in the ticket instead, so no page asks for it", async () => {
    const { input, records } = await nextRun((_deps, records) => records.set(pendingKey(EARLIER), LEFT));
    expect(input!.resume).toBeDefined();
    expect(input!.resume).not.toHaveProperty("answered");
    expect(records.get(pendingKey(EARLIER))).toEqual({ v: 1, withdrawn: ASK.askId, at: new Date(NOW).toISOString(), parkedAt: LEFT.parkedAt });
  });

  it("closes the question left open before the next run's task starts, so an answer from the old page meets no newer run", async () => {
    const seen: unknown[] = [];
    const { outcome, records } = await nextRun((deps, records) => {
      records.set(pendingKey(EARLIER), LEFT);
      const launch = deps.launcher.launch.bind(deps.launcher);
      deps.launcher.launch = async (input) => {
        seen.push(records.get(pendingKey(EARLIER)));
        return await launch(input);
      };
    });
    expect(outcome).toMatchObject({ outcome: "started" });
    expect(seen).toEqual([{ v: 1, withdrawn: ASK.askId, at: new Date(NOW).toISOString(), parkedAt: LEFT.parkedAt }]);
    expect(records.get(pendingKey(EARLIER))).toEqual(seen[0]);
  });

  it("leaves the question open, and answerable, when ECS refuses the next run's task", async () => {
    let between: Answered | undefined;
    const { outcome, records } = await nextRun((deps, records) => {
      records.set(pendingKey(EARLIER), LEFT);
      deps.launcher.launch = async () => {
        // An answer sent while ECS is asked: refused, as the question is closed for that moment.
        between = await answerPending(deps.ui.runs.sessions!, EARLIER, ASK.askId, RECORD.answer, "octo-cat", NOW, true);
        throw new Error("ECS is down");
      };
    });
    expect(outcome).toMatchObject({ outcome: "failed" });
    expect(between).toEqual({ ok: false, status: 409, error: "The session stopped waiting for this answer." });
    // Nothing started: the question is as it was, and an answer to it is taken.
    expect(records.get(pendingKey(EARLIER))).toEqual(LEFT);
    const { deps } = setup();
    const sessions = sessionRecords(deps);
    sessions.set(pendingKey(EARLIER), records.get(pendingKey(EARLIER)));
    expect(await answerPending(deps.ui.runs.sessions!, EARLIER, ASK.askId, RECORD.answer, "octo-cat", NOW, true)).toMatchObject({ ok: true });
  });

  it("leaves the question open when ECS holds the ticket for stopped runs and nothing starts", async () => {
    const { outcome, records, launches } = await nextRun((deps, records) => {
      records.set(pendingKey(EARLIER), LEFT);
      deps.launcher.launch = async () => {
        throw new LaunchConflict([]);
      };
    });
    expect(outcome).toMatchObject({ outcome: "failed" });
    expect(launches).toEqual([]);
    expect(records.get(pendingKey(EARLIER))).toEqual(LEFT);
  });

  it("puts back only its own withdrawal: an answer or a newer note written meanwhile stays", async () => {
    const NEWER = { v: 1, withdrawn: ASK.askId, at: new Date(NOW + 1).toISOString(), parkedAt: LEFT.parkedAt };
    const { outcome, records } = await nextRun((deps, records) => {
      records.set(pendingKey(EARLIER), LEFT);
      deps.launcher.launch = async () => {
        records.set(pendingKey(EARLIER), NEWER);
        throw new Error("ECS is down");
      };
    });
    expect(outcome).toMatchObject({ outcome: "failed" });
    expect(records.get(pendingKey(EARLIER))).toEqual(NEWER);
  });

  it("starts all the same when the question left open cannot be closed, and never closes one a run still going holds", async () => {
    const { outcome } = await nextRun((deps) => {
      deps.ui.runs = {
        ...deps.ui.runs,
        sessions: {
          getJson: async () => null,
          getJsonTagged: async () => {
            throw new Error("S3 is down");
          },
          putJsonIf: async () => {
            throw new Error("S3 is down");
          },
        },
      };
    });
    expect(outcome).toMatchObject({ outcome: "started" });

    // The run before is still going (pausing, saving Claude's work): its question stays.
    const { deps, comments } = setup({ branchExists: true });
    bucket(deps);
    const records = sessionRecords(deps);
    comments.push(pausedNotes()[0]!);
    records.set(pendingKey(EARLIER), LEFT);
    await start(deps);
    expect(records.get(pendingKey(EARLIER))).toEqual(LEFT);
  });

  it("withdraws the question left open when the next run does not go on from its session", async () => {
    const { input, records } = await nextRun((deps, records) => {
      records.set(pendingKey(EARLIER), LEFT);
      // Kept too long ago to be picked up.
      void deps.ui.objects!.putJson(keptKey(EARLIER), { v: 1, runId: EARLIER, issueId: ISSUE_ID, repo: REPO, branch: BRANCH, at: new Date(NOW - 29 * 24 * 3_600_000).toISOString(), ...KEPT, base: SAVED, patch: null });
    });
    expect(input!.resume).toBeUndefined();
    expect(input!.afresh?.runId).toBe(EARLIER);
    // An answer to it now could only be paired with another run's questions: no page asks it.
    expect(records.get(pendingKey(EARLIER))).toEqual({ v: 1, withdrawn: ASK.askId, at: new Date(NOW).toISOString(), parkedAt: LEFT.parkedAt });
  });

  it("starts where any run starts when the branch is gone, and is refused a branch that holds no saved work", async () => {
    const gone = await nextRun(() => {}, false);
    expect(gone.outcome).toMatchObject({ outcome: "started" });
    expect(claimsOf(gone.launches[0]!)).not.toHaveProperty("saved");
    expect(gone.input).not.toHaveProperty("saved");

    const { deps, launches, comments } = setup({ branchExists: true });
    comments.push(...pausedNotes(null));
    expect(await start(deps)).toEqual({ outcome: "rejected", reason: "the branch exists" });
    expect(launches).toEqual([]);
  });
});

describe("a run out of time, or that could not finish", () => {
  const SAVED = "6".repeat(40);
  /** The run, kept and reported as its worker does it: the session first, then the result. */
  async function report(
    deps: Deps,
    comments: string[],
    result: Record<string, unknown>,
    { keepIt = true, stop, runId = EARLIER }: { keepIt?: boolean; stop?: string; runId?: string } = {},
  ) {
    comments.push(say.startedComment({ repo: REPO, branch: BRANCH, runId, taskId: TASK_ID }));
    const token = signRunToken(codeClaims({ runId }), RUN_KEY);
    if (keepIt) {
      const why = stop ?? (result.status === "timed_out" ? "time_limit" : "ended");
      const kept = await http(asWorker(token, "/runs/resume", { ...KEPT, base: SAVED, patch: null, stop: why }), deps);
      expect(kept.statusCode).toBe(200);
    }
    expect((await http(asWorker(token, "/runs/result", result), deps)).statusCode).toBe(200);
    return comments.at(-1)!;
  }

  it("says Claude's work is saved and its session kept, and the next run picks both up", async () => {
    const { deps, launches, comments } = setup({ branchExists: true });
    bucket(deps);
    const note = await report(deps, comments, { status: "timed_out", summary: "Claude Code was still working after 36.6 minutes.", saved: SAVED });
    expect(note.split("\n")[0]).toBe("**Autopilot** stopped this run at its time limit.");
    expect(note).toContain(`\nClaude's work so far is saved on \`${BRANCH}\` at \`${SAVED}\`.\n`);
    expect(note).toContain(`\n${say.KEPT_LINE}\n`);
    expect(say.readNote(note)).toMatchObject({ kind: "timed_out", state: "ended", runId: EARLIER });
    expect(resumableRun(comments, REPO, BRANCH)).toBe(EARLIER);
    expect(savedOn(comments, REPO, BRANCH)).toBe(SAVED);

    // Tried again: the next run picks the session up, on the commit the work was saved to.
    expect((await start(deps)).outcome).toBe("started");
    expect(claimsOf(launches[0]!)).toMatchObject({ resumes: EARLIER, saved: SAVED });
    expect(comments.at(-1)).toContain(`- Picks up the session of run ${EARLIER}, where it stopped`);
    const input = JSON.parse((await http(asWorker(launches[0]!.environment.AUTOPILOT_RUN_TOKEN!, "/runs/input"), deps)).body) as RunInput;
    expect(input.resume).toMatchObject({ runId: EARLIER, stop: "time_limit", base: SAVED, patch: null });
  });

  it("says nothing was pushed, and leaves nothing to pick up, when its worker kept nothing", async () => {
    const { deps, comments } = setup();
    bucket(deps);
    const note = await report(deps, comments, { status: "timed_out", summary: "Claude Code was still working after 36.6 minutes." }, { keepIt: false });
    expect(note.split("\n")[0]).toBe("**Autopilot** stopped this run at its time limit. Nothing was pushed.");
    expect(note).not.toContain(say.KEPT_LINE);
    expect(resumableRun(comments, REPO, BRANCH)).toBeNull();
  });

  it("is picked up from the shared disk when only the shared disk kept its work, and says so", async () => {
    const { deps, launches, comments } = setup();
    bucket(deps);
    // A run adding to its pull request could not push: its work is in no commit, and the bucket
    // could not keep its session. Its last save on the shared disk holds it.
    const note = await report(deps, comments, { status: "failed", summary: "The push failed.", sharedKept: true }, { keepIt: false });
    expect(note.split("\n")[0]).toBe("**Autopilot** could not finish this run.");
    expect(note).not.toContain(say.KEPT_LINE);
    expect(note).toContain(`\n${say.SHARED_KEPT_LINE}\n`);
    expect(resumableRun(comments, REPO, BRANCH)).toBe(EARLIER);

    // Tried again: the next run is told to look on the shared disk.
    expect((await start(deps)).outcome).toBe("started");
    expect(claimsOf(launches[0]!)).toMatchObject({ resumes: EARLIER });
    const input = JSON.parse((await http(asWorker(launches[0]!.environment.AUTOPILOT_RUN_TOKEN!, "/runs/input"), deps)).body) as RunInput;
    expect(input.resume).toBeUndefined();
    expect(input.resumeShared).toMatchObject({ runId: EARLIER });
  });

  it("does not say the bucket keeps a session whose upload failed: the shared disk does, when its worker says so", async () => {
    for (const status of ["timed_out", "no_changes", "pr_opened"] as const) {
      const { deps, comments } = setup({ branchExists: true });
      const { lost } = bucket(deps);
      lost.add(`transcripts/sessions/${EARLIER}/session.jsonl`);
      lost.add("transcripts/sessions/0123456789cd/session.jsonl");
      const ended = status === "pr_opened"
        ? { status, summary: "Opened.", prUrl: `https://github.com/${REPO}/pull/7`, prNumber: 7 }
        : { status, summary: "Ended." };
      // An older worker says no more: its session is not said to be kept anywhere.
      const older = await report(deps, comments, ended);
      expect(older, status).not.toContain(say.KEPT_LINE);
      expect(older, status).not.toContain(say.SHARED_KEPT_LINE);
      // A worker that knows its upload failed says its work stays on the shared disk.
      const knows = await report(deps, comments, { ...ended, sharedKept: true }, { runId: "0123456789cd" });
      expect(knows, status).not.toContain(say.KEPT_LINE);
      expect(knows, status).toContain(`\n${say.SHARED_KEPT_LINE}\n`);
      if (status !== "pr_opened") expect(resumableRun(comments, REPO, BRANCH), status).toBe("0123456789cd");
    }
  });

  it("says a session is kept when the bucket could not be asked for its files' sizes: the record is taken at its word", async () => {
    for (const status of ["timed_out", "no_changes", "pr_opened"] as const) {
      const { deps, comments } = setup({ branchExists: true });
      const { objects } = bucket(deps);
      const sizeOf = objects.sizeOf!;
      let fails = 1;
      objects.sizeOf = async (key) => {
        if (fails-- > 0) throw new Error("S3 answered 503: Slow Down");
        return sizeOf(key);
      };
      const ended = status === "pr_opened"
        ? { status, summary: "Opened.", prUrl: `https://github.com/${REPO}/pull/7`, prNumber: 7 }
        : { status, summary: "Ended." };
      const note = await report(deps, comments, ended);
      expect(note, status).toContain(`\n${say.KEPT_LINE}\n`);
      expect(noted(deps).join("\n"), status).toContain("503: Slow Down");
    }
  });

  it("reads the record again a moment later when the bucket could not give it, and says so when it still cannot", async () => {
    for (const failures of [1, 2]) {
      const { deps, comments } = setup({ branchExists: true });
      const { objects } = bucket(deps);
      const getJson = objects.getJson;
      let fails = 0;
      objects.getJson = async (key) => {
        if (key === keptKey(EARLIER) && fails < failures) {
          fails += 1;
          throw new Error("S3 answered 500: Internal Error");
        }
        return getJson(key);
      };
      const slept: number[] = [];
      deps.sleep = async (ms) => {
        slept.push(ms);
      };
      const note = await report(deps, comments, { status: "timed_out", summary: "Claude Code was still working after 36.6 minutes.", saved: SAVED });
      expect(slept.length, `${failures}`).toBeGreaterThan(0);
      expect(noted(deps).join("\n"), `${failures}`).toContain("500: Internal Error");
      // Read the second time: kept. Not even then: the ticket is not told of a session nobody could see.
      if (failures === 1) expect(note).toContain(`\n${say.KEPT_LINE}\n`);
      else expect(note).not.toContain(say.KEPT_LINE);
    }
  });

  it("does not say the shared disk keeps the work of a run whose session the bucket keeps", async () => {
    const { deps, comments } = setup();
    bucket(deps);
    const both = await report(deps, comments, { status: "failed", summary: "The push failed.", sharedKept: true }, { runId: "0123456789cd" });
    expect(both).toContain(`\n${say.KEPT_LINE}\n`);
    expect(both).not.toContain(say.SHARED_KEPT_LINE);
  });

  it("is picked up when it could not finish, unless a person stopped it; a worker's own words do not count", async () => {
    const { deps, comments, jobs } = setup();
    bucket(deps);
    const note = await report(deps, comments, { status: "failed", summary: "Claude Code ended without a result (exit 1).", saved: SAVED });
    expect(note.split("\n")[0]).toBe("**Autopilot** could not finish this run.");
    expect(note).toContain(`\n${say.KEPT_LINE}\n`);
    // Ended, not stuck: the next run is a person's to start.
    expect(note.split("\n")).not.toContain(say.STARTS_AGAIN);
    expect(jobs).toEqual([]);
    expect(resumableRun(comments, REPO, BRANCH)).toBe(EARLIER);
    expect(resumableRun([...comments, stopNote(EARLIER, "octo-cat")], REPO, BRANCH)).toBeNull();
    // The worker's account is quoted: a line of it that reads like Autopilot's own is not one.
    const forged = say.resultComment(codeClaims(), { status: "timed_out", summary: say.KEPT_LINE });
    expect(resumableRun([comments[0]!, forged], REPO, BRANCH)).toBeNull();
  });

  it("starts again by itself, once, when Claude Code went quiet; a second stall is left for a person", async () => {
    const { deps, launches, comments, jobs } = setup({ branchExists: true });
    bucket(deps);
    const quiet = { status: "failed", summary: "Claude Code was stopped after 52 min: it printed nothing for 30 min.", saved: SAVED };
    const note = await report(deps, comments, quiet, { stop: "quiet" });
    expect(note).toContain(`\n${say.KEPT_LINE}\n`);
    expect(note.split("\n")).toContain(say.STARTS_AGAIN);
    expect(jobs).toEqual([expect.objectContaining({ kind: "start", deliveryId: `restart-${EARLIER}`, baseUrl: BASE })]);

    // The start job takes it as it takes a person's: the new run picks the session up.
    const again = runOf(`restart-${EARLIER}`);
    expect(((await handle(jobs[0]!, deps)) as StartOutcome).outcome).toBe("started");
    expect(claimsOf(launches[0]!)).toMatchObject({ runId: again, resumes: EARLIER, saved: SAVED });

    // It goes quiet too: it is not started a third time.
    const second = await report(deps, comments, quiet, { stop: "quiet", runId: again });
    expect(second.split("\n")).toContain(
      say.againLine("once_already"),
    );
    expect(second).toContain(`\n${say.KEPT_LINE}\n`);
    // The start job handed itself its task's watch: no other start.
    expect(jobs.map((job) => job.kind)).toEqual(["start", "watch"]);
  });
});
