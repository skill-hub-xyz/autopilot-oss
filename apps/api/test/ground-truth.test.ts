import { describe, expect, it } from "vitest";
import type { RunClaims, RunResult } from "@autopilot/core";
import type { PullState } from "@autopilot/connectors/github";
import type { BoardIssue, BoardNote } from "@autopilot/connectors/linear";
import { buildHome, pullsToAsk, type PullAsk } from "../src/home";
import * as say from "../src/messages";
import { stopNote } from "../src/web/runs/notes";

/**
 * What a ticket shows when GitHub or Linear say something Autopilot's own notes do not: a pull
 * request merged or closed outside Autopilot, one a person opened for the ticket, a ticket
 * closed by hand, a run stopped or lost while its pull request lives on. GitHub's word on a
 * pull request and Linear's on a ticket win; the run's own word is a detail.
 *
 * The first block is ENG-634 as it was on 2026-12-11: its real notes, in their order and at
 * their times, and what GitHub and Linear said.
 */

const BACKEND = "acme/api";
const WEB = "acme/site";
const pullUrl = (repo: string, number: number) => `https://github.com/${repo}/pull/${number}`;
const TASK = "9972ab9d639f4d88840e6cdd97d0474b";
const askOf = (repo: string, number: number): PullAsk => {
  const [owner = "", name = ""] = repo.split("/");
  return { owner, name, number, url: pullUrl(repo, number) };
};

let count = 0;
const note = (body: string, at: string): BoardNote => ({ id: `note-${++count}`, body, createdAt: at });

const claimsFor = (key: string, branch: string, repo = BACKEND) =>
  (runId: string): RunClaims => ({ v: 1, runId, issueId: `issue-${key}`, issueKey: key, repo, branch, exp: 1_900_000_000 });

const pull = (repo: string, number: number, state: PullState["state"], endedAt: string | null = null, mergedBy: string | null = null): PullState => ({
  number,
  url: pullUrl(repo, number),
  state,
  endedAt,
  mergedBy,
});
const pullsOf = (...states: [string, PullState | null, number?][]) =>
  new Map<string, PullState | null>(states.map(([repo, state, number]) => [`${repo}#${state?.number ?? number}`.toLowerCase(), state]));

/** Home for one ticket: its row, its card, the run Home shows as going. */
function one(
  issue: BoardIssue,
  pulls: Map<string, PullState | null>,
  nowIso: string,
  options: { live?: readonly string[] | null; found?: PullAsk[] } = {},
) {
  const home = buildHome(
    [issue],
    pulls,
    Date.parse(nowIso),
    undefined,
    options.live === undefined || options.live === null ? null : new Set(options.live),
    options.found ? new Map([[issue.identifier, options.found]]) : undefined,
  );
  return { row: home.tickets[0]!, gate: home.gates[0], inFlight: home.inFlight, home };
}

// --- ENG-634 --------------------------------------------------------------------------------

const BRANCH_634 = "autopilot/eng-634-every-writer-saves-a-sales-lead-through";
const claims634 = claimsFor("ENG-634", BRANCH_634);
const FIRST = "a1a1a1a1a1a1";
const SECOND = "b2b2b2b2b2b2";
const THIRD = "c3c3c3c3c3c3";
/** The run started by "Changes requested: work on the merge conflict and fix it." */
const FOURTH = "5f002803be2a";
const started634 = (runId: string, at: string) =>
  note(say.startedComment({ repo: BACKEND, branch: BRANCH_634, runId, taskId: TASK }), at);
const ended634 = (runId: string, result: RunResult, at: string) => note(say.resultComment(claims634(runId), result), at);

/** Its notes up to the pull request, as Autopilot wrote them between 06:10Z and 22:29Z. */
const UP_TO_PULL = (): BoardNote[] => [
  started634(FIRST, "2026-12-11T06:10:52.000Z"),
  ended634(FIRST, { status: "blocked", summary: "The Write tool was denied." }, "2026-12-11T06:21:00.000Z"),
  started634(SECOND, "2026-12-11T06:23:44.000Z"),
  ended634(SECOND, { status: "blocked", summary: "The Write tool was denied." }, "2026-12-11T06:48:21.000Z"),
  started634(THIRD, "2026-12-11T20:12:50.000Z"),
  ended634(
    THIRD,
    { status: "pr_opened", summary: "ENG-634 is implemented.", prUrl: pullUrl(BACKEND, 120), prNumber: 120 },
    "2026-12-11T22:29:49.427Z",
  ),
];
/** 22:42:58Z: the run that was to fix the merge conflict starts. */
const CHANGES_RUN = () => [...UP_TO_PULL(), started634(FOURTH, "2026-12-11T22:42:58.812Z")];
/** 23:10:30Z: Stop run from the web app, then the worker's own last word a second later. */
const STOPPED = () => [
  ...CHANGES_RUN(),
  note(stopNote(FOURTH, "monalisa"), "2026-12-11T23:10:30.220Z"),
  ended634(FOURTH, { status: "blocked", summary: "Claude Code ended without a result (exit 143).", stopped: true }, "2026-12-11T23:10:31.243Z"),
];

