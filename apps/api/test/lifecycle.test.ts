import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyRunToken, type CodeClaims, type RunResult } from "@autopilot/core";
import type { PullState } from "@autopilot/connectors/github";
import type { BoardIssue, BoardNote } from "@autopilot/connectors/linear";
import type { StopOutcome } from "@autopilot/connectors/worker-tasks";
import { handle } from "../src/handler";
import { buildHome } from "../src/home";
import { ticketBranch } from "../src/launch";
import * as say from "../src/messages";
import type { Deps, StartJob } from "../src/ports";
import type { StartOutcome } from "../src/start";
import { fixBlock } from "../src/web/development/conflict-fixes";
import { appOnly } from "../src/web/development/facts";
import { runsOf, singleMergeGate } from "../src/web/development/features";
import { notesOf } from "../src/home";
import { endingOf, runRecords } from "../src/web/runs/notes";
import { BASE, BRANCH, ISSUE_ID, NOW, REPO, RUN_KEY, http, httpEvent, setup } from "./world";

/**
 * Three ends of a run's life (2026-12-11): a run adding to a pull request that a person merged
 * or closed on GitHub is stopped by itself; and a ticket sent again after its pull request was
 * merged starts on a new branch. (Merge after a stopped follow-up is in development.test.ts.)
 */

const RUN = "39319cefdfcc";
const TASK = "d1a03248dd314679b794e2cea585524b";
const SHA = "a".repeat(40);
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

/** The ticket's first run opened #7; the run going now adds to it, as its start note says. */
const firstOpened = note(
  say.resultComment(claims({ runId: "aaaaaaaaaaaa" }), { status: "pr_opened", summary: "Made it.", prUrl: PULL_URL, prNumber: 7 }),
  90,
);
const addingStart = (runId = RUN, addsTo: { url: string; sha: string | null } | null = { url: PULL_URL, sha: SHA }) =>
  note(say.startedComment({ repo: REPO, branch: BRANCH, runId, taskId: TASK, ...(addsTo ? { addsTo } : {}) }), 30);

const ticket = (notes: BoardNote[], change: Partial<BoardIssue> = {}): BoardIssue => ({
  id: ISSUE_ID,
  identifier: "ENG-42",
  title: "[FE-web] Replace manifest placeholders",
  url: "https://linear.app/acme/issue/ENG-42/replace-manifest-placeholders",
  updatedAt: at(1),
  stateType: "started",
  notes,
  ...change,
});

const pull = (state: PullState["state"], change: Partial<PullState> = {}): PullState => ({
  number: 7,
  url: PULL_URL,
  state,
  endedAt: state === "open" ? null : at(5),
  mergedBy: state === "merged" ? "octo-cat" : null,
  head: { ref: BRANCH, repo: REPO, sha: SHA },
  author: "autopilot[bot]",
  ...change,
});

const running = (runId = RUN) => ({ taskId: TASK, startedBy: "autopilot/eng-42", lastStatus: "RUNNING", runId });

/** A world with the ticket on the board, its task going, and ECS's Stop recorded. */
function scene(notes: BoardNote[], pulls: Record<number, PullState>, tasks = [running()]) {
  const made = setup({ board: [ticket(notes)], recentTasks: tasks, pulls });
  made.comments.push(...notes.map((one) => one.body));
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
  return { ...made, stops };
}

const tick = async (deps: Deps) => (await handle({ autopilot: "tick" }, deps)) as { outcome: string };

