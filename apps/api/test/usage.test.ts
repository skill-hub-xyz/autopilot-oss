import { describe, expect, it } from "vitest";
import { USAGE_ROLLUP_KEY, readUsageRollup, signRunToken, type CodeClaims, type RunEvent, type SessionUsage } from "@autopilot/core";
import type { BoardIssue, BoardNote } from "@autopilot/connectors/linear";
import { notesOf } from "../src/home";
import * as say from "../src/messages";
import { runsOf } from "../src/web/development/features";
import { foldEvents } from "../src/web/runs/fold";
import { runRecords } from "../src/web/runs/notes";
import { keepUsage, readUsageWindow } from "../src/usage-rollup";
import type { Deps } from "../src/ports";
import { BRANCH, ISSUE_ID, NOW, REPO, RUN_KEY, http, httpEvent, setup, taggedObjects } from "./world";

/**
 * What a run's Claude Code used (core's usage.ts): the worker sends it with its result, the run's
 * end note records it in Autopilot's own lines, and the run and ticket pages read it back from
 * the notes they already read. A run from before this records nothing, and shows nothing.
 */

const RUN = "39319cefdfcc";
const EARLIER = "aaaaaaaaaaaa";
const TASK = "d1a03248dd314679b794e2cea585524b";
const PULL_URL = `https://github.com/${REPO}/pull/7`;
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
let count = 0;
const note = (body: string, minutesAgo: number): BoardNote => ({ id: `note-${++count}`, body, createdAt: at(minutesAgo) });

const claims = (change: Partial<CodeClaims> = {}): CodeClaims => ({
  v: 1,
  runId: RUN,
  issueId: ISSUE_ID,
  issueKey: "ENG-42",
  repo: REPO,
  branch: BRANCH,
  exp: NOW / 1000 + 3600,
  ...change,
});

const work: SessionUsage = {
  company: "anthropic",
  step: "work",
  model: "claude-opus-5-5",
  effort: "max",
  costUsd: 2.5,
  tokens: { input: 1_000, output: 20_000, cacheRead: 900_000, cacheWrite: 40_000 },
  turns: 30,
  ms: 600_000,
};
const explain: SessionUsage = { ...work, step: "explain", costUsd: 0.25, tokens: { input: 10, output: 2_000, cacheRead: 100_000, cacheWrite: 1_000 }, turns: 3, ms: 60_000 };

/** A Codex review of the change: OpenAI, paid by the token, priced at list prices. */
const review: SessionUsage = {
  company: "openai",
  step: "code_review",
  model: "gpt-5.6-sol",
  effort: "high",
  costUsd: 0.25,
  tokens: { input: 16_000, output: 5_000, cacheRead: 30_000, cacheWrite: 0 },
  turns: 1,
  ms: 50_000,
};

const ticket = (notes: BoardNote[]): BoardIssue => ({
  id: ISSUE_ID,
  identifier: "ENG-42",
  title: "[FE-web] Replace manifest placeholders",
  url: "https://linear.app/example/issue/ENG-42/replace-manifest-placeholders",
  updatedAt: at(1),
  stateType: "started",
  notes,
});

const started = (runId: string, minutesAgo: number) =>
  note(say.startedComment({ repo: REPO, branch: BRANCH, runId, taskId: TASK }), minutesAgo);

async function report(result: unknown, bucket?: ReturnType<typeof taggedObjects>) {
  const notes = [started(RUN, 30)];
  const made = setup({ board: [ticket(notes)], recentTasks: [{ taskId: TASK, startedBy: "autopilot/eng-42", lastStatus: "RUNNING", runId: RUN }] });
  if (bucket) withBucket(made.deps, bucket);
  made.comments.push(...notes.map((one) => one.body));
  const token = signRunToken(claims(), RUN_KEY);
  const answer = await http(httpEvent("POST", "/runs/result", JSON.stringify(result), { authorization: `Bearer ${token}` }), made.deps);
  return { answer, comment: made.comments.at(-1)!, notes };
}