const ski634 = (notes: BoardNote[], change: Partial<BoardIssue> = {}): BoardIssue => ({
  id: "issue-ENG-634",
  identifier: "ENG-634",
  title: "[BE] Every writer saves a sales lead through one path: no duplicates, people linked by email, do-not-contact final",
  url: "https://linear.app/acme/issue/ENG-634/every-writer-saves-a-sales-lead-through-one-path",
  updatedAt: "2026-12-11T22:42:58.900Z",
  stateType: "started",
  notes,
  ...change,
});
/** 23:09:55Z: Linear's GitHub integration moves the ticket to Done, two seconds after the merge. */
const DONE_634 = { stateType: "completed", updatedAt: "2026-12-11T23:09:55.603Z" };

const OPEN_120 = pullsOf([BACKEND, pull(BACKEND, 120, "open")]);
/** 23:09:53Z: merged on GitHub by a person, with their own commit on the branch. */
const MERGED_120 = pullsOf([BACKEND, pull(BACKEND, 120, "merged", "2026-12-11T23:09:53Z", "monalisa")]);

describe("ENG-634: its pull request was merged on GitHub while a later run was on it", () => {
  it("is merged, with its pull request, once that run was stopped: not 'No pull request' and 'Cancelled'", () => {
    const { row, gate, inFlight, home } = one(ski634(STOPPED(), DONE_634), MERGED_120, "2026-12-11T23:11:00Z", { live: [] });
    expect(row).toMatchObject({ key: "ENG-634", status: "merged", repo: "backend", actor: "person" });
    expect(row.pull).toEqual({ repo: BACKEND, number: 120, url: pullUrl(BACKEND, 120), state: "merged" });
    expect(row.parts).toEqual([{ repo: "backend", pull: { repo: BACKEND, number: 120, url: pullUrl(BACKEND, 120), state: "merged" } }]);
    expect(gate).toBeUndefined();
    expect(inFlight).toEqual([]);
    // GitHub is asked about #120 although the note that opened it is no longer the last.
    expect(pullsToAsk([ski634(STOPPED())]).map((ask) => ask.url)).toEqual([pullUrl(BACKEND, 120)]);
    // And Home says who merged it.
    expect(home.activity.find((event) => event.text === "Merged the pull request for ENG-634")).toMatchObject({
      who: "monalisa",
      at: "2026-12-11T23:09:53Z",
    });
  });

  it("is merged even while Linear has not caught up", () => {
    const { row, gate } = one(ski634(STOPPED()), MERGED_120, "2026-12-11T23:11:00Z", { live: [] });
    expect(row).toMatchObject({ status: "merged", updatedAt: "2026-12-11T23:09:53Z" });
    expect(row.parts?.[0]?.pull?.state).toBe("merged");
    expect(gate).toBeUndefined();
  });

  it("keeps its pull request while the run that was asked to change it works", () => {
    // 22:50Z: before this fix the ticket had no pull request from 22:42:58Z on.
    const { row, gate, inFlight } = one(ski634(CHANGES_RUN()), OPEN_120, "2026-12-11T22:50:00Z", { live: [FOURTH] });
    expect(row).toMatchObject({ status: "agent_working", repo: "backend" });
    expect(row.parts).toEqual([{ repo: "backend", pull: { repo: BACKEND, number: 120, url: pullUrl(BACKEND, 120), state: "open" } }]);
    expect(gate).toBeUndefined();
    expect(inFlight.map((run) => run.runId)).toEqual([FOURTH]);
  });

  it("shows the run still going beside the merged pull request, until the run ends", () => {
    // 23:10:10Z: merged, Done in Linear, and the run not stopped yet.
    const { row, inFlight } = one(ski634(CHANGES_RUN(), DONE_634), MERGED_120, "2026-12-11T23:10:10Z", { live: [FOURTH] });
    expect(row.status).toBe("agent_working");
    expect(row.parts?.[0]?.pull).toMatchObject({ number: 120, state: "merged" });
    expect(inFlight.map((run) => run.runId)).toEqual([FOURTH]);
  });
});

// --- ENG-636 --------------------------------------------------------------------------------

/**
 * ENG-636 on the same day: three runs, the last opened #121 at 23:37Z, and a person merged it on
 * GitHub at 23:50Z. Its last note is the one that opened the pull request.
 */
