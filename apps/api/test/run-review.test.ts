import { describe, expect, it } from "vitest";
import {
  numberFindings,
  pullReviewKey,
  settleFindings,
  signRunToken,
  signTaskToken,
  type FeatureRepoRow,
  type KeptPullReview,
  type ReviewFinding,
  type RunClaims,
} from "@autopilot/core";
import type { Deps, ObjectStorePort } from "../src/ports";
import { STAMP_KEY } from "../src/stamp";
import { REVIEW_NO_BUCKET } from "../src/tasks/run-review";
import { codexWordKey, readCodexWord } from "../src/web/development/codex-word";
import { ownPullKey } from "../src/web/development/own-pulls";
import type { DevelopmentPort } from "../src/web/development/port";
import { pullFindingsFor, withFindings } from "../src/web/development/review-findings";
import { BRANCH, ISSUE_ID, NOW, REPO, RUN_KEY, checkedKey, http, httpEvent, setup, taggedObjects } from "./world";

/**
 * POST /runs/review: a coding run keeps what became of its pull request's code review, and the
 * ticket's page reads it into each pull request's evidence.
 */

const RUN = "0123456789ab";
const SHA = "a".repeat(40);
const [OWNER, NAME] = REPO.split("/") as [string, string];
const KEY_7 = pullReviewKey({ owner: OWNER, name: NAME }, 7);

const claims = (change: Partial<RunClaims> = {}): RunClaims => ({
  v: 1,
  runId: RUN,
  issueId: ISSUE_ID,
  issueKey: "ENG-42",
  repo: REPO,
  branch: BRANCH,
  exp: NOW / 1000 + 600,
  ...change,
});
const call = (deps: Deps, body: unknown, token = signRunToken(claims(), RUN_KEY)) =>
  http(
    httpEvent("POST", "/runs/review", typeof body === "string" ? body : JSON.stringify(body), {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    }),
    deps,
  );
const bodyOf = (response: { body: string }) => JSON.parse(response.body) as unknown;

const finding = (severity: ReviewFinding["severity"], title: string, change: Partial<ReviewFinding> = {}): ReviewFinding => ({
  severity,
  dimension: "bugs",
  title,
  place: "src/orders/cancel.ts:42",
  why: "Why it matters.",
  fix: "What to change.",
  ...change,
});

/** Two reviews: three severe findings, then one fixed, one argued, one found again; and a medium one left. */
function review(change: Partial<KeptPullReview> = {}): KeptPullReview {
  const first = numberFindings([finding("high", "The refund is sent twice"), finding("critical", "The token is logged"), finding("high", "No limit on retries"), finding("medium", "A long function")], 1, 0);
  const second = numberFindings([finding("high", "No limit on retries", { same: "F3" })], 2, first.length);
  const findings = settleFindings(
    [
      { ran: true, findings: first },
      { ran: true, findings: second },
    ],
    [
      [
        { id: "F1", outcome: "fixed", reason: "" },
        { id: "F2", outcome: "argued", reason: "Only the token's last four characters are logged." },
        { id: "F3", outcome: "fixed", reason: "" },
      ],
    ],
  );
  return { v: 1, repo: REPO, pull: 7, runId: RUN, sha: SHA, at: new Date(NOW).toISOString(), by: "Codex · High effort", rubric: "ap-feature", rounds: 2, didNotRun: null, findings, ...change };
}

/** A bucket for the review, and one for the change stamp that counts its moves. */
function withBucket(deps: Deps) {
  const writes = taggedObjects();
  deps.ui.development = { writes } as unknown as DevelopmentPort;
  let moves = 0;
  const stamp: ObjectStorePort = {
    getJson: async (key) => (checkedKey(key), null),
    putJson: async (key) => {
      if (checkedKey(key) === STAMP_KEY) moves += 1;
    },
    uploadUrl: async (key) => (checkedKey(key), "https://example.test/put"),
    downloadUrl: async (key) => (checkedKey(key), "https://example.test/get"),
  };
  deps.ui.objects = stamp;
  return { saved: writes.saved, moves: () => moves };
}

