import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ledgerKey,
  readRunRecord,
  runRecordKey,
  signRunToken,
  verifyRunToken,
  type CodeClaims,
  type KeptSession,
  type PlanClaims,
  type RunClaims,
  type RunInput,
} from "@autopilot/core";
import type { BoardIssue } from "@autopilot/connectors/linear";
import { handle } from "../src/handler";
import { sinceStartedOver } from "../src/home";
import * as say from "../src/messages";
import type { Deps, ObjectStorePort, StartJob } from "../src/ports";
import { keptKey } from "../src/resume";
import { releasePostLease, takePostLease } from "../src/web/development/posts";
import { pendingKey, type SessionObjects } from "../src/web/runs/sessions";
import type { StartOutcome } from "../src/start";
import { sayItStopped } from "../src/watch";
import { pushing } from "./push-support";
import { BASE, BRANCH, ISSUE, ISSUE_ID, NOW, REPO, RUN_KEY, checkedKey, http, httpEvent, noted, setup, taggedObjects } from "./world";

/**
 * A ticket a person started over from its page (POST /api/features/:key/start-over): its next run
 * reads only the notes after that note. It starts afresh on the next free branch, picks up no
 * session and no saved work, and is handed no earlier answer, note or ending. Whether a request was
 * handled already still reads every note.
 */

const EARLIER = "aaaaaaaaaaaa";
const TASK_ID = "0123abcd0123abcd0123abcd0123abcd";
const SAVED = "5".repeat(40);
const KEPT: KeptSession = {
  sessionId: "0f1e2d3c-4b5a-4968-8776-655443322110",
  base: SAVED,
  folder: "run-Ab12cd",
  session: { bytes: 2_000, sha256: "b".repeat(64) },
  patch: null,
};
const ASK = {
  v: 1,
  askId: "a0123456789ab",
  kind: "questions" as const,
  questions: [{ question: "Which file is meant?", options: [{ label: "a" }, { label: "b" }] }],
  runId: EARLIER,
  askedAt: new Date(NOW - 3 * 3_600_000).toISOString(),
  waitUntil: new Date(NOW - 3_600_000).toISOString(),
  parkedAt: new Date(NOW - 3_600_000).toISOString(),
  ticket: "ENG-42",
  repo: REPO,
};

const runOf = (deliveryId: string) => createHash("sha256").update(`${deliveryId}\n${ISSUE_ID}`).digest("hex").slice(0, 12);
const startJob = (deliveryId = "delivery-1"): StartJob => ({
  kind: "start",
  candidate: { issueId: ISSUE_ID, action: "update", previousLabelIds: ["label-bug"] },
  deliveryId,
  baseUrl: BASE,
  receivedAt: NOW,
});
const claimsOf = (launch: { environment: Record<string, string> }) =>
  verifyRunToken(launch.environment.AUTOPILOT_RUN_TOKEN!, RUN_KEY, NOW / 1000) as CodeClaims;
const earlierClaims: CodeClaims = { v: 1, runId: EARLIER, issueId: ISSUE_ID, issueKey: "ENG-42", repo: REPO, branch: BRANCH, exp: NOW / 1000 + 3600 };

/** The ticket's run before: paused with Claude's question left for later, its work saved on the ticket's branch. */
const paused = () => [
  say.startedComment({ repo: REPO, branch: BRANCH, runId: EARLIER, taskId: TASK_ID }),
  say.resultComment(earlierClaims, {
    status: "blocked",
    summary: "Nobody answered Claude Code in the time Autopilot waits for a person, so the run paused with its questions.",
    details: ["Which file is meant?"],
    paused: true,
    saved: SAVED,
  }),
];

/**
 * The ticket as it stands after its paused run: the session kept, the question left open, what a
 * person said kept in its history. Then, when `over`, a person started it over. Its next run is
 * started, and its input read as its worker reads it.
 */