const BRANCH_636 = "autopilot/eng-636-sales-rep-can-record-what-they-did-with";
const claims636 = claimsFor("ENG-636", BRANCH_636);
const ASKED = "7e7304d989bb";
const WAITED = "2daa4ce8aa58";
const OPENED = "005f9ad1176f";
const NOTES_636 = (): BoardNote[] => [
  note(say.startedComment({ repo: BACKEND, branch: BRANCH_636, runId: ASKED, taskId: TASK }), "2026-12-11T06:49:00.649Z"),
  note(
    say.resultComment(claims636(ASKED), {
      status: "blocked",
      summary: "Claude Code needs answers before it can do this ticket.",
      details: ["Two tickets this one builds on are not in main yet. How should I proceed?"],
      paused: true,
    }),
    "2026-12-11T08:52:55.876Z",
  ),
  note(say.startedComment({ repo: BACKEND, branch: BRANCH_636, runId: WAITED, taskId: TASK, resumes: ASKED }), "2026-12-11T20:25:09.331Z"),
  note(
    say.resultComment(claims636(WAITED), { status: "blocked", summary: "Nothing was changed, as you asked: this ticket waits for another." }),
    "2026-12-11T20:27:30.237Z",
  ),
  note(say.startedComment({ repo: BACKEND, branch: BRANCH_636, runId: OPENED, taskId: TASK }), "2026-12-11T22:11:35.360Z"),
  note(
    say.resultComment(claims636(OPENED), {
      status: "pr_opened",
      summary: "Sales rep can now record what they did with a contact.",
      prUrl: pullUrl(BACKEND, 121),
      prNumber: 121,
    }),
    "2026-12-11T23:37:17.835Z",
  ),
];
const ski636 = (change: Partial<BoardIssue> = {}): BoardIssue => ({
  id: "issue-ENG-636",
  identifier: "ENG-636",
  title: "[BE] Sales rep can record what they did with a contact: a try, how it went, a follow-up date",
  url: "https://linear.app/acme/issue/ENG-636/sales-rep-can-record-what-they-did-with-a-contact",
  updatedAt: "2026-12-11T23:37:17.900Z",
  stateType: "started",
  notes: NOTES_636(),
  ...change,
});

describe("ENG-636: its pull request was opened by its last run, then merged on GitHub", () => {
  it("waits on its pull request while GitHub has it open", () => {
    const { row, gate } = one(ski636(), pullsOf([BACKEND, pull(BACKEND, 121, "open")]), "2026-12-11T23:40:00Z", { live: [] });
    expect(row).toMatchObject({ key: "ENG-636", status: "needs_you", repo: "backend" });
    expect(row.parts).toEqual([{ repo: "backend", pull: { repo: BACKEND, number: 121, url: pullUrl(BACKEND, 121), state: "open" } }]);
    expect(gate).toMatchObject({ kind: "ready_to_merge", detail: "Pull request #121 in api is open." });
  });

  it("is merged once GitHub says so, and Linear has it as done", () => {
    const merged = pullsOf([BACKEND, pull(BACKEND, 121, "merged", "2026-12-11T23:50:19Z", "monalisa")]);
    const done = { stateType: "completed", updatedAt: "2026-12-11T23:50:20.229Z" };
    for (const issue of [ski636(), ski636(done)]) {
      const { row, gate, home } = one(issue, merged, "2026-12-11T23:56:00Z", { live: [] });
      expect(row).toMatchObject({ status: "merged", actor: "person", updatedAt: "2026-12-11T23:50:19Z" });
      expect(row.parts).toEqual([{ repo: "backend", pull: { repo: BACKEND, number: 121, url: pullUrl(BACKEND, 121), state: "merged" } }]);
      expect(gate).toBeUndefined();
      expect(home.activity.find((event) => event.text === "Merged the pull request for ENG-636")).toMatchObject({ who: "monalisa" });
    }
  });

  it("would have stayed merged had a run been on it at the merge, as ENG-634's was", () => {
    // The same ticket with changes asked for at 23:45Z, and that run stopped after the merge.
    const LATE = "dddddddddddd";
    const notes = [
      ...NOTES_636(),
      note(say.startedComment({ repo: BACKEND, branch: BRANCH_636, runId: LATE, taskId: TASK }), "2026-12-11T23:45:00.000Z"),
      note(stopNote(LATE, "monalisa"), "2026-12-11T23:52:00.000Z"),
      note(
        say.resultComment(claims636(LATE), { status: "blocked", summary: "Claude Code ended without a result (exit 143).", stopped: true }),
        "2026-12-11T23:52:01.000Z",
      ),
    ];
    const merged = pullsOf([BACKEND, pull(BACKEND, 121, "merged", "2026-12-11T23:50:19Z", "monalisa")]);
    const { row, gate } = one(ski636({ notes, stateType: "completed" }), merged, "2026-12-11T23:56:00Z", { live: [] });
    expect(row.status).toBe("merged");
    expect(row.parts?.[0]?.pull).toMatchObject({ number: 121, state: "merged" });
    expect(gate).toBeUndefined();
  });
});

// --- Each case, on a ticket of the same shape -----------------------------------------------

const claims = claimsFor("ENG-700", "autopilot/eng-700-x");
const T = (hhmm: string) => `2026-12-11T${hhmm}:00.000Z`;
const RUN_A = "aaaaaaaaaaaa";
const RUN_B = "bbbbbbbbbbbb";
const startedAt = (runId: string, at: string) =>
  note(say.startedComment({ repo: BACKEND, branch: "autopilot/eng-700-x", runId, taskId: TASK }), at);
const endedAt = (runId: string, result: RunResult, at: string) => note(say.resultComment(claims(runId), result), at);
const openedAt = (runId: string, number: number, at: string) =>
  endedAt(runId, { status: "pr_opened", summary: "Done.", prUrl: pullUrl(BACKEND, number), prNumber: number }, at);