describe("a run on a pull request that was merged or closed on GitHub", () => {
  it("is stopped by the tick, its ending said first, merged and by whom", async () => {
    const { deps, comments, stops, jobs } = scene([firstOpened, addingStart()], { 7: pull("merged") });
    expect(await tick(deps)).toEqual({ outcome: "tick: ENG-42 stopped: pull request over" });
    const ending = comments.at(-1)!;
    expect(ending.split("\n")[0]).toBe("**Autopilot** stopped this run: its pull request was merged on GitHub.");
    expect(ending).toContain("- Merged by: `octo-cat`");
    expect(say.readNote(ending)).toMatchObject({ kind: "pull_over", state: "ended", runId: RUN, over: "merged" });
    expect(stops).toEqual([`${TASK} ${RUN} Its pull request was merged on GitHub: stopped by Autopilot`]);
    // Nothing starts it again.
    expect(jobs).toEqual([]);

    // Its worker's token opens nothing from now on: it cannot get a token to push with.
    const token = (await import("@autopilot/core")).signRunToken(claims({ continues: 7 }), RUN_KEY);
    const asWorker = (path: string, body?: unknown) =>
      httpEvent("POST", path, body === undefined ? "" : JSON.stringify(body), { authorization: `Bearer ${token}` });
    expect((await http(asWorker("/runs/token"), deps)).statusCode).toBe(409);
    // Its own result, if it still comes, is taken as said already: the ticket gets nothing more.
    const said = comments.length;
    const late = await http(asWorker("/runs/result", { status: "failed", summary: "Stopped from outside.", stopped: true }), deps);
    expect(late.statusCode).toBe(200);
    expect(comments).toHaveLength(said);
  });

  it("says closed for a pull request closed without merging", async () => {
    const { deps, comments } = scene([firstOpened, addingStart()], { 7: pull("closed") });
    await tick(deps);
    expect(comments.at(-1)!.split("\n")[0]).toBe("**Autopilot** stopped this run: its pull request was closed on GitHub.");
    expect(comments.at(-1)).not.toContain("Merged by");
    expect(say.readNote(comments.at(-1)!)).toMatchObject({ kind: "pull_over", over: "closed" });
  });

  it("leaves a run whose pull request is open, one Autopilot merged itself, and one that adds to none", async () => {
    for (const [notes, pulls] of [
      [[firstOpened, addingStart()], { 7: pull("open") }],
      // Merge on the ticket's page merges with the App's own account: not from outside.
      [[firstOpened, addingStart()], { 7: pull("merged", { mergedBy: "autopilot[bot]" }) }],
      // A first run, or a part of a plan: its start note names no pull request it adds to.
      [[firstOpened, addingStart(RUN, null)], { 7: pull("merged") }],
    ] as const) {
      const { deps, comments, stops } = scene([...notes], { ...pulls });
      const before = comments.length;
      expect(await tick(deps)).toEqual({ outcome: "tick" });
      expect(stops).toEqual([]);
      expect(comments).toHaveLength(before);
    }
  });

  it("reads the board once for a run, then asks GitHub alone each minute", async () => {
    const { deps, asked, world } = scene([firstOpened, addingStart()], { 7: pull("open") });
    await tick(deps);
    await tick(deps);
    expect(asked.filter((what) => what.startsWith("linear board"))).toHaveLength(1);
    expect(asked.filter((what) => what.startsWith("github pull site#7"))).toHaveLength(2);
    // Merged a minute later: stopped then.
    world.pulls[7] = pull("merged");
    expect((await tick(deps)).outcome).toBe("tick: ENG-42 stopped: pull request over");
  });

  it("does not write the ending twice, and stops the task again when ECS did not take it", async () => {
    const { deps, comments, stops } = scene([firstOpened, addingStart()], { 7: pull("merged") });
    let refuse = true;
    const stop = deps.ui.runs.tasks.stopRun;
    deps.ui.runs.tasks.stopRun = async (...args) => {
      if (refuse) throw new Error("ECS is down");
      return await stop(...args);
    };
    expect(await tick(deps)).toEqual({ outcome: "tick" });
    const written = comments.length;
    refuse = false;
    expect((await tick(deps)).outcome).toBe("tick: ENG-42 stopped: pull request over");
    expect(comments).toHaveLength(written);
    expect(stops).toHaveLength(1);
  });

  it("ends the same way when its worker finds the pull request over before it pushes", async () => {
    const { deps, comments } = scene([firstOpened, addingStart()], { 7: pull("merged") }, []);
    const token = (await import("@autopilot/core")).signRunToken(claims({ continues: 7 }), RUN_KEY);
    const result = { status: "blocked", summary: "Pull request #7 was merged or closed on GitHub while this run worked.", pullOver: true };
    const answer = await http(
      httpEvent("POST", "/runs/result", JSON.stringify(result), { authorization: `Bearer ${token}` }),
      deps,
    );
    expect(answer.statusCode).toBe(200);
    expect(say.readNote(comments.at(-1)!)).toMatchObject({ kind: "pull_over", over: "merged", runId: RUN });
    expect(say.mergedByIn(comments.at(-1)!)).toBe("octo-cat");
  });

  it("is a run's own word only for a run that adds to a pull request", async () => {
    const { deps, comments } = scene([firstOpened, addingStart()], { 7: pull("merged") }, []);
    const token = (await import("@autopilot/core")).signRunToken(claims(), RUN_KEY);
    const result = { status: "blocked", summary: "Something.", pullOver: true };
    await http(httpEvent("POST", "/runs/result", JSON.stringify(result), { authorization: `Bearer ${token}` }), deps);
    expect(say.readNote(comments.at(-1)!)?.kind).toBe("blocked");
  });

  it("is finished business: no failure, nothing for a person, the merge stands", () => {
    const ending = note(say.pullOverComment(RUN, { url: PULL_URL, state: "merged", by: "octo-cat" }), 2);
    const board = ticket([firstOpened, addingStart(), ending]);
    const [record] = runRecords(board.notes).filter((one) => one.runId === RUN);
    expect(endingOf(record!)).toBe("cancelled");
    expect(record!.pullOver).toEqual({ state: "merged", by: "octo-cat" });
    expect(record!.addsTo).toEqual({ url: PULL_URL, sha: SHA });

    const home = buildHome([board], new Map([["acme/site#7", pull("merged")]]), NOW);
    expect(home.tickets[0]).toMatchObject({ status: "merged" });
    expect(home.gates).toEqual([]);
    // When GitHub does not answer, the note says where it stands.
    expect(buildHome([board], new Map(), NOW).tickets[0]).toMatchObject({ status: "merged" });
    const closed = ticket([firstOpened, addingStart(), note(say.pullOverComment(RUN, { url: PULL_URL, state: "closed", by: null }), 2)]);
    expect(buildHome([closed], new Map(), NOW).tickets[0]).toMatchObject({ status: "cancelled" });

    const runs = runsOf(notesOf(board), board.title, NOW);
    expect(runs[0]).toMatchObject({ runId: RUN, outcome: "stopped", why: "Its pull request was merged on GitHub by octo-cat, so the run stopped by itself." });
  });
});