async function nextRun(over: boolean) {
  const made = setup({ branches: [`site:${BRANCH}`] });
  const { deps, comments, launches } = made;
  const saved = new Map<string, unknown>();
  const objects: ObjectStorePort = {
    getJson: async (key) => saved.get(checkedKey(key)) ?? null,
    sizeOf: async (key) => (/session\.jsonl$/.test(checkedKey(key)) ? KEPT.session.bytes : null),
    putJson: async (key, value) => void saved.set(checkedKey(key), structuredClone(value)),
    uploadUrl: async (key) => `https://example-bucket.s3.amazonaws.com/${key}?signed-put`,
    downloadUrl: async (key) => `https://example-bucket.s3.amazonaws.com/${key}?signed-get`,
  };
  deps.ui.objects = objects;
  saved.set(keptKey(EARLIER), { v: 1, runId: EARLIER, issueId: ISSUE_ID, repo: REPO, branch: BRANCH, at: new Date(NOW - 3_600_000).toISOString(), ...KEPT });
  const records = new Map<string, { value: unknown; etag: string }>();
  let version = 0;
  const sessions: SessionObjects = {
    getJson: async (key) => structuredClone(records.get(checkedKey(key))?.value) ?? null,
    getJsonTagged: async (key) => {
      const got = records.get(checkedKey(key));
      return got ? { value: structuredClone(got.value), etag: got.etag } : null;
    },
    putJsonIf: async (key, value, condition) => {
      const got = records.get(checkedKey(key));
      if ("ifNoneMatch" in condition ? got !== undefined : got?.etag !== condition.ifMatch) return null;
      const etag = `"v${++version}"`;
      records.set(key, { value: structuredClone(value), etag });
      return etag;
    },
  };
  deps.ui.runs = { ...deps.ui.runs, sessions };
  records.set(pendingKey(EARLIER), { value: ASK, etag: '"v0"' });
  records.set(ledgerKey("ENG-42"), {
    value: {
      v: 1,
      ticket: "ENG-42",
      entries: [{ kind: "notes", runId: EARLIER, at: new Date(NOW - 2 * 3_600_000).toISOString(), text: "Keep the old file for a release." }],
    },
    etag: '"v0"',
  });
  comments.push(...paused());
  if (over) comments.push(say.startOverComment("octo-cat"));
  const outcome = (await handle(startJob(), deps)) as StartOutcome;
  const token = launches[0]?.environment.AUTOPILOT_RUN_TOKEN;
  const input = token
    ? (JSON.parse((await http(httpEvent("POST", "/runs/input", "", { authorization: `Bearer ${token}` }), deps)).body) as RunInput)
    : null;
  return { outcome, launches, input, comments, pending: () => records.get(pendingKey(EARLIER))?.value };
}