const quietAt = (runId: string, at: string) =>
  note(say.workerWentQuietComment(runId, { lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 137 }, "once_already"), at);

const ticket = (notes: BoardNote[], change: Partial<BoardIssue> = {}): BoardIssue => ({
  id: "issue-ENG-700",
  identifier: "ENG-700",
  title: "[BE] Export orders",
  url: "https://linear.app/acme/issue/ENG-700/export-sessions",
  updatedAt: T("10:00"),
  stateType: "started",
  notes,
  ...change,
});

/** A pull request from the first run at 10:30, then a second run on it from 11:00. */
const WITH_PULL = () => [startedAt(RUN_A, T("10:00")), openedAt(RUN_A, 50, T("10:30"))];
const SECOND_RUN = () => [...WITH_PULL(), startedAt(RUN_B, T("11:00"))];
/** How a second run may end without adding to the pull request. */
const ENDINGS: [string, (at: string) => BoardNote][] = [
  ["stopped by a person", (at) => endedAt(RUN_B, { status: "blocked", summary: "Cut short.", stopped: true }, at)],
  ["could not finish", (at) => endedAt(RUN_B, { status: "failed", summary: "Someone else changed the branch." }, at)],
  ["ended without pushing", (at) => endedAt(RUN_B, { status: "blocked", summary: "That pull request is no longer open." }, at)],
  [
    "stopped to ask",
    (at) =>
      endedAt(RUN_B, { status: "blocked", summary: "Claude Code needs answers before it can go on.", details: ["Which columns?"] }, at),
  ],
  ["lost its worker", (at) => quietAt(RUN_B, at)],
];
const open50 = () => pullsOf([BACKEND, pull(BACKEND, 50, "open")]);
const merged50 = (at: string) => pullsOf([BACKEND, pull(BACKEND, 50, "merged", at, "octo-cat")]);
const closed50 = (at: string) => pullsOf([BACKEND, pull(BACKEND, 50, "closed", at)]);

describe("a pull request merged outside Autopilot", () => {
  it("is merged when it was the ticket's last word", () => {
    const { row, gate } = one(ticket(WITH_PULL()), merged50("2026-12-11T10:45:00Z"), T("12:00"));
    expect(row).toMatchObject({ status: "merged", actor: "person", updatedAt: "2026-12-11T10:45:00Z" });
    expect(row.pull).toMatchObject({ number: 50, state: "merged" });
    expect(gate).toBeUndefined();
  });

  it("is merged however the run that was on it ended", () => {
    for (const [name, ending] of ENDINGS) {
      const { row, gate } = one(ticket([...SECOND_RUN(), ending(T("11:40"))]), merged50("2026-12-11T11:30:00Z"), T("12:00"), { live: [] });
      expect(row, name).toMatchObject({ status: "merged", actor: "person", updatedAt: "2026-12-11T11:30:00Z" });
      expect(row.parts, name).toEqual([{ repo: "backend", pull: { repo: BACKEND, number: 50, url: pullUrl(BACKEND, 50), state: "merged" } }]);
      // Nobody is asked anything: not to try again, and not Claude's questions.
      expect(gate, name).toBeUndefined();
    }
    // The run's worker went without a word.
    const gone = one(ticket(SECOND_RUN()), merged50("2026-12-11T11:30:00Z"), T("12:00"), { live: [] });
    expect(gone.row.status).toBe("merged");
    expect(gone.gate).toBeUndefined();
  });

  it("leaves a run that began after the merge to stand by itself: it is a new request", () => {
    // Merged at 10:45, labelled again at 11:00, and that run could not finish.
    const notes = [...SECOND_RUN(), endedAt(RUN_B, { status: "failed", summary: "Broke." }, T("11:40"))];
    const { row, gate } = one(ticket(notes), merged50("2026-12-11T10:45:00Z"), T("12:00"), { live: [] });
    expect(row.status).toBe("failed");
    expect(gate).toMatchObject({ kind: "blocked", detail: "The run could not finish." });
    // The new request has no pull request yet: the merged one was the earlier request's.
    expect(row.parts).toEqual([{ repo: "backend", pull: null }]);
    expect(row.pull).toBeNull();
    // Once Linear has the ticket as done, it is merged, with what was merged: something of it is in.
    const done = one(ticket(notes, { stateType: "completed" }), merged50("2026-12-11T10:45:00Z"), T("12:00"), { live: [] });
    expect(done.row.status).toBe("merged");
    expect(done.row.parts?.[0]?.pull).toMatchObject({ number: 50, state: "merged" });
    expect(done.gate).toBeUndefined();
  });
});

