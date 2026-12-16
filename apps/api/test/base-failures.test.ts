import { describe, expect, it } from "vitest";
import { BASE_RECORD_LIMITS, signRunToken, signTaskToken, type RunClaims } from "@autopilot/core";
import { baseFailuresKey } from "../src/base-failures";
import { resultComment } from "../src/messages";
import type { Deps, ObjectStorePort } from "../src/ports";
import { BRANCH, ISSUE_ID, NOW, REPO, RUN_KEY, checkedKey, http, httpEvent, setup, taggedObjects } from "./world";

/**
 * POST /runs/base-failures: what a repository's tests did on one base commit, kept so the next
 * run on that commit need not run them there again (core's base-failures.ts).
 */

const RUN = "0123456789ab";
const COMMIT = "a".repeat(40);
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
  http(httpEvent("POST", "/runs/base-failures", JSON.stringify(body), { authorization: `Bearer ${token}`, "content-type": "application/json" }), deps);
const bodyOf = <T>(response: { body: string }) => JSON.parse(response.body) as T;

function bucket(deps: Deps): Map<string, unknown> {
  const kept = new Map<string, unknown>();
  const objects: ObjectStorePort = {
    getJson: async (key) => structuredClone(kept.get(checkedKey(key)) ?? null),
    putJson: async (key, value) => {
      kept.set(checkedKey(key), structuredClone(value));
    },
    uploadUrl: async (key) => (checkedKey(key), "https://example.test/put"),
    downloadUrl: async (key) => (checkedKey(key), "https://example.test/get"),
  };
  deps.ui.objects = objects;
  // The same bucket, as its conditional writes see it.
  deps.ui.ops = { ...deps.ui.ops, writes: taggedObjects(kept) };
  return kept;
}

const unit = (name: string, failed: string[], checked: string[] | null = null) => ({ unit: name, whole: false, failed, checked });