describe("a run's end note", () => {
  it("records what each session used, in Autopilot's own lines before the run's last line", async () => {
    const { answer, comment } = await report({ status: "pr_opened", summary: "Made it.", prUrl: PULL_URL, usage: [work, explain] });
    expect(answer.statusCode).toBe(200);
    const lines = comment.split("\n");
    expect(lines.at(-1)).toBe(`Run ${RUN} ended.`);
    expect(comment).toContain("- Claude Code, work: `claude-opus-5-5` at `max`, 30 turns, 600 s,");
    // Still read as the note it was.
    expect(say.readNote(comment)?.kind).toBe("pr_opened");
    expect(say.accountOf(comment, 500)).toBe("Made it.");
  });

  it("reads back the model a run started and worked on as it was, one no longer offered too", async () => {
    // A run started on Opus 5.5 before the upgrade: its note and its record keep Opus 5.5.
    const start = note(say.startedComment({ repo: REPO, branch: BRANCH, runId: RUN, taskId: TASK, claude: { model: "claude-opus-5-5", effort: "max" } }), 30);
    expect(start.body).toContain("- Model: `claude-opus-5-5` at `max` effort");
    const { comment } = await report({ status: "pr_opened", summary: "Made it.", prUrl: PULL_URL, usage: [work] });
    const record = runRecords([start, note(comment, 1)]).find((one) => one.runId === RUN);
    expect(record?.claude).toEqual({ model: "claude-opus-5-5", effort: "max" });
    expect(record?.usage?.by.map((one) => one.model)).toEqual(["claude-opus-5-5"]);
  });

  it("records Codex's calls beside Claude Code's sessions, and the pages read them back by company and model", async () => {
    const { answer, comment } = await report({ status: "pr_opened", summary: "Made it.", prUrl: PULL_URL, usage: [work, review] });
    expect(answer.statusCode).toBe(200);
    expect(comment).toContain("Codex is paid by the token");
    expect(comment).toContain("- Codex, code_review: `gpt-5.6-sol` at `high`, 1 turns, 50 s, 16000 input, 5000 output, 30000 cache read and 0 cache written tokens, $0.25 at list prices");
    const mine = runRecords([started(RUN, 30), note(comment, 1)]).find((one) => one.runId === RUN)?.usage;
    // Claude Code's cost at API prices stays apart from Codex's charge.
    expect(mine).toMatchObject({ costUsd: 2.5, sessions: 2 });
    expect(mine?.by.map((one) => [one.company, one.model, one.costUsd])).toEqual([
      ["anthropic", "claude-opus-5-5", 2.5],
      ["openai", "gpt-5.6-sol", 0.25],
    ]);
  });

  it("takes a result whose record does not read, without the record", async () => {
    const { answer, comment } = await report({ status: "failed", summary: "Broke.", usage: [{ step: "work" }, "no"] });
    expect(answer.statusCode).toBe(200);
    expect(comment).not.toContain("Claude Code, ");
    expect(say.readNote(comment)?.kind).toBe("failed");
  });
});

describe("what the pages read back", () => {
  it("gives each run its own share, and nothing for a run from before this was recorded", () => {
    const ended = say.withUsage(
      say.resultComment(claims(), { status: "pr_opened", summary: "Made it.", prUrl: PULL_URL, prNumber: 7 }),
      [work, explain],
    );
    const old = say.resultComment(claims({ runId: EARLIER }), { status: "failed", summary: "Broke." });
    const board = ticket([started(EARLIER, 120), note(old, 100), started(RUN, 30), note(ended, 2)]);

    const records = runRecords(board.notes);
    expect(records.find((one) => one.runId === EARLIER)?.usage).toBeNull();
    const mine = records.find((one) => one.runId === RUN)?.usage;
    expect(mine).toMatchObject({ costUsd: 2.75, costMissing: 0, ms: 660_000, sessions: 2 });
    expect(mine?.tokens).toEqual({ input: 1_010, output: 22_000, cacheRead: 1_000_000, cacheWrite: 41_000 });

    // The ticket page's runs, from the same notes.
    const runs = runsOf(notesOf(board), board.title, NOW);
    expect(runs.find((run) => run.runId === RUN)?.usage).toEqual(mine);
    expect(runs.find((run) => run.runId === EARLIER)?.usage).toBeUndefined();
  });

  it("adds up a run's sessions from its events while it goes", () => {
    const event = (seq: number, used?: SessionUsage): RunEvent => ({
      v: 1,
      seq,
      ts: at(10 - seq),
      runId: RUN,
      phase: 3,
      kind: "run",
      title: used ? "Claude Code finished the work" : "Ran pnpm test",
      doing: "Running the tests",
      ...(used ? { used } : {}),
    });
    expect(foldEvents([event(1), event(2)]).usage).toBeNull();
    const folded = foldEvents([event(1, work), event(2), event(3, explain)]);
    expect(folded.usage).toMatchObject({ costUsd: 2.75, sessions: 2 });
    // The hidden event does not change what the run is said to be doing.
    expect(folded.doing).toBe("Running the tests");
  });
});