describe("a pull request closed without merging", () => {
  it("is cancelled when it was the ticket's last word, and however the run that was on it ended", () => {
    const last = one(ticket(WITH_PULL()), closed50("2026-12-11T10:45:00Z"), T("12:00"));
    expect(last.row).toMatchObject({ status: "cancelled", actor: "person" });
    expect(last.row.parts?.[0]?.pull).toMatchObject({ number: 50, state: "closed" });
    for (const [name, ending] of ENDINGS) {
      const { row, gate } = one(ticket([...SECOND_RUN(), ending(T("11:40"))]), closed50("2026-12-11T11:30:00Z"), T("12:00"), { live: [] });
      expect(row.status, name).toBe("cancelled");
      expect(row.parts?.[0]?.pull, name).toMatchObject({ number: 50, state: "closed" });
      expect(gate, name).toBeUndefined();
    }
  });

  it("shows the run that still works on it, with the pull request closed beside it", () => {
    const { row, inFlight } = one(ticket(SECOND_RUN()), closed50("2026-12-11T11:30:00Z"), T("12:00"), { live: [RUN_B] });
    expect(row.status).toBe("agent_working");
    expect(row.parts?.[0]?.pull).toMatchObject({ number: 50, state: "closed" });
    expect(inFlight.map((run) => run.runId)).toEqual([RUN_B]);
  });

  it("leaves a run that began after it was closed to stand by itself", () => {
    const notes = [...SECOND_RUN(), endedAt(RUN_B, { status: "failed", summary: "Broke." }, T("11:40"))];
    const { row, gate } = one(ticket(notes), closed50("2026-12-11T10:45:00Z"), T("12:00"), { live: [] });
    expect(row.status).toBe("failed");
    expect(gate?.detail).toBe("The run could not finish.");
    expect(row.parts).toEqual([{ repo: "backend", pull: null }]);
    // And a new pull request replaces the one that was thrown away.
    const again = one(
      ticket([...SECOND_RUN(), openedAt(RUN_B, 52, T("11:40"))]),
      pullsOf([BACKEND, pull(BACKEND, 50, "closed", "2026-12-11T10:45:00Z")], [BACKEND, pull(BACKEND, 52, "open")]),
      T("12:00"),
    );
    expect(again.row).toMatchObject({ status: "needs_you" });
    expect(again.row.pull?.number).toBe(52);
  });
});

describe("a ticket labelled again after its pull request was closed or merged: a new request", () => {
  // Closed (or merged) at 10:45, the branch deleted, and the label put on again at 11:00, as
  // Autopilot's own notes tell a person to do. That run starts afresh, with a pull request of
  // its own to come: the ticket shows the run's word, and not the pull request that is over.
  const before = (state: "closed" | "merged") => (state === "closed" ? closed50("2026-12-11T10:45:00Z") : merged50("2026-12-11T10:45:00Z"));

  it("shows the new run going, with no pull request yet", () => {
    for (const state of ["closed", "merged"] as const) {
      const { row, gate, inFlight } = one(ticket(SECOND_RUN()), before(state), T("12:00"), { live: [RUN_B] });
      expect(row, state).toMatchObject({ status: "agent_working", pull: null });
      expect(row.parts, state).toEqual([{ repo: "backend", pull: null }]);
      expect(gate, state).toBeUndefined();
      expect(inFlight.map((run) => run.runId), state).toEqual([RUN_B]);
    }
  });

  it("says how the new run ended, whichever way, and never that the ticket is cancelled or merged", () => {
    const details = [
      "The run was stopped before it finished.",
      "The run could not finish.",
      "The run ended without pushing anything. It needs your input.",
      "1 question from Claude",
      "The worker stopped without reporting a result.",
    ];
    for (const state of ["closed", "merged"] as const) {
      for (const [index, [name, ending]] of ENDINGS.entries()) {
        const { row, gate } = one(ticket([...SECOND_RUN(), ending(T("11:40"))]), before(state), T("12:00"), { live: [] });
        expect(["blocked", "failed"], `${state}, ${name}`).toContain(row.status);
        expect(gate?.detail, `${state}, ${name}`).toBe(details[index]);
        expect(row.parts, `${state}, ${name}`).toEqual([{ repo: "backend", pull: null }]);
      }
      // It found nothing to change.
      const nothing = one(
        ticket([...SECOND_RUN(), endedAt(RUN_B, { status: "no_changes", summary: "Nothing to change." }, T("11:40"))]),
        before(state),
        T("12:00"),
        { live: [] },
      );
      expect(nothing.row.status, state).toBe("blocked");
      expect(nothing.gate?.detail, state).toBe("The run finished without changing any files.");
    }
  });

  it("goes back to the pull request when a run that added nothing to an open one ends", () => {
    // Changes were asked for on the open pull request, and Claude found nothing to change.
    const notes = [...SECOND_RUN(), endedAt(RUN_B, { status: "no_changes", summary: "Nothing to change." }, T("11:40"))];
    const { row, gate } = one(ticket(notes), open50(), T("12:00"), { live: [] });
    expect(row).toMatchObject({ status: "needs_you" });
    expect(gate).toMatchObject({ kind: "ready_to_merge", detail: "Pull request #50 in api is open." });
  });

  it("shows the earlier pull request again once the ticket is over in Linear", () => {
    // The new run failed, and a person closed the ticket: what GitHub has of it is what is left.
    const notes = [...SECOND_RUN(), endedAt(RUN_B, { status: "failed", summary: "Broke." }, T("11:40"))];
    const done = one(ticket(notes, { stateType: "completed" }), before("closed"), T("12:00"), { live: [] });
    expect(done.row.status).toBe("done");
    expect(done.row.parts?.[0]?.pull).toMatchObject({ number: 50, state: "closed" });
    const dropped = one(ticket(notes, { stateType: "canceled" }), before("merged"), T("12:00"), { live: [] });
    expect(dropped.row.status).toBe("cancelled");
    expect(dropped.row.parts?.[0]?.pull).toMatchObject({ number: 50, state: "merged" });
  });
});