describe("a coding run keeps its pull request's code review", () => {
  it("keeps it at the pull request's key, over the one before, and moves the stamp", async () => {
    const { deps } = setup();
    const { saved, moves } = withBucket(deps);
    const response = await call(deps, review());
    expect([response.statusCode, bodyOf(response)]).toEqual([200, { ok: true }]);
    expect(KEY_7).toBe(`config/skills/reviews/${OWNER}/${NAME}/7.json`);
    expect(saved.get(KEY_7)).toEqual(review());
    expect(moves()).toBe(1);

    // The next run's review takes its place.
    const next = review({ runId: "bbbbbbbbbbbb", rounds: 1, findings: [] });
    expect((await call(deps, next, signRunToken(claims({ runId: "bbbbbbbbbbbb" }), RUN_KEY))).statusCode).toBe(200);
    expect(saved.get(KEY_7)).toEqual(next);
    expect([...saved.keys()]).toEqual([KEY_7]);
  });

  it("keeps Codex's last verdict as Autopilot's own record of its word, by the API's clock; an older worker's review keeps no word", async () => {
    const { deps } = setup();
    const { saved } = withBucket(deps);
    const WORD_7 = codexWordKey({ owner: OWNER, name: NAME }, 7);
    // An older worker says no verdict: its review is kept, and no word.
    expect((await call(deps, review())).statusCode).toBe(200);
    expect(saved.get(KEY_7)).toEqual(review());
    expect(saved.has(WORD_7)).toBe(false);

    // The verdict, with a time of the worker's own an hour on: the API's time is kept.
    const said = review({ verdict: "approve", at: new Date(NOW + 3_600_000).toISOString() });
    expect((await call(deps, said)).statusCode).toBe(200);
    expect(saved.get(KEY_7)).toEqual(said);
    expect(readCodexWord(saved.get(WORD_7))).toEqual({ v: 1, repo: REPO, pull: 7, runId: RUN, by: "run", sha: SHA, verdict: "approve", at: new Date(NOW).toISOString(), replaced: [] });

    // The same word sent again later keeps the time it was first kept; a new one takes its place.
    deps.now = () => NOW + 60_000;
    expect((await call(deps, said)).statusCode).toBe(200);
    expect(readCodexWord(saved.get(WORD_7))?.at).toBe(new Date(NOW).toISOString());
    expect((await call(deps, review({ verdict: "request_changes" }))).statusCode).toBe(200);
    expect(readCodexWord(saved.get(WORD_7))).toMatchObject({ verdict: "request_changes", at: new Date(NOW + 60_000).toISOString() });
    // A verdict it does not know is refused.
    expect((await call(deps, { ...review(), verdict: "maybe" })).statusCode).toBe(400);
  });

  it("refuses a review of a pull request Autopilot opened for another ticket, and keeps one of its own ticket's or of none", async () => {
    const { deps } = setup();
    const { saved } = withBucket(deps);
    const WORD_7 = codexWordKey({ owner: OWNER, name: NAME }, 7);
    const opened = (ticket: string) => saved.set(ownPullKey(OWNER, NAME, 7)!, { v: 1, repo: REPO, number: 7, ticket, run: "eeeeeeeeeeee", as: { app: true, why: "no person" }, at: NOW });
    // #7 was opened for ENG-77: this run is ENG-42's, and opened no pull request it adds to.
    opened("ENG-77");
    const refused = await call(deps, review({ verdict: "approve" }));
    expect([refused.statusCode, bodyOf(refused)]).toEqual([403, { error: "this pull request is another ticket's" }]);
    expect(saved.has(KEY_7)).toBe(false);
    expect(saved.has(WORD_7)).toBe(false);
    expect(deps.recent.list().map((each) => each.outcome).join("\n")).toContain("handed in a review of acme/site#7, ENG-77's pull request: refused");
    // Opened for this run's own ticket: kept, with its word.
    const mine = setup();
    const ours = withBucket(mine.deps);
    ours.saved.set(ownPullKey(OWNER, NAME, 7)!, { v: 1, repo: REPO, number: 7, ticket: "ENG-42", run: "eeeeeeeeeeee", as: { app: true, why: "no person" }, at: NOW });
    expect((await call(mine.deps, review({ verdict: "approve" }))).statusCode).toBe(200);
    expect(readCodexWord(ours.saved.get(WORD_7))).toMatchObject({ by: "run", runId: RUN });
  });

  it("cleans what agents wrote of anything shaped like a credential", async () => {
    const { deps } = setup();
    const { saved } = withBucket(deps);
    const token = `ghp_${"a".repeat(36)}`;
    const base = review();
    const leaky = review({
      findings: base.findings.map((each, i) => (i === 0 ? { ...each, title: `Token ${token} in a log`, why: `It prints ${token}.` } : each)),
    });
    expect((await call(deps, leaky)).statusCode).toBe(200);
    const kept = saved.get(KEY_7) as KeptPullReview;
    expect(JSON.stringify(kept)).not.toContain(token);
    expect(kept.findings[0]!.title).toContain("[redacted]");
  });

  it("refuses another repository, another run, another pull request, a body it cannot read, and anyone but a coding run", async () => {
    const { deps } = setup();
    const { saved, moves } = withBucket(deps);
    const refused = async (body: unknown, token?: string) => {
      const response = await call(deps, body, token);
      return [response.statusCode, (bodyOf(response) as { error: string }).error];
    };
    expect(await refused(review({ repo: "someone/else" }))).toEqual([403, "this run works in another repository"]);
    expect(await refused(review({ runId: "cccccccccccc" }))).toEqual([403, "this review is another run's"]);
    expect(await refused(review({ pull: 8 }), signRunToken(claims({ continues: 7 }), RUN_KEY))).toEqual([403, "this run adds to another pull request"]);
    expect(await refused({ ...review(), v: 2 })).toEqual([400, "the review cannot be read"]);
    expect(await refused({ ...review(), findings: [{ id: "F1" }] })).toEqual([400, "the review cannot be read"]);
    expect(await refused("not json")).toEqual([400, "the body is not JSON"]);
    // Case does not make another repository.
    expect((await call(deps, review({ repo: REPO.toUpperCase() }))).statusCode).toBe(200);
    saved.clear();

    const plan = signRunToken({ v: 1, kind: "plan", runId: RUN, issueId: ISSUE_ID, issueKey: "ENG-42", exp: NOW / 1000 + 600 }, RUN_KEY);
    const task = signTaskToken({ v: 1, kind: "draft", runId: RUN, repos: [REPO], exp: NOW / 1000 + 600 }, RUN_KEY);
    expect(await refused(review(), plan)).toEqual([403, "only a coding run reviews its pull request"]);
    expect(await refused(review(), task)).toEqual([403, "only a coding run reviews its pull request"]);
    expect((await http(httpEvent("POST", "/runs/review", JSON.stringify(review())), deps)).statusCode).toBe(401);
    expect(saved.size).toBe(0);
    expect(moves()).toBe(1);
  });

  it("says when there is nowhere to keep it, and asks the worker to try again when the bucket fails", async () => {
    const { deps } = setup();
    deps.ui.development = { writes: null } as unknown as DevelopmentPort;
    const none = await call(deps, review());
    expect([none.statusCode, bodyOf(none)]).toEqual([409, { error: REVIEW_NO_BUCKET }]);
    deps.ui.development = {
      writes: {
        getJsonTagged: async (key: string) => (checkedKey(key), null),
        putJsonIf: async () => {
          throw new Error("S3 is down");
        },
      },
    } as unknown as DevelopmentPort;
    const down = await call(deps, review());
    expect([down.statusCode, bodyOf(down)]).toEqual([502, { error: "the code review could not be kept" }]);
  });
});