describe("the start note of a run that adds to a pull request", () => {
  it("names the pull request and the commit its branch was at", async () => {
    const made = setup({ branchExists: true, pulls: { 7: pull("open") } });
    made.comments.push(firstOpened.body);
    const outcome = (await handle(startJob(), made.deps)) as StartOutcome;
    expect(outcome.outcome).toBe("started");
    expect(made.comments.at(-1)).toContain(`- Adds to: ${PULL_URL} at \`${SHA}\``);
    expect(say.addsToIn(made.comments.at(-1)!)).toEqual({ url: PULL_URL, sha: SHA });
  });
});

const runOf = (deliveryId: string) => createHash("sha256").update(`${deliveryId}\n${ISSUE_ID}`).digest("hex").slice(0, 12);
const startJob = (deliveryId = "delivery-1"): StartJob => ({
  kind: "start",
  candidate: { issueId: ISSUE_ID, action: "update", previousLabelIds: ["label-bug"] },
  deliveryId,
  baseUrl: BASE,
  receivedAt: NOW,
});
const branchOf = (launch: { environment: Record<string, string> }) =>
  (verifyRunToken(launch.environment.AUTOPILOT_RUN_TOKEN!, RUN_KEY, NOW / 1000) as CodeClaims).branch;

describe("a ticket sent again after its pull request was merged", () => {
  it("starts from the default branch on a new branch, and opens a pull request of its own", async () => {
    const made = setup({ branches: [`site:${BRANCH}`], pulls: { 7: pull("merged") } });
    made.comments.push(addingStart("aaaaaaaaaaaa", null).body, firstOpened.body);
    const outcome = (await handle(startJob(), made.deps)) as StartOutcome;
    expect(outcome).toMatchObject({ outcome: "started", runId: runOf("delivery-1") });
    expect(branchOf(made.launches[0]!)).toBe(`${BRANCH}-2`);
    const token = verifyRunToken(made.launches[0]!.environment.AUTOPILOT_RUN_TOKEN!, RUN_KEY, NOW / 1000) as CodeClaims;
    // A new run, not one that adds to the merged pull request.
    expect(token).not.toHaveProperty("continues");
    expect(made.comments.at(-1)).toContain(`- Branch: \`${BRANCH}-2\``);
    expect(made.comments.at(-1)).not.toContain("- Adds to:");
    // Its pull request's notes, and the next request, carry on from the new branch.
    expect(ticketBranch(made.comments, REPO, "ENG-42", BRANCH)).toBe(`${BRANCH}-2`);
  });

  it("does the same after a pull request closed without merging, and skips a name that is taken", async () => {
    const made = setup({
      branches: [`site:${BRANCH}`, `site:${BRANCH}-2`],
      pulls: { 7: pull("closed") },
    });
    made.comments.push(firstOpened.body);
    await handle(startJob(), made.deps);
    expect(branchOf(made.launches[0]!)).toBe(`${BRANCH}-3`);
  });

  it("adds to the new branch's pull request while that is open", async () => {
    const second = `${BRANCH}-2`;
    const made = setup({
      branches: [`site:${BRANCH}`, `site:${second}`],
      pulls: {
        7: pull("merged"),
        8: pull("open", { number: 8, url: `https://github.com/${REPO}/pull/8`, head: { ref: second, repo: REPO, sha: SHA } }),
      },
    });
    made.comments.push(
      firstOpened.body,
      say.startedComment({ repo: REPO, branch: second, runId: "bbbbbbbbbbbb", taskId: TASK }),
      say.resultComment(claims({ runId: "bbbbbbbbbbbb", branch: second }), {
        status: "pr_opened",
        summary: "Made it again.",
        prUrl: `https://github.com/${REPO}/pull/8`,
        prNumber: 8,
      }),
    );
    await handle(startJob(), made.deps);
    const token = verifyRunToken(made.launches[0]!.environment.AUTOPILOT_RUN_TOKEN!, RUN_KEY, NOW / 1000) as CodeClaims;
    expect(token).toMatchObject({ branch: second, continues: 8 });
  });

  it("starts afresh on a new branch past one a run left with no pull request and no saved work", async () => {
    const made = setup({ branches: [`site:${BRANCH}`] });
    await handle(startJob(), made.deps);
    expect(branchOf(made.launches[0]!)).toBe(`${BRANCH}-2`);
  });

  it("builds on a branch that holds saved work, as before", async () => {
    const made = setup({ branches: [`site:${BRANCH}`] });
    const paused: RunResult = { status: "blocked", summary: "Claude Code needs answers before it can go on.", details: ["Which?"], saved: SHA };
    made.comments.push(
      say.startedComment({ repo: REPO, branch: BRANCH, runId: "aaaaaaaaaaaa", taskId: TASK }),
      say.resultComment(claims({ runId: "aaaaaaaaaaaa" }), paused),
    );
    await handle(startJob(), made.deps);
    const token = verifyRunToken(made.launches[0]!.environment.AUTOPILOT_RUN_TOKEN!, RUN_KEY, NOW / 1000) as CodeClaims;
    expect(token).toMatchObject({ branch: BRANCH, saved: SHA });
  });

  it("does not start while the branch has an open pull request it may not add to", async () => {
    const made = setup({ branches: [`site:${BRANCH}`], pulls: { 9: pull("open", { number: 9, author: "someone" }) } });
    expect(await handle(startJob(), made.deps)).toEqual({ outcome: "rejected", reason: "the branch exists" });
    expect(made.comments.at(-1)).toContain("with an open pull request Autopilot cannot add to");
  });
});