describe("a run stopped or lost while its pull request lives on", () => {
  it("leaves the ticket at its pull request when a person stopped the run that was to add to it", () => {
    const [, stopped] = ENDINGS[0]!;
    const { row, gate } = one(ticket([...SECOND_RUN(), stopped(T("11:40"))]), open50(), T("12:00"), { live: [] });
    expect(row).toMatchObject({ status: "needs_you", repo: "backend" });
    expect(row.pull).toMatchObject({ number: 50, state: "open" });
    expect(gate).toMatchObject({
      kind: "ready_to_merge",
      detail: "Pull request #50 in api is open. The run that was to add to it was stopped.",
      action: { label: "Review pull request", href: pullUrl(BACKEND, 50) },
    });
  });

  it("says a lost or failed run stopped, and still shows the pull request as GitHub has it", () => {
    const cases: [number, string, string][] = [
      [1, "failed", "The run could not finish."],
      [2, "blocked", "The run ended without pushing anything. It needs your input."],
      [4, "failed", "The worker stopped without reporting a result."],
    ];
    for (const [index, status, detail] of cases) {
      const [name, ending] = ENDINGS[index]!;
      const { row, gate } = one(ticket([...SECOND_RUN(), ending(T("11:40"))]), open50(), T("12:00"), { live: [] });
      expect(row.status, name).toBe(status);
      expect(gate, name).toMatchObject({ kind: "blocked", detail });
      expect(row.parts, name).toEqual([{ repo: "backend", pull: { repo: BACKEND, number: 50, url: pullUrl(BACKEND, 50), state: "open" } }]);
    }
    // A run whose worker went without a word.
    const gone = one(ticket(SECOND_RUN()), open50(), T("12:00"), { live: [] });
    expect(gone.row.status).toBe("failed");
    expect(gone.gate?.detail).toBe("The run never reported a result.");
    expect(gone.row.parts?.[0]?.pull).toMatchObject({ number: 50, state: "open" });
    // Claude's questions still wait, with the pull request beside them.
    const [, asked] = ENDINGS[3]!;
    const asking = one(ticket([...SECOND_RUN(), asked(T("11:40"))]), open50(), T("12:00"), { live: [] });
    expect(asking.gate).toMatchObject({ kind: "questions", detail: "1 question from Claude" });
    expect(asking.row.parts?.[0]?.pull).toMatchObject({ number: 50, state: "open" });
  });

  it("still says a run stopped that never had a pull request", () => {
    const { row, gate } = one(
      ticket([startedAt(RUN_A, T("10:00")), endedAt(RUN_A, { status: "blocked", summary: "Cut short.", stopped: true }, T("10:20"))]),
      new Map(),
      T("12:00"),
      { live: [] },
    );
    expect(row).toMatchObject({ status: "blocked", pull: null });
    expect(gate?.detail).toBe("The run was stopped before it finished.");
    expect(row.parts).toEqual([{ repo: "backend", pull: null }]);
  });
});

describe("a ticket closed or cancelled by hand in Linear", () => {
  it("is done when Linear has it as done and nothing of it was merged: nobody cancelled it", () => {
    const failed = [startedAt(RUN_A, T("10:00")), endedAt(RUN_A, { status: "failed", summary: "Broke." }, T("10:20"))];
    for (const notes of [[], failed]) {
      const { row, gate } = one(ticket(notes, { stateType: "completed", updatedAt: T("11:00") }), new Map(), T("12:00"), { live: [] });
      expect(row).toMatchObject({ status: "done", actor: "person", updatedAt: T("11:00"), pull: null });
      expect(gate).toBeUndefined();
    }
    // Its pull request was closed without merging, and the ticket then closed as done.
    const closed = one(ticket(WITH_PULL(), { stateType: "completed" }), closed50("2026-12-11T10:45:00Z"), T("12:00"));
    expect(closed.row.status).toBe("done");
    expect(closed.row.parts?.[0]?.pull).toMatchObject({ number: 50, state: "closed" });
  });

  it("is cancelled when Linear has it as cancelled or a duplicate, whatever its pull request or run", () => {
    for (const stateType of ["canceled", "duplicate"]) {
      const open = one(ticket(WITH_PULL(), { stateType, updatedAt: T("11:00") }), open50(), T("12:00"));
      expect(open.row, stateType).toMatchObject({ status: "cancelled", actor: "person", updatedAt: T("11:00") });
      expect(open.gate, stateType).toBeUndefined();
      // The pull request is still shown as GitHub has it: open.
      expect(open.row.parts?.[0]?.pull, stateType).toMatchObject({ number: 50, state: "open" });
      // A run that still goes on it stays on Home, to be watched or stopped.
      const going = one(ticket(SECOND_RUN(), { stateType }), open50(), T("12:00"), { live: [RUN_B] });
      expect(going.row.status, stateType).toBe("cancelled");
      expect(going.inFlight.map((run) => run.runId), stateType).toEqual([RUN_B]);
    }
  });

  it("shows a run that still goes on a ticket Linear has as done", () => {
    const { row, inFlight } = one(ticket([startedAt(RUN_A, T("10:00"))], { stateType: "completed" }), new Map(), T("12:00"), { live: [RUN_A] });
    expect(row.status).toBe("agent_working");
    expect(inFlight.map((run) => run.runId)).toEqual([RUN_A]);
  });
});