describe("the run after a ticket was started over", () => {
  it("before it: goes on from the paused run's session and saved work, with what was said kept", async () => {
    const { outcome, launches, input } = await nextRun(false);
    expect(outcome).toMatchObject({ outcome: "started", runId: runOf("delivery-1") });
    expect(claimsOf(launches[0]!)).toMatchObject({ branch: BRANCH, resumes: EARLIER, saved: SAVED });
    expect(input!.history?.notes.map((one) => one.text)).toEqual(["Keep the old file for a release."]);
    expect(input!.history?.ends.map((one) => one.runId)).toEqual([EARLIER]);
  });

  it("starts afresh on the next free branch: no session, no saved work, nothing from the runs before", async () => {
    const { outcome, launches, input, comments, pending } = await nextRun(true);
    expect(outcome).toMatchObject({ outcome: "started", runId: runOf("delivery-1") });
    const claims = claimsOf(launches[0]!);
    expect(claims.branch).toBe(`${BRANCH}-2`);
    expect(claims).not.toHaveProperty("resumes");
    expect(claims).not.toHaveProperty("saved");
    expect(claims).not.toHaveProperty("continues");
    const started = comments.at(-1)!;
    expect(started).toContain(`- Branch: \`${BRANCH}-2\``);
    expect(started).not.toContain("Picks up");
    expect(say.readNote(started)).toMatchObject({ state: "started", runId: runOf("delivery-1") });
    // Its worker is given nothing of the runs before: no session, no answer or note, no ending.
    expect(input!.resume).toBeUndefined();
    expect(input!.resumeShared).toBeUndefined();
    expect(input!.afresh).toBeUndefined();
    expect(input!.history?.answered ?? []).toEqual([]);
    expect(input!.history?.notes ?? []).toEqual([]);
    expect(input!.history?.ends ?? []).toEqual([]);
    // The question the paused run left is no longer asked.
    expect(pending()).toMatchObject({ v: 1, withdrawn: ASK.askId });
  });

  it("still knows a request it handled before the start over", async () => {
    const made = setup();
    made.comments.push(
      say.startedComment({ repo: REPO, branch: BRANCH, runId: runOf("delivery-1"), taskId: TASK_ID }),
      say.startOverComment("octo-cat"),
    );
    expect(await handle(startJob(), made.deps)).toEqual({ outcome: "ignored", reason: `run ${runOf("delivery-1")} was already handled` });
    expect(made.launches).toEqual([]);
  });

  it("reads the note back, and the notes from the newest one on", () => {
    const note = say.startOverComment("octo-cat");
    expect(note).toBe("**Autopilot** will start this ticket over, as octo-cat asked in Autopilot: the next run starts afresh on a new branch.");
    // It names no run: no reader takes it for one.
    expect(say.readNote(note)).toBeNull();
    expect(say.startedOverBy(note)).toBe("octo-cat");
    expect(say.startedOverBy(`${note}\n\nAnd more.`)).toBeNull();
    expect(() => say.startOverComment("not a login!")).toThrow();
    const [first, second] = paused();
    const next = say.startedComment({ repo: REPO, branch: `${BRANCH}-2`, runId: "bbbbbbbbbbbb", taskId: TASK_ID });
    expect(say.sinceStartOver([first!, second!])).toEqual([first, second]);
    expect(say.sinceStartOver([first!, note, next])).toEqual([next]);
    // A note after it about a run named before it is not the next run's.
    expect(say.sinceStartOver([first!, note, second!, next])).toEqual([next]);
    expect(say.sinceStartOver([first!, note, next, say.startOverComment("sample-dev")])).toEqual([]);
  });
});

/**
 * A run that began before a ticket was started over is over for the ticket, whatever comes of it
 * after: its worker's calls are refused, a result it hands in late is kept with the run and never
 * on the ticket, and a note about it written after the start over is not read as the new run's.
 */