describe("the ticket page's code review", () => {
  const row = (number: number | null): FeatureRepoRow =>
    ({
      repo: "web",
      pull: number === null ? null : { repo: REPO, number },
      evidence: number === null ? null : { checksStale: false, summary: null, ran: null, checks: [], screens: [], codex: null, notDone: [] },
    }) as unknown as FeatureRepoRow;

  it("reads what a run kept into the pull request's evidence, and leaves it out where none was kept", async () => {
    const { deps } = setup();
    withBucket(deps);
    expect((await call(deps, review())).statusCode).toBe(200);
    const rows = await withFindings(deps, [row(7), row(8), row(null)], async (made) => made);
    expect(rows[0]!.evidence!.findings).toEqual({
      by: "Codex · High effort",
      rubric: "ap-feature",
      rounds: 2,
      didNotRun: null,
      findings: [
        { id: "F1", severity: "high", dimension: "bugs", title: "The refund is sent twice", place: "src/orders/cancel.ts:42", outcome: "fixed" },
        {
          id: "F2",
          severity: "critical",
          dimension: "bugs",
          title: "The token is logged",
          place: "src/orders/cancel.ts:42",
          outcome: "argued",
          reason: "Only the token's last four characters are logged.",
        },
        {
          id: "F3",
          severity: "high",
          dimension: "bugs",
          title: "No limit on retries",
          place: "src/orders/cancel.ts:42",
          outcome: "left",
          reason: "The review found it again after the author answered it.",
        },
        { id: "F4", severity: "medium", dimension: "bugs", title: "A long function", place: "src/orders/cancel.ts:42", outcome: "left" },
      ],
      open: 1,
      at: new Date(NOW).toISOString(),
      sha: SHA,
      // The run whose review it is: the page names it when it sends findings back.
      review: RUN,
      // What each open finding takes in a request for changes: the page fits them before the press.
      sizes: { F3: expect.any(Number), F4: expect.any(Number) },
    });
    expect(rows[1]!.evidence).not.toHaveProperty("findings");
    expect(rows[2]!.evidence).toBeNull();
  });

  it("is none when the kept review cannot be read, is another pull request's, or the bucket fails", async () => {
    const { deps } = setup();
    const { saved } = withBucket(deps);
    saved.set(KEY_7, { ...review(), sha: "nope" });
    expect(await pullFindingsFor(deps, REPO, 7)).toBeNull();
    saved.set(KEY_7, review({ pull: 9 }));
    expect(await pullFindingsFor(deps, REPO, 7)).toBeNull();
    deps.ui.development = {
      writes: {
        getJsonTagged: async () => {
          throw new Error("S3 is down");
        },
      },
    } as unknown as DevelopmentPort;
    const rows = await withFindings(deps, [row(7)], async (made) => made);
    expect(rows[0]!.evidence).not.toHaveProperty("findings");
  });
});