describe("a pull request a person opened for one of Autopilot's tickets", () => {
  const theirs = askOf(BACKEND, 77);
  const failed = () => [startedAt(RUN_A, T("10:00")), endedAt(RUN_A, { status: "failed", summary: "Broke." }, T("10:20"))];

  it("is shown in its repository while it is open, and makes no card of its own", () => {
    const { row, gate, home } = one(ticket(failed()), pullsOf([BACKEND, pull(BACKEND, 77, "open")]), T("12:00"), { live: [], found: [theirs] });
    // The run's own ending stands: Autopilot did not get anywhere.
    expect(row.status).toBe("failed");
    expect(gate).toMatchObject({ kind: "blocked", detail: "The run could not finish." });
    expect(home.gates).toHaveLength(1);
    expect(row.parts).toEqual([{ repo: "backend", pull: { repo: BACKEND, number: 77, url: pullUrl(BACKEND, 77), state: "open" } }]);
    // Autopilot asks GitHub only about its own: this one came from GitHub's lists.
    expect(pullsToAsk([ticket(failed())])).toEqual([]);
  });

  it("makes the ticket merged once it is merged", () => {
    const merged = pullsOf([BACKEND, pull(BACKEND, 77, "merged", "2026-12-11T11:00:00Z")]);
    const { row, gate } = one(ticket(failed()), merged, T("12:00"), { live: [], found: [theirs] });
    expect(row).toMatchObject({ status: "merged", repo: "backend", updatedAt: "2026-12-11T11:00:00Z" });
    expect(row.pull).toEqual({ repo: BACKEND, number: 77, url: pullUrl(BACKEND, 77), state: "merged" });
    expect(gate).toBeUndefined();
    // Done in Linear too: merged, with the pull request, not done-with-nothing.
    const done = one(ticket(failed(), { stateType: "completed" }), merged, T("12:00"), { live: [], found: [theirs] });
    expect(done.row.status).toBe("merged");
    expect(done.row.parts?.[0]?.pull).toMatchObject({ number: 77, state: "merged" });
    // Without it Autopilot knows of nothing merged.
    expect(one(ticket(failed(), { stateType: "completed" }), new Map(), T("12:00"), { live: [] }).row.status).toBe("done");
  });

  it("stands in for Autopilot's own once that was closed, and waits on nobody's card", () => {
    const pulls = pullsOf([BACKEND, pull(BACKEND, 50, "closed", "2026-12-11T10:45:00Z")], [BACKEND, pull(BACKEND, 77, "open")]);
    const { row, gate } = one(ticket(WITH_PULL()), pulls, T("12:00"), { found: [theirs] });
    expect(row.status).toBe("needs_you");
    expect(row.parts?.[0]?.pull).toMatchObject({ number: 77, state: "open" });
    expect(gate).toBeUndefined();
    // Without it, the ticket's work was thrown away.
    expect(one(ticket(WITH_PULL()), pulls, T("12:00")).row.status).toBe("cancelled");
  });

  it("makes the ticket merged when it was merged before Autopilot's own was opened and thrown away", () => {
    // A person's #77 went in at 09:00. Autopilot's run then opened #50, which was closed.
    const pulls = pullsOf([BACKEND, pull(BACKEND, 50, "closed", "2026-12-11T10:45:00Z")], [BACKEND, pull(BACKEND, 77, "merged", "2026-12-11T09:00:00Z")]);
    const { row, gate } = one(ticket(WITH_PULL()), pulls, T("12:00"), { found: [theirs] });
    expect(row).toMatchObject({ status: "merged", updatedAt: "2026-12-11T09:00:00Z" });
    expect(row.parts).toEqual([{ repo: "backend", pull: { repo: BACKEND, number: 77, url: pullUrl(BACKEND, 77), state: "merged" } }]);
    expect(gate).toBeUndefined();
  });

  it("never takes the place of Autopilot's own open or merged pull request", () => {
    const both = pullsOf([BACKEND, pull(BACKEND, 50, "open")], [BACKEND, pull(BACKEND, 77, "open")]);
    const open = one(ticket(WITH_PULL()), both, T("12:00"), { found: [theirs] });
    expect(open.row).toMatchObject({ status: "needs_you" });
    expect(open.row.parts?.[0]?.pull?.number).toBe(50);
    expect(open.gate).toMatchObject({ kind: "ready_to_merge", action: { href: pullUrl(BACKEND, 50) } });
    // GitHub's lists name Autopilot's own too: it is not counted twice.
    const twice = one(ticket(WITH_PULL()), open50(), T("12:00"), { found: [askOf(BACKEND, 50)] });
    expect(twice.row.parts).toHaveLength(1);
    expect(twice.gate?.detail).toBe("Pull request #50 in api is open.");
  });

  it("is left out when it is in a repository the ticket is not done in, or GitHub does not say how it stands", () => {
    const elsewhere = one(ticket(failed()), pullsOf([WEB, pull(WEB, 9, "open")]), T("12:00"), { live: [], found: [askOf(WEB, 9)] });
    expect(elsewhere.row.parts).toEqual([{ repo: "backend", pull: null }]);
    const unknown = one(ticket(failed()), new Map(), T("12:00"), { live: [], found: [theirs] });
    expect(unknown.row.parts).toEqual([{ repo: "backend", pull: null }]);
  });

  it("gives a ticket whose title names no repository the one GitHub has its pull request in", () => {
    const noPrefix = { title: "Export orders" };
    const { row } = one(ticket([], { ...noPrefix, stateType: "completed" }), pullsOf([WEB, pull(WEB, 9, "merged", "2026-12-11T11:00:00Z")]), T("12:00"), {
      found: [askOf(WEB, 9)],
    });
    expect(row).toMatchObject({ status: "merged", repo: "web" });
    expect(row.parts).toEqual([{ repo: "web", pull: { repo: WEB, number: 9, url: pullUrl(WEB, 9), state: "merged" } }]);
  });
});