function withBucket(deps: Deps, bucket: ReturnType<typeof taggedObjects>) {
  (deps.ui as { development: unknown }).development = { writes: bucket };
}

describe("the last 30 days, for Runners", () => {
  it("adds a run's record once, however often it is handed in", async () => {
    const bucket = taggedObjects();
    const result = { status: "pr_opened", summary: "Made it.", prUrl: PULL_URL, usage: [work, review] };
    expect((await report(result, bucket)).answer.statusCode).toBe(200);
    const once = structuredClone(bucket.saved.get(USAGE_ROLLUP_KEY));
    expect(readUsageRollup(once)?.ids).toEqual([RUN]);
    // The worker hands it in again (its first answer was lost): nothing changes.
    expect((await report(result, bucket)).answer.statusCode).toBe(200);
    expect(bucket.saved.get(USAGE_ROLLUP_KEY)).toEqual(once);
  });

  it("reads the last 30 days by company and model, and says since when while recording is younger", async () => {
    const { deps } = setup({});
    const bucket = taggedObjects();
    withBucket(deps, bucket);
    // Nothing kept: the empty state.
    expect(await readUsageWindow(deps)).toEqual({ days: 30, since: null, companies: [] });
    await keepUsage(deps, RUN, [work, review]);
    await keepUsage(deps, EARLIER, [explain]);
    const window = (await readUsageWindow(deps))!;
    expect(window.since).toBe(new Date(NOW).toISOString());
    expect(window.companies.map((one) => [one.company, one.runs, one.costUsd])).toEqual([
      ["anthropic", 2, 2.75],
      ["openai", 1, 0.25],
    ]);
    expect(window.companies[0]!.models).toEqual([{ model: "claude-opus-5-5", costUsd: 2.75, costMissing: 0, tokens: 1_064_010, runs: 2 }]);
  });

  it("never fails a result when there is nowhere to keep it, or the bucket fails", async () => {
    const { deps } = setup({});
    (deps.ui as { development: unknown }).development = { writes: null };
    await keepUsage(deps, RUN, [work]);
    expect(await readUsageWindow(deps)).toBeNull();
    (deps.ui as { development: unknown }).development = {
      writes: { getJsonTagged: async () => { throw new Error("S3 is down"); }, putJsonIf: async () => null },
    };
    await expect(keepUsage(deps, RUN, [work])).resolves.toBeUndefined();
    expect(await readUsageWindow(deps)).toBeNull();
  });
});

describe("Claude's sign-in within reach of a run's commands", () => {
  it("says so in one line when the run's relay did not work, and the run's page reads it back", async () => {
    const why = "the Claude API refused the sign-in sent through the relay (401)";
    const { answer, comment } = await report({ status: "failed", summary: "Broke.", usage: [work], claudeRelay: { used: false, why: `${why}\nwith more` } });
    expect(answer.statusCode).toBe(200);
    expect(comment).toContain(`Claude's sign-in was within reach of this run's commands: ${why} with more.`);
    expect(comment.split("\n").at(-1)).toBe(`Run ${RUN} ended.`);
    expect(say.readNote(comment)?.kind).toBe("failed");
    const record = runRecords([started(RUN, 30), note(comment, 1)]).find((one) => one.runId === RUN);
    expect(record?.signInWithinReach).toBe(`${why} with more`);
    // What it used is still read.
    expect(record?.usage).toMatchObject({ sessions: 1 });
  });

  it("says nothing when the relay was used, when the run does not say, or says it in a shape that does not read", async () => {
    for (const claudeRelay of [{ used: true }, undefined, "no", { used: "no" }]) {
      const { answer, comment } = await report({ status: "failed", summary: "Broke.", ...(claudeRelay === undefined ? {} : { claudeRelay }) });
      expect(answer.statusCode).toBe(200);
      expect(comment).not.toContain("within reach");
      expect(runRecords([started(RUN, 30), note(comment, 1)]).find((one) => one.runId === RUN)?.signInWithinReach).toBeNull();
    }
  });

  it("never writes the run's token into the line", () => {
    const comment = say.withSignInWithinReach("Done.\n\nRun x ended.", { used: false, why: "it said secret-run-token-123456" }, ["secret-run-token-123456"]);
    expect(comment).not.toContain("secret-run-token-123456");
    expect(comment.split("\n").at(-1)).toBe("Run x ended.");
  });
});