describe("what a repository's tests did on a base commit", () => {
  it("is nothing until a run keeps it, then what runs kept, for that repository and commit alone", async () => {
    const { deps } = setup();
    const kept = bucket(deps);
    expect(bodyOf(await call(deps, { commit: COMMIT }))).toEqual({ units: null });

    const first = await call(deps, { commit: COMMIT, units: [unit("src/a.test.js", ["a fails"]), unit("src/b.test.js", [])] });
    expect(first.statusCode).toBe(200);
    // Another run adds what it ran, and a unit it ran again takes the place of what was kept for it.
    const other = signRunToken(claims({ runId: "bbbbbbbbbbbb" }), RUN_KEY);
    await call(deps, { commit: COMMIT, units: [unit("src/b.test.js", ["b fails"]), unit("pkg/c", ["TestC"], ["TestC", "TestD"])] }, other);
    expect(bodyOf(await call(deps, { commit: COMMIT }))).toEqual({
      units: [unit("src/a.test.js", ["a fails"]), unit("src/b.test.js", ["b fails"]), unit("pkg/c", ["TestC"], ["TestC", "TestD"])],
    });
    expect(kept.get(baseFailuresKey(REPO, COMMIT))).toMatchObject({ v: 1, repo: REPO, commit: COMMIT, by: [RUN, "bbbbbbbbbbbb"] });

    // Another commit has nothing; the repository is always the token's, whatever the body says.
    expect(bodyOf(await call(deps, { commit: "b".repeat(40) }))).toEqual({ units: null });
    await call(deps, { commit: COMMIT, repo: "someone/else", units: [unit("x.test.js", ["x"])] });
    expect([...kept.keys()]).toEqual([baseFailuresKey(REPO, COMMIT)]);
    expect(baseFailuresKey(REPO, COMMIT)).toBe(`transcripts/base-failures/${REPO}/${COMMIT}.json`);
    // A record kept under the key for another repository or commit is not taken.
    kept.set(baseFailuresKey(REPO, "c".repeat(40)), { v: 1, repo: REPO, commit: COMMIT, units: [unit("z", ["z"])], by: [] });
    expect(bodyOf(await call(deps, { commit: "c".repeat(40) }))).toEqual({ units: null });
  });

  it("keeps both runs' units when two write at once, and never fails a run that still loses", async () => {
    const { deps } = setup();
    const kept = bucket(deps);
    // Both runs read the record before either writes.
    const writes = deps.ui.ops.writes!;
    const read = writes.getJsonTagged.bind(writes);
    const plain = deps.ui.objects!.getJson.bind(deps.ui.objects);
    let waiting: (() => void)[] = [];
    const together = async () => {
      if (waiting.length === 0) await new Promise<void>((go) => waiting.push(go));
      else {
        for (const go of waiting) go();
        waiting = [];
      }
    };
    let reads = 0;
    writes.getJsonTagged = async (key, options) => {
      const got = await read(key, options);
      if (++reads <= 2) await together();
      return got;
    };
    deps.ui.objects!.getJson = async (key) => {
      const got = await plain(key);
      if (++reads <= 2) await together();
      return got;
    };
    const other = signRunToken(claims({ runId: "bbbbbbbbbbbb" }), RUN_KEY);
    const answers = await Promise.all([
      call(deps, { commit: COMMIT, units: [unit("src/a.test.js", ["a fails"])] }),
      call(deps, { commit: COMMIT, units: [unit("src/b.test.js", ["b fails"])] }, other),
    ]);
    expect(answers.map((answer) => answer.statusCode)).toEqual([200, 200]);
    expect((kept.get(baseFailuresKey(REPO, COMMIT)) as { units: { unit: string }[] }).units.map((one) => one.unit).sort()).toEqual([
      "src/a.test.js",
      "src/b.test.js",
    ]);

    // Another write always comes first: the run is told it was not kept, and goes on.
    writes.putJsonIf = async () => null;
    const lost = await call(deps, { commit: COMMIT, units: [unit("src/c.test.js", ["c fails"])] });
    expect(lost.statusCode).toBe(200);
    expect(bodyOf(lost)).toMatchObject({ ok: false });
    expect(deps.recent.list().some((one) => one.outcome.includes("another run kept writing"))).toBe(true);
  });

  it("refuses what is not a commit, or not verdicts within their limits, and keeps nothing of it", async () => {
    const { deps } = setup();
    const kept = bucket(deps);
    const many = Array.from({ length: BASE_RECORD_LIMITS.units + 1 }, (_, i) => unit(`u${i}`, []));
    for (const body of [
      {},
      { commit: "main" },
      { commit: COMMIT.slice(0, 39) },
      { commit: COMMIT, units: "all" },
      { commit: COMMIT, units: many },
      { commit: COMMIT, units: [unit("a", []), unit("a", [])] },
      { commit: COMMIT, units: [{ unit: "a", whole: "yes", failed: [], checked: null }] },
      { commit: COMMIT, units: [unit("a", ["x".repeat(BASE_RECORD_LIMITS.name + 1)])] },
      { commit: COMMIT, units: [unit("a", Array.from({ length: BASE_RECORD_LIMITS.tests + 1 }, (_, i) => `t${i}`))] },
      { commit: COMMIT, units: [unit("a\nb", [])] },
      { commit: COMMIT, units: [unit("", [])] },
    ]) {
      expect((await call(deps, body)).statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(kept.size).toBe(0);
  });

  it("is a coding run's alone, while it is on, and says when there is no bucket", async () => {
    const { deps, comments } = setup();
    expect((await call(deps, { commit: COMMIT })).statusCode).toBe(409);
    const kept = bucket(deps);
    const plan = signRunToken({ v: 1, kind: "plan", runId: RUN, issueId: ISSUE_ID, issueKey: "ENG-42", exp: NOW / 1000 + 600 }, RUN_KEY);
    const task = signTaskToken({ v: 1, kind: "draft", runId: RUN, repos: [REPO], exp: NOW / 1000 + 600 }, RUN_KEY);
    for (const token of [plan, task]) {
      const refused = await call(deps, { commit: COMMIT, units: [unit("a", ["x"])] }, token);
      expect(refused.statusCode).toBe(403);
    }
    expect((await http(httpEvent("POST", "/runs/base-failures", JSON.stringify({ commit: COMMIT })), deps)).statusCode).toBe(401);
    comments.push(resultComment(claims(), { status: "no_changes", summary: "Nothing to change." }));
    expect((await call(deps, { commit: COMMIT, units: [unit("a", ["x"])] })).statusCode).toBe(409);
    expect(kept.size).toBe(0);
  });
});