describe("a planned ticket, whose parts each keep their pull request", () => {
  const PLAN_RUN = "111111111111";
  const PART_ONE = "222222222222";
  const PART_TWO = "333333333333";
  const KEY = "k".repeat(40);
  const planned = (repos: ("backend" | "web")[]) => [
    note(say.planStartedComment({ runId: PLAN_RUN, taskId: TASK, repos: [BACKEND, WEB] }), T("09:00")),
    note(
      say.planComment(
        {
          v: 1,
          issueId: "issue-ENG-700",
          runId: PLAN_RUN,
          plan: { summary: "What it needs.", parts: repos.map((repo) => ({ repo, task: `Change ${repo}.` })), outside: [] },
        },
        KEY,
      ),
      T("09:10"),
    ),
  ];
  const partStarted = (runId: string, part: number, of: number, at: string) =>
    note(say.startedComment({ repo: BACKEND, branch: "autopilot/eng-700-x", runId, taskId: TASK, part: { part, of } }), at);
  const TITLE = { title: "Export orders" };

  it("is merged when its one part's pull request was merged while a second run was on it", () => {
    const notes = [
      ...planned(["backend"]),
      partStarted(PART_ONE, 1, 1, T("09:11")),
      openedAt(PART_ONE, 50, T("09:40")),
      partStarted(PART_TWO, 1, 1, T("11:00")),
      endedAt(PART_TWO, { status: "failed", summary: "Someone else changed the branch." }, T("11:40")),
    ];
    const merged = one(ticket(notes, TITLE), merged50("2026-12-11T11:30:00Z"), T("12:00"), { live: [] });
    expect(merged.row).toMatchObject({ status: "merged", repo: "backend" });
    expect(merged.gate).toBeUndefined();
    // Still open: the run's ending stands, with the pull request beside it.
    const open = one(ticket(notes, TITLE), open50(), T("12:00"), { live: [] });
    expect(open.row.status).toBe("failed");
    expect(open.row.parts?.[0]?.pull).toMatchObject({ number: 50, state: "open" });
  });

  it("is not over while a part has no pull request, and takes a person's for that part", () => {
    const notes = [
      ...planned(["backend", "web"]),
      partStarted(PART_ONE, 1, 2, T("09:11")),
      openedAt(PART_ONE, 50, T("09:40")),
      partStarted(PART_TWO, 2, 2, T("09:41")),
      endedAt(PART_TWO, { status: "failed", summary: "Broke." }, T("10:20")),
    ];
    // Part 1 merged after part 2 began: half the plan is in, and part 2 still stopped.
    const half = one(ticket(notes, TITLE), merged50("2026-12-11T10:00:00Z"), T("12:00"), { live: [] });
    expect(half.row.status).toBe("failed");
    expect(half.gate?.detail).toBe("The run could not finish. That was part 2 of 2 of the plan.");
    expect(half.row.parts?.map((part) => [part.repo, part.pull?.state ?? null])).toEqual([
      ["backend", "merged"],
      ["web", null],
    ]);
    // A person did the web part by hand, and merged it: the feature is in.
    const pulls = merged50("2026-12-11T10:00:00Z");
    pulls.set(`${WEB}#9`.toLowerCase(), pull(WEB, 9, "merged", "2026-12-11T11:00:00Z"));
    const whole = one(ticket(notes, TITLE), pulls, T("12:00"), { live: [], found: [askOf(WEB, 9)] });
    expect(whole.row.status).toBe("merged");
    expect(whole.row.parts?.map((part) => [part.repo, part.pull?.number ?? null, part.pull?.state ?? null])).toEqual([
      ["backend", 50, "merged"],
      ["web", 9, "merged"],
    ]);
    expect(whole.gate).toBeUndefined();
  });
});