describe("a run from before the start over", () => {
  const PLAIN_TITLE = "[Feature] Phone invites for teams";
  const PLAN = {
    summary: "Invites by phone need a route in the API and a form in the web app.",
    parts: [
      { repo: "backend", task: "Add POST /circles/:id/invites." },
      { repo: "web", task: "Add an invite form to the circle page." },
    ],
    outside: [],
  };
  const planClaims: PlanClaims = { v: 1, runId: EARLIER, issueId: ISSUE_ID, issueKey: "ENG-42", kind: "plan", exp: NOW / 1000 + 3600 };
  const asWorker = (claims: RunClaims, path: string, body?: unknown) =>
    httpEvent("POST", path, body === undefined ? "" : JSON.stringify(body), { authorization: `Bearer ${signRunToken(claims, RUN_KEY)}` });
  const quiet = (runId: string) => say.workerWentQuietComment(runId, { lastStatus: "STOPPED" });
  const OVER = say.startOverComment("octo-cat");

  /** The world with a bucket, so that the run's own record and the lease on the ticket's posts are kept. */
  const withBucket = (change: Parameters<typeof setup>[0] = {}) => {
    const made = setup(change);
    const bucket = taggedObjects();
    (made.deps.ui as { development: unknown }).development = { writes: bucket };
    return { ...made, bucket, record: (runId: string) => readRunRecord(bucket.saved.get(runRecordKey(runId)), runId) };
  };

  it("hands in its plan after its task was found stopped and the ticket started over: kept with the run, nothing on the ticket", async () => {
    const made = withBucket({ issue: { ...ISSUE, title: PLAIN_TITLE } });
    made.comments.push(say.planStartedComment({ runId: EARLIER, taskId: TASK_ID, repos: [REPO] }), quiet(EARLIER), OVER);
    const said = [...made.comments];
    const late = await http(asWorker(planClaims, "/runs/result", { status: "planned", summary: "Planned.", plan: PLAN }), made.deps);
    expect(late.statusCode).toBe(409);
    expect(JSON.parse(late.body)).toEqual({ error: "this run has ended" });
    // The ticket stays as it was started over: no plan on it, no part started.
    expect(made.comments).toEqual(said);
    expect(made.jobs).toEqual([]);
    // What the run did is not dropped: its own record has its end.
    expect(made.record(EARLIER)).toMatchObject({ endedAt: NOW, ending: { note: "planned" } });
    expect(noted(made.deps)).toContain(`POST /runs/result | run ${EARLIER} handed in its result after ENG-42 was started over: kept with the run, not on the ticket`);
  });

  it("is over to its worker on every call, even when the ticket never heard it end", async () => {
    const made = withBucket();
    made.comments.push(say.startedComment({ repo: REPO, branch: BRANCH, runId: EARLIER, taskId: TASK_ID }), OVER);
    const said = [...made.comments];
    for (const path of ["/runs/input", "/runs/token", "/runs/pull"]) {
      expect((await http(asWorker(earlierClaims, path, {}), made.deps)).statusCode).toBe(409);
    }
    expect(made.tokens).toEqual([]);
    const result = { status: "pr_opened", summary: "Changed two files.", prUrl: `https://github.com/${REPO}/pull/48` };
    expect((await http(asWorker(earlierClaims, "/runs/result", result), made.deps)).statusCode).toBe(409);
    expect(made.comments).toEqual(said);
    expect(made.record(EARLIER)).toMatchObject({ endedAt: NOW, pr: { url: result.prUrl } });
    // A run that picks up its session, or does a part of its plan, began before the start over too.
    const resumes: CodeClaims = { ...earlierClaims, runId: "bbbbbbbbbbbb", resumes: EARLIER };
    expect((await http(asWorker(resumes, "/runs/token"), made.deps)).statusCode).toBe(409);
    const part: CodeClaims = { ...earlierClaims, runId: "cccccccccccc", plan: { runId: EARLIER, chain: EARLIER, part: 0 } };
    expect((await http(asWorker(part, "/runs/token"), made.deps)).statusCode).toBe(409);
    expect(made.tokens).toEqual([]);
  });

  it("is told its result went through when it sends again one the ticket had before the start over, and nothing follows it", async () => {
    const made = withBucket({ issue: { ...ISSUE, title: PLAIN_TITLE } });
    made.comments.push(say.planStartedComment({ runId: EARLIER, taskId: TASK_ID, repos: [REPO] }));
    const planned = await http(asWorker(planClaims, "/runs/result", { status: "planned", summary: "Planned.", plan: PLAN }), made.deps);
    expect(planned.statusCode).toBe(200);
    made.jobs.length = 0;
    made.comments.push(OVER);
    const again = await http(asWorker(planClaims, "/runs/result", { status: "planned", summary: "Planned.", plan: PLAN }), made.deps);
    expect(JSON.parse(again.body)).toEqual({ ok: true, repeated: true });
    expect(made.jobs).toEqual([]);
  });

  it("cannot have its result written in a start over's place: the look and the write hold the ticket's posts", async () => {
    const result = { status: "pr_opened", summary: "Changed two files.", prUrl: `https://github.com/${REPO}/pull/48` };
    // A start over on its way holds the lease on the ticket's posts: the result waits, and is sent again.
    const waiting = withBucket();
    waiting.comments.push(say.startedComment({ repo: REPO, branch: BRANCH, runId: EARLIER, taskId: TASK_ID }));
    const lease = (await takePostLease(waiting.deps, waiting.bucket, "ENG-42"))!;
    const busy = await http(asWorker(earlierClaims, "/runs/result", result), waiting.deps);
    expect(busy.statusCode).toBe(503);
    expect(waiting.comments).toHaveLength(1);
    // It wrote its note, then let go: the result sent again finds it.
    waiting.comments.push(OVER);
    await releasePostLease(waiting.deps, waiting.bucket, lease);
    expect((await http(asWorker(earlierClaims, "/runs/result", result), waiting.deps)).statusCode).toBe(409);
    expect(waiting.comments).toHaveLength(2);

    // A start over written just after the result's first look: the look made again before writing finds it.
    const between = withBucket();
    between.comments.push(say.startedComment({ repo: REPO, branch: BRANCH, runId: EARLIER, taskId: TASK_ID }));
    const linear = between.deps.linear;
    let looks = 0;
    between.deps.linear = async () => {
      const port = await linear();
      return new Proxy(port, {
        get: (target, name, receiver) =>
          name === "commentBodies"
            ? async (issueId: string) => {
                const said = await target.commentBodies(issueId);
                if (looks++ === 0) between.comments.push(OVER);
                return said;
              }
            : Reflect.get(target, name, receiver),
      });
    };
    const refused = await http(asWorker(earlierClaims, "/runs/result", result), between.deps);
    expect(refused.statusCode).toBe(409);
    expect(between.comments).toEqual([expect.stringContaining(`Run ${EARLIER} started.`), OVER]);
    expect(between.jobs).toEqual([]);
    expect(between.record(EARLIER)).toMatchObject({ endedAt: NOW, pr: { url: result.prUrl } });
  });

  it("found stopped after the start over, is said ended, never started again, and nobody is alerted", async () => {
    const made = setup({ web: { state: "on", config: { origin: "https://autopilot.example.test", adminIds: [4242] } } });
    const push = pushing(made.deps);
    made.comments.push(say.startedComment({ repo: REPO, branch: BRANCH, runId: EARLIER, taskId: TASK_ID }), OVER);
    // AWS stopped its task: a run of the ticket as it is would start again by itself.
    await sayItStopped({ runId: EARLIER, issueId: ISSUE_ID }, { lastStatus: "STOPPED", stopCode: "TerminationNotice" }, made.deps, { baseUrl: BASE, claim: true });
    expect(made.comments).toHaveLength(3);
    expect(say.readNote(made.comments[2]!)).toMatchObject({ kind: "worker_quiet", runId: EARLIER });
    expect(say.saysStartsAgain(made.comments[2]!)).toBe(false);
    expect(made.jobs.filter((job) => job.kind === "start")).toEqual([]);
    expect(push.sent).toHaveLength(0);
    // Its ending is the timeline's: the ticket stands as started over.
    expect(say.sinceStartOver(made.comments)).toEqual([]);
  });

  it("is read as nobody's after the start over, by the next run and by the pages", () => {
    const started = say.startedComment({ repo: REPO, branch: BRANCH, runId: EARLIER, taskId: TASK_ID });
    const next = say.startedComment({ repo: REPO, branch: `${BRANCH}-2`, runId: "bbbbbbbbbbbb", taskId: TASK_ID });
    expect(say.sinceStartOver([started, OVER, quiet(EARLIER), next])).toEqual([next]);
    expect(say.startedOverSince([started, OVER], [EARLIER])).toBe(true);
    expect(say.startedOverSince([started, OVER, next], ["bbbbbbbbbbbb"])).toBe(false);
    expect(say.startedOverSince([started], [EARLIER])).toBe(false);
    const at = (s: number) => new Date(NOW + s * 1_000).toISOString();
    const board = { notes: [started, OVER, quiet(EARLIER), next].map((body, i) => ({ id: `n${i}`, body, createdAt: at(i) })) } as BoardIssue;
    expect(sinceStartedOver(board).notes.map((one) => one.id)).toEqual(["n3"]);
    const never = { notes: [{ id: "n0", body: started, createdAt: at(0) }] } as BoardIssue;
    expect(sinceStartedOver(never)).toBe(never);
  });
});