describe("a ticket's later rounds, wherever a branch is read", () => {
  it("are fixed by the conflict fixer as Autopilot's own", () => {
    const pull = { state: "open" as const, draft: false, author: { login: "autopilot", bot: true }, headSha: SHA, url: "https://github.com/acme/site/pull/8" };
    expect(fixBlock({ ...pull, branch: `${BRANCH}-2` }, appOnly("autopilot"))).toBeNull();
    expect(fixBlock({ ...pull, branch: "feature/by-hand" }, appOnly("autopilot"))).toBe(
      "Its branch is not one of Autopilot's: fix its conflicts on GitHub.",
    );
  });

  it("lead a merge to their ticket", async () => {
    // The ticket is not one Linear has: the gate names it, so it read the ticket from the branch.
    const made = setup();
    made.deps.ui.development = { linear: async () => ({ feature: async () => null }) } as unknown as Deps["ui"]["development"];
    const target = (await import("@autopilot/core")).repositories().find((one) => one.name === "site")!;
    const gate = await singleMergeGate(made.deps, { branch: `${BRANCH}-2`, title: "Replace" }, target, 8);
    expect(gate.block).toBe("ENG-42 is not one of Autopilot's tickets in Linear: merge it on GitHub.");
  });
});

describe("Home's list order", () => {
  it("is newest first, and by key for tickets changed at the same moment, whatever order Linear lists them in", () => {
    const one = (key: string, hour: number) =>
      ticket([], { id: `id-${key}`, identifier: key, url: `https://linear.app/acme/issue/${key}/a-ticket`, updatedAt: at(hour) });
    const issues = [one("ENG-9", 1), one("ENG-10", 1), one("ENG-2", 2)];
    const order = (list: readonly BoardIssue[]) => buildHome(list, new Map(), NOW).tickets.map((row) => row.key);
    expect(order(issues)).toEqual(order([...issues].reverse()));
    expect(order(issues).filter((key) => key !== "ENG-2")).toEqual(["ENG-9", "ENG-10"]);
  });
});
