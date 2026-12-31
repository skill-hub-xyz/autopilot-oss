import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  REPO_QUESTION,
  readPendingAsk,
  repoAskOf,
  repoChoiceOf,
  MAX_PLAN_OUTSIDE,
  MAX_PLAN_OUTSIDE_CHARS,
  MAX_PLAN_PARTS,
  MAX_PLAN_SUMMARY_CHARS,
  MAX_PLAN_TASK_CHARS,
  PLAN_RECORD_PREFIX,
  repositories,
  branchName,
  cleanTail,
  findProtected,
  head,
  isAutopilotBranch,
  isTicketBranch,
  MAX_ROUNDS,
  roundBranch,
  ticketOfBranch,
  isFreshWebhook,
  isPlanClaims,
  labelNewlyAdded,
  mapTitleToRepo,
  matchesPattern,
  oddPaths,
  partRun,
  protectedPatternsFor,
  readPlan,
  readPlanRecord,
  redact,
  redactPieces,
  REDACTED,
  repoByKey,
  suiteCommand,
  suiteOf,
  seal,
  signAttempt,
  signHandoff,
  signPlanRecord,
  signRunToken,
  signSession,
  slugify,
  startedByFor,
  tail,
  triggerCandidate,
  unseal,
  verifyAttempt,
  verifyHandoff,
  verifyLinearSignature,
  verifyRunToken,
  verifySession,
  withoutCutKey,
  withoutLeadingTags,
  type HandoffClaims,
  type Plan,
  type PlanClaims,
  type PlanRecord,
  type RunClaims,
  type SessionClaims,
  MAX_REPOSITORIES,
} from "../src/index";

const KEY = "k".repeat(32);

describe("Linear signature", () => {
  const secret = "whsec_test";
  const body = Buffer.from('{"type":"Issue","action":"update"}');
  const good = createHmac("sha256", secret).update(body).digest("hex");

  it("accepts the HMAC of the raw body", () => {
    expect(verifyLinearSignature(body, good, secret)).toBe(true);
    expect(verifyLinearSignature(body, good.toUpperCase(), secret)).toBe(true);
  });

  it("rejects a changed body, a wrong secret, and a missing or malformed header", () => {
    expect(verifyLinearSignature(Buffer.from(body.toString() + " "), good, secret)).toBe(false);
    expect(verifyLinearSignature(body, good, "other")).toBe(false);
    expect(verifyLinearSignature(body, undefined, secret)).toBe(false);
    expect(verifyLinearSignature(body, "abc", secret)).toBe(false);
    expect(verifyLinearSignature(body, good, "")).toBe(false);
  });

  it("accepts only deliveries within a minute", () => {
    const now = 1_800_000_000_000;
    expect(isFreshWebhook(now - 59_000, now)).toBe(true);
    expect(isFreshWebhook(now + 59_000, now)).toBe(true);
    expect(isFreshWebhook(now - 61_000, now)).toBe(false);
    expect(isFreshWebhook(undefined, now)).toBe(false);
    expect(isFreshWebhook("1800000000000", now)).toBe(false);
  });
});

describe("trigger detection", () => {
  it("treats a new issue as a candidate", () => {
    expect(triggerCandidate({ type: "Issue", action: "create", data: { id: "i1" } })).toEqual({
      issueId: "i1",
      action: "create",
    });
  });

  it("treats an update as a candidate only when the labels changed", () => {
    expect(
      triggerCandidate({
        type: "Issue",
        action: "update",
        data: { id: "i1" },
        updatedFrom: { labelIds: ["a", 5, "b"] },
      }),
    ).toEqual({ issueId: "i1", action: "update", previousLabelIds: ["a", "b"] });
    expect(
      triggerCandidate({
        type: "Issue",
        action: "update",
        data: { id: "i1" },
        updatedFrom: { title: "old" },
      }),
    ).toBeNull();
  });

  it("ignores other entities, removals and malformed bodies", () => {
    expect(triggerCandidate({ type: "Comment", action: "create", data: { id: "c1" } })).toBeNull();
    expect(triggerCandidate({ type: "Issue", action: "remove", data: { id: "i1" } })).toBeNull();
    expect(triggerCandidate({ type: "Issue", action: "create", data: {} })).toBeNull();
    expect(triggerCandidate(null)).toBeNull();
    expect(triggerCandidate("Issue")).toBeNull();
  });

  it("knows whether the label is new", () => {
    expect(labelNewlyAdded({ action: "create" }, "L")).toBe(true);
    expect(labelNewlyAdded({ action: "update", previousLabelIds: ["x"] }, "L")).toBe(true);
    expect(labelNewlyAdded({ action: "update", previousLabelIds: ["x", "L"] }, "L")).toBe(false);
  });

  it("reads the labels the event itself reports, in either form Linear may send", () => {
    const event = (data: Record<string, unknown>) =>
      triggerCandidate({
        type: "Issue",
        action: "update",
        data: { id: "i1", ...data },
        updatedFrom: { labelIds: [] },
      });
    expect(event({ labelIds: ["a", "L", 7] })?.currentLabelIds).toEqual(["a", "L"]);
    expect(event({ labels: [{ id: "a", name: "Bug" }, { id: "L" }, "junk"] })?.currentLabelIds).toEqual([
      "a",
      "L",
    ]);
    expect(event({})?.currentLabelIds).toBeUndefined();
    expect(
      triggerCandidate({ type: "Issue", action: "create", data: { id: "i1", labelIds: ["L"] } }),
    ).toEqual({ issueId: "i1", action: "create", currentLabelIds: ["L"] });
  });

  it("does not credit an event with a label that a later event added", () => {
    // "Bug" was added. By the time the ticket is read, the trigger label is there too, and
    // this event's own "before" list lacks it. Its "after" list settles it.
    const bugAdded = { action: "update" as const, previousLabelIds: [], currentLabelIds: ["bug"] };
    expect(labelNewlyAdded(bugAdded, "L")).toBe(false);
    const labelAdded = { action: "update" as const, previousLabelIds: ["bug"], currentLabelIds: ["bug", "L"] };
    expect(labelNewlyAdded(labelAdded, "L")).toBe(true);
    // A ticket created without the label, and one created with it.
    expect(labelNewlyAdded({ action: "create", currentLabelIds: [] }, "L")).toBe(false);
    expect(labelNewlyAdded({ action: "create", currentLabelIds: ["L"] }, "L")).toBe(true);
    // The label was there before and after: something else changed.
    expect(
      labelNewlyAdded({ action: "update", previousLabelIds: ["L"], currentLabelIds: ["L", "bug"] }, "L"),
    ).toBe(false);
  });
});

describe("run token", () => {
  const claims: RunClaims = {
    v: 1,
    runId: "1".repeat(12),
    issueId: "uuid-1",
    issueKey: "ENG-12",
    repo: "acme/site",
    branch: "autopilot/eng-12-fix",
    exp: 2_000,
  };

  it("round-trips", () => {
    expect(verifyRunToken(signRunToken(claims, KEY), KEY, 1_000)).toEqual(claims);
  });

  it("rejects an expired token, a wrong key and any tampering", () => {
    const token = signRunToken(claims, KEY);
    expect(verifyRunToken(token, KEY, 2_000)).toBeNull();
    expect(verifyRunToken(token, "x".repeat(32), 1_000)).toBeNull();

    const [payload, signature] = token.split(".") as [string, string];
    const forged = Buffer.from(
      JSON.stringify({ ...claims, repo: "acme/api" }),
    ).toString("base64url");
    expect(verifyRunToken(`${forged}.${signature}`, KEY, 1_000)).toBeNull();
    expect(verifyRunToken(`${payload}.${signature}x`, KEY, 1_000)).toBeNull();
    expect(verifyRunToken(payload, KEY, 1_000)).toBeNull();
    expect(verifyRunToken(`${token}.extra`, KEY, 1_000)).toBeNull();
    expect(verifyRunToken(undefined, KEY, 1_000)).toBeNull();
    // A token has one spelling. Characters a decoder would skip over do not get through.
    for (const extra of ["!", " ", "=", "\n", "%", "*"]) {
      expect(verifyRunToken(`${token}${extra}`, KEY, 1_000)).toBeNull();
      expect(verifyRunToken(`${payload}.${extra}${signature}`, KEY, 1_000)).toBeNull();
    }
  });

  it("rejects claims of the wrong shape even when correctly signed", () => {
    const bad = signRunToken({ ...claims, branch: "" }, KEY);
    expect(verifyRunToken(bad, KEY, 1_000)).toBeNull();
  });

  it("refuses a short signing key", () => {
    expect(() => signRunToken(claims, "short")).toThrow(/at least 32/);
    expect(() => verifyRunToken("a.b", "short", 0)).toThrow(/at least 32/);
  });

  const planning: PlanClaims = {
    v: 1,
    kind: "plan",
    runId: "1".repeat(12),
    issueId: "uuid-1",
    issueKey: "ENG-12",
    exp: 2_000,
  };
  const scope = { runId: "a".repeat(12), chain: "b".repeat(12), part: 1 };

  it("carries a planning run, which names no repository and no branch", () => {
    const read = verifyRunToken(signRunToken(planning, KEY), KEY, 1_000);
    expect(read).toEqual(planning);
    expect(isPlanClaims(read!)).toBe(true);
    expect(isPlanClaims(claims)).toBe(false);
  });

  it("carries a coding run's place in a plan", () => {
    const part = { ...claims, plan: scope };
    expect(verifyRunToken(signRunToken(part, KEY), KEY, 1_000)).toEqual(part);
  });

  it("carries how many times the ticket was started over as the run's launch read it, and reads a token from before without it", () => {
    for (const startOvers of [0, 1, 7]) {
      expect(verifyRunToken(signRunToken({ ...claims, startOvers }, KEY), KEY, 1_000)).toEqual({ ...claims, startOvers });
      expect(verifyRunToken(signRunToken({ ...planning, startOvers }, KEY), KEY, 1_000)).toEqual({ ...planning, startOvers });
    }
    // From before it was carried: as it was.
    expect(verifyRunToken(signRunToken(claims, KEY), KEY, 1_000)).not.toHaveProperty("startOvers");
    for (const startOvers of [-1, 0.5, "1", null, Number.MAX_SAFE_INTEGER + 1]) {
      expect(verifyRunToken(signRunToken({ ...claims, startOvers } as unknown as RunClaims, KEY), KEY, 1_000)).toBeNull();
      expect(verifyRunToken(signRunToken({ ...planning, startOvers } as unknown as RunClaims, KEY), KEY, 1_000)).toBeNull();
    }
  });

  it("is one kind or the other, never a mix that could be read both ways", () => {
    const signed = (value: object) => signRunToken(value as RunClaims, KEY);
    const mixes: object[] = [
      // A planning run with something to write to.
      { ...planning, repo: "acme/site" },
      { ...planning, branch: "autopilot/eng-12-fix" },
      { ...planning, repo: "acme/site", branch: "autopilot/eng-12-fix" },
      { ...planning, plan: scope },
      { ...planning, kind: "code" },
      { ...claims, kind: "plan" },
      { ...claims, kind: undefined, repo: "" },
      // A place in a plan that is not one.
      { ...claims, plan: null },
      { ...claims, plan: "first" },
      { ...claims, plan: { ...scope, part: -1 } },
      { ...claims, plan: { ...scope, part: MAX_PLAN_PARTS } },
      { ...claims, plan: { ...scope, part: 0.5 } },
      { ...claims, plan: { ...scope, part: "0" } },
      { ...claims, plan: { ...scope, runId: "short" } },
      { ...claims, plan: { ...scope, chain: "Z".repeat(12) } },
      { ...claims, plan: { runId: scope.runId, part: 0 } },
    ];
    for (const value of mixes) expect(verifyRunToken(signed(value), KEY, 1_000)).toBeNull();
  });
});

describe("a plan", () => {
  const plan: Plan = {
    summary: "The API gets a route and the web app a form.",
    parts: [
      { repo: "backend", task: "Add POST /circles/:id/invites." },
      { repo: "web", task: "Add the invite form." },
    ],
    outside: ["A sender id for text messages."],
  };
  const record: PlanRecord = { v: 1, issueId: "uuid-1", runId: "a".repeat(12), plan };

  it("has room for one part in each repository", () => {
    // As many as Settings, Repositories can hold.
    expect(MAX_PLAN_PARTS).toBeGreaterThanOrEqual(repositories().length);
    expect(MAX_PLAN_PARTS).toBe(MAX_REPOSITORIES);
  });

  it("is read as it was written, in its own order", () => {
    expect(readPlan(structuredClone(plan))).toEqual(plan);
    const reversed = { ...plan, parts: [...plan.parts].reverse() };
    expect((readPlan(reversed) as Plan).parts.map((part) => part.repo)).toEqual(["web", "backend"]);
    // What is not needed may be left out.
    expect(readPlan({ parts: [{ repo: "mobile", task: " Add the screen. " }] })).toEqual({
      summary: "",
      parts: [{ repo: "mobile", task: "Add the screen." }],
      outside: [],
    });
  });

  it("says what is wrong with a plan that cannot be used", () => {
    const wrong: [unknown, string][] = [
      [undefined, "the plan must be an object"],
      ["backend", "the plan must be an object"],
      [{ summary: "x" }, "the plan names no repository"],
      [{ parts: [] }, "the plan names no repository"],
      [{ parts: "backend" }, "the plan names no repository"],
      [
        { parts: Array.from({ length: MAX_PLAN_PARTS + 1 }, () => plan.parts[0]) },
        "the plan has more parts than there are repositories",
      ],
      [{ parts: ["backend"] }, "a part of the plan is not an object"],
      [{ parts: [{ repo: "infra", task: "x" }] }, "a part of the plan names a repository Autopilot does not work on"],
      // Autopilot's own name for a repository, and nothing that merely looks like it.
      [{ parts: [{ repo: "api", task: "x" }] }, "a part of the plan names a repository Autopilot does not work on"],
      [{ parts: [{ repo: "Backend", task: "x" }] }, "a part of the plan names a repository Autopilot does not work on"],
      [{ parts: [plan.parts[0], plan.parts[0]] }, "the plan names api twice"],
      [{ parts: [{ repo: "web" }] }, "the plan does not say what to do in site"],
      [{ parts: [{ repo: "web", task: " \n " }] }, "the plan does not say what to do in site"],
      [{ parts: [{ repo: "web", task: 7 }] }, "the plan does not say what to do in site"],
      [{ ...plan, outside: "a queue" }, "outside must be a list"],
    ];
    for (const [value, reason] of wrong) expect(readPlan(value)).toBe(reason);
  });

  it("cuts its texts to size", () => {
    const long = readPlan({
      summary: "s".repeat(5_000),
      parts: [{ repo: "web", task: "t".repeat(9_000) }],
      outside: [...Array.from({ length: 20 }, (_, index) => `item ${index} ${"o".repeat(900)}`), 7, " ", "two\nlines"],
    }) as Plan;
    expect(long.summary).toHaveLength(MAX_PLAN_SUMMARY_CHARS);
    expect(long.summary.endsWith("…")).toBe(true);
    expect(long.parts[0]!.task).toHaveLength(MAX_PLAN_TASK_CHARS);
    expect(long.outside).toHaveLength(MAX_PLAN_OUTSIDE);
    for (const item of long.outside) expect(item.length).toBeLessThanOrEqual(MAX_PLAN_OUTSIDE_CHARS);
    expect((readPlan({ ...plan, outside: [7, " ", "two\nlines"] }) as Plan).outside).toEqual(["two lines"]);
  });

  it("keeps what a part leaves open for its coding run to ask, cut to size, in its signed copy too", () => {
    const asking = readPlan({
      ...plan,
      parts: [{ repo: "web", task: "Add the form.", askAbout: [" Which  colour? ", 7, "", "b", "c", "d", "e".repeat(900)] }],
    }) as Plan;
    expect(asking.parts[0]!.askAbout).toEqual(["Which colour?", "b", "c", "d"]);
    expect(readPlan({ ...plan, parts: [{ repo: "web", task: "t", askAbout: "x" }] })).toBe("what to ask about in site must be a list");
    // Nothing open: left out, as plans before it were.
    expect((readPlan({ ...plan, parts: [{ repo: "web", task: "t", askAbout: [] }] }) as Plan).parts[0]).toEqual({ repo: "web", task: "t" });
    const kept = readPlanRecord(signPlanRecord({ ...record, plan: asking }, KEY), KEY);
    expect(kept?.plan.parts[0]!.askAbout).toEqual(["Which colour?", "b", "c", "d"]);
  });

  it("asks which repository as a session's question left for later, and reads the pick back", () => {
    const ask = repoAskOf({
      runId: "0123456789ab",
      ticket: "ENG-42",
      candidates: [
        { repo: "web", why: "Its settings page." },
        { repo: "web", why: "Twice." },
        { repo: "nowhere" as never, why: "Not one Autopilot works on." },
        { repo: "mobile", why: "Its settings screen." },
      ],
      nowMs: Date.parse("2026-12-16T10:00:00.000Z"),
    })!;
    // As the bucket keeps a session's ask, and reads it back the same.
    expect(readPendingAsk(structuredClone(ask))).toEqual(ask);
    expect(ask).toMatchObject({ kind: "questions", ticket: "ENG-42", parkedAt: "2026-12-16T10:00:00.000Z" });
    expect(ask.kind === "questions" && ask.questions).toEqual([
      {
        question: REPO_QUESTION,
        header: "Repository",
        multiSelect: true,
        options: [
          { label: "acme/site", description: "Its settings page." },
          { label: "acme/app", description: "Its settings screen." },
        ],
      },
    ]);
    // The same run's question has the same id: a result reported twice keeps one.
    expect(repoAskOf({ runId: "0123456789ab", ticket: "ENG-42", candidates: [], nowMs: 0 })!.askId).toBe(ask.askId);
    // Fewer than two candidates: the other repositories fill in, with what each holds.
    const few = repoAskOf({ runId: "0123456789ab", ticket: "ENG-42", candidates: [{ repo: "web", why: "w" }], nowMs: 0 })!;
    expect(few.kind === "questions" && few.questions[0]!.options.map((option) => option.label)).toEqual(["acme/site", "acme/api", "acme/app"]);

    const answer = (picked: string[], own?: string) => ({
      v: 1 as const,
      askId: ask.askId,
      answer: { kind: "questions" as const, answers: [{ picked, ...(own ? { own } : {}) }] },
      by: "octo-cat",
      at: "2026-12-16T10:05:00.000Z",
    });
    expect(repoChoiceOf(ask, answer(["acme/app", "acme/site"]))).toEqual({ repos: ["mobile", "web"], by: "octo-cat" });
    expect(repoChoiceOf(ask, answer([], "The phone app"))).toEqual({ repos: [], words: "The phone app", by: "octo-cat" });
    // Another question is not the check's.
    const other = { ...ask, questions: [{ question: "Mac or iPad?", options: [{ label: "Mac" }, { label: "iPad" }] }] } as typeof ask;
    expect(repoChoiceOf(other, answer(["Mac"]))).toBeNull();
  });

  it("is kept as one signed word that survives a trip through a comment", () => {
    const word = signPlanRecord(record, KEY);
    expect(word.startsWith(PLAN_RECORD_PREFIX)).toBe(true);
    expect(word).toMatch(/^[A-Za-z0-9_.-]+$/);
    expect(readPlanRecord(word, KEY)).toEqual(record);
    // Inside other text, and broken over lines the way a comment may come back.
    const broken = (word.match(/.{1,60}/g) ?? []).join("\r\n   ");
    expect(readPlanRecord(`**Autopilot** planned.\n\n\`\`\`\n${broken}\n\`\`\`\n\nRun x ended.`, KEY)).toEqual(record);
  });

  it("is refused when it was changed, cut short or signed with another key", () => {
    const word = signPlanRecord(record, KEY);
    const [, payload, signature] = word.split(".") as [string, string, string];
    const forged = Buffer.from(JSON.stringify({ ...record, issueId: "uuid-2" })).toString("base64url");
    for (const text of [
      "",
      "no record here",
      PLAN_RECORD_PREFIX,
      `${PLAN_RECORD_PREFIX}${payload}`,
      `${PLAN_RECORD_PREFIX}${forged}.${signature}`,
      `${PLAN_RECORD_PREFIX}${payload}.${signature.slice(0, -1)}`,
      `${PLAN_RECORD_PREFIX}${payload}.${signature.slice(0, -1)}\n\nRun x ended.`,
      `${PLAN_RECORD_PREFIX}${payload}x.${signature}`,
      `${PLAN_RECORD_PREFIX}.${signature}`,
      word.slice(0, -4),
    ]) {
      expect(readPlanRecord(text, KEY)).toBeNull();
    }
    expect(readPlanRecord(word, "x".repeat(32))).toBeNull();
    // The record ends with its signature. What comes after it is not part of it.
    for (const after of [".more", "\n\nRun x ended.", " and more words", "\n```"]) {
      expect(readPlanRecord(`${word}${after}`, KEY)).toEqual(record);
    }
  });

  it("is refused when what was signed is not a plan", () => {
    const signedAs = (value: unknown) => signPlanRecord(value as PlanRecord, KEY);
    for (const value of [
      { ...record, v: 2 },
      { ...record, issueId: "" },
      { ...record, runId: "not-a-run" },
      { ...record, plan: { ...plan, parts: [] } },
      { ...record, plan: { ...plan, parts: [{ repo: "infra", task: "x" }] } },
      "text",
    ]) {
      expect(readPlanRecord(signedAs(value), KEY)).toBeNull();
    }
  });

  it("is never mistaken for a run token, nor a run token for a plan", () => {
    const word = signPlanRecord(record, KEY);
    expect(verifyRunToken(word, KEY, 1_000)).toBeNull();
    expect(verifyRunToken(word.slice(PLAN_RECORD_PREFIX.length), KEY, 1_000)).toBeNull();
    // Even a token whose claims were a record would not pass: the two are signed over other words.
    const token = signRunToken(record as unknown as RunClaims, KEY);
    expect(readPlanRecord(`${PLAN_RECORD_PREFIX}${token}`, KEY)).toBeNull();
  });

  it("gives each part of a plan a run of its own, the same one every time", () => {
    const first = partRun("a".repeat(12), 0, "uuid-1");
    expect(first.runId).toMatch(/^[0-9a-f]{12}$/);
    expect(first.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.digest.startsWith(first.runId)).toBe(true);
    expect(partRun("a".repeat(12), 0, "uuid-1")).toEqual(first);
    const others = [partRun("a".repeat(12), 1, "uuid-1"), partRun("b".repeat(12), 0, "uuid-1"), partRun("a".repeat(12), 0, "uuid-2")];
    expect(new Set([first.runId, ...others.map((other) => other.runId)]).size).toBe(4);
  });
});

describe("a person's session", () => {
  const session: SessionClaims = {
    v: 1,
    id: 4242,
    login: "octo-cat",
    name: "Octo Cat",
    avatarUrl: "https://avatars.githubusercontent.com/u/4242?v=4",
    exp: 2_000,
  };
  const challenge = "c".repeat(43);
  const attempt = { state: "s".repeat(43), verifier: "v".repeat(43), challenge, exp: 2_000 };
  const { v: _v, exp: _exp, ...person } = session;
  const handoff: HandoffClaims = { v: 1, ...person, challenge, exp: 2_000 };

  it("round-trips, and ends at its expiry", () => {
    const token = signSession(session, KEY);
    expect(verifySession(token, KEY, 1_999)).toEqual(session);
    expect(verifySession(token, KEY, 2_000)).toBeNull();
    // A name and a picture are optional.
    const bare = { ...session, name: null, avatarUrl: null };
    expect(verifySession(signSession(bare, KEY), KEY, 1_000)).toEqual(bare);
  });

  it("has the shape the web app keeps and sends", () => {
    // The web app takes a token from the server's answer, and keeps it, only in this shape.
    expect(signSession(session, KEY)).toMatch(/^[A-Za-z0-9._~-]{20,2000}$/);
  });

  it("is refused when it was changed, or signed with another key", () => {
    const token = signSession(session, KEY);
    const [payload, signature] = token.split(".") as [string, string];
    const other = Buffer.from(JSON.stringify({ ...session, id: 1 })).toString("base64url");
    expect(verifySession(`${other}.${signature}`, KEY, 1_000)).toBeNull();
    expect(verifySession(`${payload}.${signature.slice(0, -2)}AA`, KEY, 1_000)).toBeNull();
    expect(verifySession(token, "x".repeat(32), 1_000)).toBeNull();
    for (const junk of ["", "a.b", "a.b.c", payload, 42, null, undefined, "x".repeat(5000)]) {
      expect(verifySession(junk, KEY, 1_000)).toBeNull();
    }
    // A token has one spelling. Characters a decoder would skip over do not get through.
    for (const extra of ["!", " ", "=", "\n", "%", "*"]) {
      expect(verifySession(`${token}${extra}`, KEY, 1_000)).toBeNull();
      expect(verifySession(`${payload}.${extra}${signature}`, KEY, 1_000)).toBeNull();
      expect(verifySession(`${payload}${extra}.${signature}`, KEY, 1_000)).toBeNull();
    }
  });

  it("is no run token when its run has an id no note could name", () => {
    // A run is closed by the note that names it. An id of another shape could never be
    // read back from the ticket, so its token would stay open.
    const claims: RunClaims = {
      v: 1,
      runId: "1".repeat(12),
      issueId: "uuid-1",
      issueKey: "ENG-12",
      repo: "acme/site",
      branch: "autopilot/eng-12-fix",
      exp: 2_000,
    };
    expect(verifyRunToken(signRunToken(claims, KEY), KEY, 1_000)).toEqual(claims);
    for (const runId of ["run-1", "1".repeat(11), "1".repeat(13), "G".repeat(12), "A".repeat(12), ""]) {
      expect(verifyRunToken(signRunToken({ ...claims, runId }, KEY), KEY, 1_000)).toBeNull();
    }
  });

  it("is never mistaken for a worker's token, nor a worker's token for a session", () => {
    const run: RunClaims = {
      v: 1,
      runId: "1".repeat(12),
      issueId: "issue-1",
      issueKey: "ENG-1",
      repo: "acme/site",
      branch: "autopilot/eng-1-x",
      exp: 2_000,
    };
    // Each is signed with the same key, and still neither opens the other's door.
    expect(verifySession(signRunToken(run, KEY), KEY, 1_000)).toBeNull();
    expect(verifyRunToken(signSession(session, KEY), KEY, 1_000)).toBeNull();
    // Nor does a value that has every field of both.
    const both = { ...run, ...session };
    expect(verifyRunToken(signSession(both as SessionClaims, KEY), KEY, 1_000)).toBeNull();
    expect(verifySession(signRunToken(both as RunClaims, KEY), KEY, 1_000)).toBeNull();
  });

  it("keeps a sign-in attempt apart from a session", () => {
    expect(verifyAttempt(signAttempt(attempt, KEY), KEY, 1_000)).toEqual(attempt);
    expect(verifyAttempt(signAttempt(attempt, KEY), KEY, 2_000)).toBeNull();
    // A session cannot finish a sign-in, and an attempt is not a session.
    expect(verifyAttempt(signSession({ ...session, ...attempt }, KEY), KEY, 1_000)).toBeNull();
    expect(verifySession(signAttempt({ ...attempt, ...session }, KEY), KEY, 1_000)).toBeNull();
    // A purpose is part of the signature, whatever it is called.
    expect(unseal("one", seal("one", { a: 1 }, KEY), KEY)).toEqual({ a: 1 });
    expect(unseal("two", seal("one", { a: 1 }, KEY), KEY)).toBeNull();
  });

  it("keeps what travels in an address apart from a session", () => {
    const token = signHandoff(handoff, KEY);
    expect(verifyHandoff(token, KEY, 1_999)).toEqual(handoff);
    expect(verifyHandoff(token, KEY, 2_000)).toBeNull();
    expect(verifyHandoff(token, "x".repeat(32), 1_000)).toBeNull();
    expect(verifyHandoff(`${token}!`, KEY, 1_000)).toBeNull();
    // It fits in an address, in the shape the web app takes from one.
    expect(token).toMatch(/^[A-Za-z0-9._~-]{20,2000}$/);
    // It says who signed in, with every field a session has. It is still not a session, not
    // an attempt and not a worker's token, and none of those is a hand-off.
    expect(verifySession(token, KEY, 1_000)).toBeNull();
    expect(verifyAttempt(signHandoff({ ...handoff, ...attempt }, KEY), KEY, 1_000)).toBeNull();
    expect(verifyRunToken(token, KEY, 1_000)).toBeNull();
    expect(verifyHandoff(signSession({ ...session, challenge } as SessionClaims, KEY), KEY, 1_000)).toBeNull();
    expect(verifyHandoff(signAttempt({ ...attempt, ...handoff }, KEY), KEY, 1_000)).toBeNull();
  });

  it("refuses a session or an attempt that is not shaped like one", () => {
    const bad: Record<string, unknown>[] = [
      { ...session, v: 2 },
      { ...session, id: "4242" },
      { ...session, id: 0 },
      { ...session, id: 1.5 },
      { ...session, login: "" },
      { ...session, login: "has space" },
      { ...session, login: "-leading" },
      { ...session, login: "<script>" },
      { ...session, name: 7 },
      { ...session, avatarUrl: "http://avatars.githubusercontent.com/u/1" },
      { ...session, avatarUrl: "javascript:alert(1)" },
      { ...session, avatarUrl: 'https://x.test/"onerror=' },
      { ...session, exp: "2000" },
    ];
    for (const value of bad) {
      expect(verifySession(seal("web-session", value, KEY), KEY, 1_000)).toBeNull();
    }
    expect(verifyAttempt(signAttempt({ ...attempt, state: "short" }, KEY), KEY, 1_000)).toBeNull();
    expect(verifyAttempt(signAttempt({ ...attempt, verifier: "short" }, KEY), KEY, 1_000)).toBeNull();

    // The web app's challenge is the hash of 32 bytes in base64url: 43 characters, no more.
    const challenges: unknown[] = ["", "short", `${challenge}c`, `${challenge.slice(1)}!`, 7, null, undefined];
    for (const wrong of challenges) {
      expect(verifyAttempt(seal("web-sign-in", { ...attempt, challenge: wrong }, KEY), KEY, 1_000)).toBeNull();
      expect(verifyHandoff(seal("web-handoff", { ...handoff, challenge: wrong }, KEY), KEY, 1_000)).toBeNull();
    }
    const badHandoffs: Record<string, unknown>[] = [
      { ...handoff, v: 2 },
      { ...handoff, id: 0 },
      { ...handoff, login: "has space" },
      { ...handoff, avatarUrl: "javascript:alert(1)" },
      { ...handoff, exp: "2000" },
    ];
    for (const value of badHandoffs) {
      expect(verifyHandoff(seal("web-handoff", value, KEY), KEY, 1_000)).toBeNull();
    }
  });

  it("needs a real key", () => {
    expect(() => signSession(session, "short")).toThrow(/at least 32/);
    expect(() => verifySession("a.b", "short", 1_000)).toThrow(/at least 32/);
  });
});

describe("repository mapping", () => {
  it("maps the three prefixes from the product doc", () => {
    expect(mapTitleToRepo("[BE] Add index")?.target.name).toBe("api");
    expect(mapTitleToRepo("[FE-RN] Fix tab bar")?.target.name).toBe("app");
    // What the web app calls each of them.
    expect(mapTitleToRepo("[BE] Add index")?.target.key).toBe("backend");
    expect(mapTitleToRepo("[FE-RN] Fix tab bar")?.target.key).toBe("mobile");
    expect(mapTitleToRepo("  [fe-web]   Replace manifest ")).toEqual({
      target: {
        prefix: "[FE-web]",
        owner: "acme",
        name: "site",
        key: "web",
        kind: "web",
        what: "the web app",
        tests: expect.objectContaining({ runner: "jest" }),
        protected: ["amplify.yml", "customHttp.yml"],
      },
      rest: "Replace manifest",
    });
  });

  it("knows each repository's whole test suite, as the repository itself runs all of its tests", () => {
    // The mobile app: what its CI runs. The web app: Create React App's tests, once. Each installs
    // from its lockfile as its CI does.
    expect(suiteOf("app")).toMatchObject({ runner: "jest", command: "npm test -- --ci --forceExit", install: "npm ci --legacy-peer-deps" });
    expect(suiteOf("site")).toMatchObject({ runner: "jest", command: "CI=true npm test", install: "npm ci" });
    // The backend: every module of its go.work, one package at a time, against a database with
    // its migrations applied.
    const backend = suiteOf("api");
    expect(backend).toMatchObject({ runner: "go", flags: "-p 2", database: { migrations: "pkg/auth/migrations" } });
    expect(suiteCommand(backend!)).toBe(`go test -p 2 $(go list -m -f '{{.Path}}/...')`);
    expect(suiteCommand(suiteOf("site")!)).toBe("CI=true npm test");
    // Each fits in a run's 45 minutes with Claude Code's work and a fix.
    for (const name of ["app", "site", "api"]) {
      expect(suiteOf(name)!.minutes).toBeGreaterThan(0);
      expect(suiteOf(name)!.minutes).toBeLessThanOrEqual(15);
    }
    expect(suiteOf("infra")).toBeNull();
  });

  it("returns null without a known prefix", () => {
    expect(mapTitleToRepo("Replace manifest")).toBeNull();
    expect(mapTitleToRepo("[FE] Replace manifest")).toBeNull();
  });

  it("knows a repository by the name a plan uses for it", () => {
    expect(repoByKey("backend")?.name).toBe("api");
    expect(repoByKey("mobile")?.name).toBe("app");
    expect(repoByKey("web")?.name).toBe("site");
    for (const other of ["infra", "Infra", "Backend", "site", "", undefined, null, 1]) {
      expect(repoByKey(other)).toBeUndefined();
    }
    // Each says in a few words what it is, for the agent that plans.
    for (const target of repositories()) expect(target.what.length).toBeGreaterThan(5);
  });

  it("takes the tags off the front of a title that names no repository", () => {
    expect(withoutLeadingTags("[Feature] Phone invites")).toBe("Phone invites");
    expect(withoutLeadingTags("  [Design][FE]  Phone invites [beta] ")).toBe("Phone invites [beta]");
    expect(withoutLeadingTags("Phone invites")).toBe("Phone invites");
    expect(withoutLeadingTags("[Feature]")).toBe("[Feature]");
    // The branch of a planned ticket is named after what is left.
    expect(branchName("ENG-7", withoutLeadingTags("[Feature] Phone invites"))).toBe(
      "autopilot/eng-7-phone-invites",
    );
  });
});

describe("branch names", () => {
  it("builds autopilot/<ticket-id>-<slug>", () => {
    expect(branchName("ENG-123", "Replace Create React App placeholders!")).toBe(
      "autopilot/eng-123-replace-create-react-app-placeholders",
    );
    expect(branchName("ENG-7", "   ")).toBe("autopilot/eng-7");
    expect(slugify("Café déjà vu — tests", 12)).toBe("cafe-deja-vu");
  });

  it("refuses a ticket id that is not KEY-number", () => {
    expect(() => branchName("main", "x")).toThrow();
    expect(() => startedByFor("../ENG-1")).toThrow();
    expect(startedByFor("ENG-9")).toBe("autopilot/eng-9");
  });

  it("names a ticket's later rounds after its first, and they are still Autopilot's and the ticket's", () => {
    const first = branchName("ENG-611", "Project hub");
    expect(roundBranch(first, 1)).toBe(first);
    expect(roundBranch(first, 2)).toBe("autopilot/eng-611-project-hub-2");
    expect(roundBranch("autopilot/eng-7", 3)).toBe("autopilot/eng-7-3");
    // A title that ends in a number keeps it: the round comes after.
    expect(roundBranch(branchName("ENG-8", "Upgrade to v2"), 2)).toBe("autopilot/eng-8-upgrade-to-v2-2");
    for (const round of [2, MAX_ROUNDS]) {
      const name = roundBranch(first, round);
      expect(isAutopilotBranch(name)).toBe(true);
      expect(ticketOfBranch(name)).toBe("ENG-611");
      expect(isTicketBranch(name, "eng-611")).toBe(true);
    }
    // The longest name stays within what a branch may be.
    const long = `autopilot/abcdefghij-123456-${"x".repeat(70)}`;
    expect(isAutopilotBranch(long)).toBe(true);
    expect(roundBranch(long, 12).length).toBeLessThanOrEqual(100);
    expect(isAutopilotBranch(roundBranch(long, 12))).toBe(true);
    expect(() => roundBranch(first, 0)).toThrow();
    expect(() => roundBranch(first, MAX_ROUNDS + 1)).toThrow();
    expect(() => roundBranch("main", 2)).toThrow();
  });

  it("tells which ticket one of Autopilot's branches is for, and no other", () => {
    expect(ticketOfBranch("autopilot/eng-611-project-hub")).toBe("ENG-611");
    expect(ticketOfBranch("autopilot/eng-611")).toBe("ENG-611");
    expect(isTicketBranch("autopilot/eng-6114-x", "ENG-611")).toBe(false);
    expect(isTicketBranch("autopilot/eng-61-x", "ENG-611")).toBe(false);
    for (const other of ["main", "feature/eng-611-x", "autopilot/main", undefined, 7]) expect(ticketOfBranch(other)).toBeNull();
  });

  it("accepts only autopilot branches", () => {
    expect(isAutopilotBranch("autopilot/eng-123-fix-manifest")).toBe(true);
    expect(isAutopilotBranch("autopilot/eng-123")).toBe(true);
    for (const bad of [
      "main",
      "autopilot/",
      "autopilot/main",
      "autopilot/eng-123/../main",
      "autopilot/ENG-123-x",
      "refs/heads/autopilot/eng-1-x",
      "autopilot/eng-1-x ",
      `autopilot/eng-1-${"a".repeat(120)}`,
      undefined,
    ]) {
      expect(isAutopilotBranch(bad)).toBe(false);
    }
  });
});

describe("protected paths", () => {
  it("matches globs the way the doc's examples read", () => {
    expect(matchesPattern(".github/workflows/deploy.yml", ".github/workflows/**")).toBe(true);
    expect(matchesPattern(".github/workflows/a/b.yml", ".github/workflows/**")).toBe(true);
    expect(matchesPattern(".github/CODEOWNERS", ".github/workflows/**")).toBe(false);
    expect(matchesPattern("infra/main.tf", "infra/**")).toBe(true);
    expect(matchesPattern("src/infra/main.tf", "infra/**")).toBe(false);
    expect(matchesPattern("amplify.yml", "amplify.yml")).toBe(true);
    expect(matchesPattern("docs/amplify.yml", "amplify.yml")).toBe(false);
    expect(matchesPattern("amplifyXyml", "amplify.yml")).toBe(false);
    expect(matchesPattern("src/a.test.js", "src/*.test.js")).toBe(true);
    expect(matchesPattern("src/x/a.test.js", "src/*.test.js")).toBe(false);
    expect(matchesPattern("src/x/a.test.js", "src/**/*.test.js")).toBe(true);
    expect(matchesPattern("src/a.test.js", "src/**/*.test.js")).toBe(true);
  });

  it("lists what a run may not touch in each repository", () => {
    const everywhere = [
      ".github/**",
      "**/.claude/**",
      "**/.mcp.json",
      "**/CLAUDE.md",
      "**/CLAUDE.local.md",
      "**/AGENTS.md",
    ];
    expect(protectedPatternsFor("site")).toEqual([
      ...everywhere,
      "amplify.yml",
      "customHttp.yml",
    ]);
    expect(protectedPatternsFor("unknown")).toEqual(everywhere);
    expect(protectedPatternsFor("api")).toEqual([
      ...everywhere,
      "infra/**",
      "deployment/**",
      "**/Dockerfile",
      ".dockerignore",
      ".LLMREADME",
    ]);
    expect(protectedPatternsFor("app")).toEqual([
      ...everywhere,
      "e2e/**",
      "codemagic.yaml",
      "fastlane/**",
      "Gemfile",
      "Gemfile.lock",
      ".bundle/**",
      ".husky/**",
    ]);
    expect(
      findProtected(
        [
          "public/manifest.json",
          "amplify.yml",
          "./.github/workflows/x.yml",
          ".github/CODEOWNERS",
          ".claude/settings.json",
          "CLAUDE.md",
          "docs/CLAUDE.md",
          "src/CLAUDE.md.txt",
          ".mcp.json",
          "src/__tests__/manifest.test.js",
          "claude.md",
          ".GitHub/workflows/y.yml",
        ],
        protectedPatternsFor("site"),
      ),
    ).toEqual([
      "amplify.yml",
      "./.github/workflows/x.yml",
      ".github/CODEOWNERS",
      ".claude/settings.json",
      "CLAUDE.md",
      "docs/CLAUDE.md",
      ".mcp.json",
      "claude.md",
      ".GitHub/workflows/y.yml",
    ]);
  });

  it("stops the files that build, release or deploy the backend and the mobile app", () => {
    // Real paths, read from the two repositories on 2026-12-04.
    const stoppedInBackend = [
      "Dockerfile",
      "tools/migrate/Dockerfile",
      "tools/fix-migration/Dockerfile",
      ".dockerignore",
      "deployment/task-definition-template.json",
      "deployment/reset-production-database.sh",
      ".github/workflows/ecs-deployment.yaml",
      ".claude/skills/team-task/SKILL.md",
      ".LLMREADME",
      "CLAUDE.md",
    ];
    const allowedInBackend = [
      "services/scheduler/service/rsvp_rules.go",
      "pkg/rsvp/rsvp.go",
      "tools/migrate/main.go",
      "openapi.yaml",
      "go.mod",
      "docs/scheduler.md",
      "services/gateway/Dockerfile.md",
      "docs/deployment/notes.md",
    ];
    expect(
      findProtected(
        [...stoppedInBackend, ...allowedInBackend],
        protectedPatternsFor("api"),
      ),
    ).toEqual(stoppedInBackend);

    const stoppedInMobile = [
      "codemagic.yaml",
      "fastlane/Fastfile",
      "fastlane/devices.txt",
      "Gemfile",
      "Gemfile.lock",
      ".bundle/config",
      ".husky/pre-commit",
      ".github/workflows/android-release.yml",
      ".claude/memory.md",
    ];
    const allowedInMobile = [
      "src/screens/Home.tsx",
      "__tests__/App.test.tsx",
      "package.json",
      "android/app/build.gradle",
      "ios/Podfile",
      "scripts/fast-pod-install.sh",
      "docs/fastlane/notes.md",
      "src/Gemfile",
      ".ruby-version",
      "patches/react-native+0.76.0.patch",
    ];
    expect(
      findProtected(
        [...stoppedInMobile, ...allowedInMobile],
        protectedPatternsFor("app"),
      ),
    ).toEqual(stoppedInMobile);

    // One repository's list does not leak into another's.
    expect(findProtected(["codemagic.yaml", "deployment/x.sh"], protectedPatternsFor("site"))).toEqual([]);
  });

  it("protects an agent's configuration wherever it sits in the tree", () => {
    const patterns = protectedPatternsFor("site");
    const inside = [
      "web/.claude/settings.json",
      "packages/a/.claude/skills/x/SKILL.md",
      "web/.mcp.json",
      "CLAUDE.local.md",
      "docs/CLAUDE.local.md",
      "apps/web/AGENTS.md",
    ];
    expect(findProtected(inside, patterns)).toEqual(inside);
    expect(findProtected(["src/claude/settings.json", "docs/mcp.json", "src/.claudeignore"], patterns)).toEqual([]);
  });

  it("is not fooled by a name that a Mac would take for a protected one", () => {
    const longS = String.fromCodePoint(0x17f);
    const kelvin = String.fromCodePoint(0x212a);
    const fullWidth = (text: string) =>
      [...text].map((c) => String.fromCodePoint(c.codePointAt(0)! + 0xfee0)).join("");
    const lookalikes = [
      `.mcp.j${longS}on`,
      `web/AGENT${longS}.md`,
      `.github/wor${kelvin}flows/x.yml`,
      `docs/${fullWidth("CLAUDE")}.md`,
      ".Claude/settings.json",
      "a/b/.MCP.JSON",
    ];
    expect(findProtected(lookalikes, protectedPatternsFor("site"))).toEqual(lookalikes);
    // Ordinary names in other scripts are left alone.
    const ordinary = [`docs/caf${String.fromCodePoint(0xe9)}/menu.md`, `src/${String.fromCodePoint(0xfc)}ber.ts`, "i18n/ja.json"];
    expect(findProtected(ordinary, protectedPatternsFor("site"))).toEqual([]);
    expect(oddPaths(ordinary)).toEqual([]);
  });

  it("is not fooled by a line break in a file name", () => {
    const names = [
      ".claude/rules\n.md",
      ".github/workflows/x\r.yml",
      ".claude/skills/x\u2028/SKILL.md",
      "infra/evil\n.tf",
    ];
    expect(findProtected(names, [...protectedPatternsFor("site"), "infra/**"])).toEqual(names);
    expect(matchesPattern("src/a\nb.test.js", "src/*.test.js")).toBe(true);
    // The same for marks that do not show: zero width, text direction, soft hyphen.
    const hidden = [0x200b, 0x200d, 0x202e, 0x00ad, 0xfeff, 0xfe0f].map(
      (code) => `src/a${String.fromCodePoint(code)}b.js`,
    );
    expect(oddPaths(hidden)).toEqual(hidden);
    // Such names are refused outright, protected or not.
    expect(oddPaths([...names, "src/ok.js", "src/tab\there.js", "caf\u00e9/menu.md"])).toEqual([
      ...names,
      "src/tab\there.js",
    ]);
  });
});

describe("redaction", () => {
  it("removes known secrets and common token shapes", () => {
    const text = [
      "token my-own-secret-value here",
      "ghs_" + "A".repeat(36),
      "sk-ant-" + "b".repeat(40),
      "sk-" + "c".repeat(40),
      "lin_api_" + "d".repeat(40),
      "Authorization: Bearer abcdefghijklmnop",
      "plain text stays",
    ].join("\n");
    const out = redact(text, ["my-own-secret-value", undefined, "short"]);
    expect(out).not.toMatch(/my-own-secret-value|ghs_A|sk-ant-b|sk-ccc|lin_api_d|abcdefghijklmnop/);
    expect(out).toContain("Authorization: Bearer [redacted]");
    expect(out).toContain("plain text stays");
  });

  it("keeps the end of long text", () => {
    expect(tail("abcdef", 10)).toBe("abcdef");
    expect(tail("abcdef", 4)).toBe("…def");
  });

  it("removes a JSON web token, and only where one can begin", () => {
    const jwt = `eyJ${"a".repeat(20)}.eyJ${"b".repeat(20)}.${"c".repeat(30)}`;
    expect(redact(`token=${jwt} end`)).toBe("token=[redacted] end");
    expect(redact(`"${jwt}"`)).toBe('"[redacted]"');
  });

  it("cleans text of any size in good time", () => {
    // Megabytes of this used to take minutes: the pattern was tried at every "eyJ".
    for (const hostile of ["eyJ".repeat(1_500_000), `${"eyJ".repeat(50_000)}.x.y `.repeat(30)]) {
      const before = Date.now();
      redact(hostile);
      cleanTail(hostile, 3_000, ["a-known-secret"]);
      expect(Date.now() - before).toBeLessThan(3_000);
    }
  });

  it("keeps the end of a long text without leaving half a credential", () => {
    const secret = `ghs_${"Q".repeat(36)}`;
    expect(cleanTail(`short ${secret}`, 100)).toBe("short [redacted]");

    // The credential lies across the place where the long text is cut.
    const tailText = ` ${"word ".repeat(4_000)}end`;
    const text = `${"x".repeat(50_000)} ${secret}${tailText}`;
    const cutInside = text.slice(text.length - (tailText.length + 20));
    expect(cutInside.startsWith("Q")).toBe(true);
    for (const input of [text, cutInside]) {
      const out = cleanTail(input, 2_000, [secret]);
      expect(out.length).toBeLessThanOrEqual(2_000);
      expect(out.endsWith("word end")).toBe(true);
      expect(out).not.toContain("QQQQ");
    }
    // One endless word has no safe place to cut. Nothing of it is kept.
    expect(cleanTail("Q".repeat(100_000), 500)).toBe("…");
  });

  it("leaves no part of a bearer header that the cut has split", () => {
    // A token of no known shape: only the words before it give it away.
    const opaque = "Zx9Qv7Lm".repeat(4);
    const header = `Authorization: Bearer ${opaque}`;
    const window = 20_000;
    // Wherever in the header the cut falls, what follows cleans down to a few characters,
    // so the very start of the piece is what would be shown.
    for (let cut = 0; cut <= header.length; cut++) {
      const filler = window - (header.length - cut) - " sk-".length;
      const text = `${"lead ".repeat(8_000)}${header} sk-${"f".repeat(filler)}`;
      expect(text.slice(text.length - window)).toBe(`${header.slice(cut)} sk-${"f".repeat(filler)}`);
      const out = cleanTail(text, 500);
      expect(out).not.toContain(opaque.slice(-6));
      expect(out.length).toBeLessThan(40);
    }
    // The same header well inside the piece is cleaned in the ordinary way.
    const inside = `${"lead ".repeat(8_000)}${header} and the rest of the line`;
    expect(cleanTail(inside, 500).endsWith("Authorization: Bearer [redacted] and the rest of the line")).toBe(true);
  });

  it("removes a known secret printed in another form", () => {
    const secret = "Zq8/xW+3vB=9kLmN2pRtY5sUwE7aQ1";
    expect(redact(`hex ${Buffer.from(secret).toString("hex")} end`, [secret])).toBe(`hex ${REDACTED} end`);
    expect(redact(Buffer.from(secret).toString("hex").toUpperCase(), [secret])).toBe(REDACTED);
    expect(redact(`?q=${encodeURIComponent(secret)}&x=1`, [secret])).toBe(`?q=${REDACTED}&x=1`);
    // As JSON writes it, quotes and backslashes escaped.
    const quoted = 'pa"ss\\word-123456';
    expect(JSON.parse(redact(JSON.stringify({ v: `x ${quoted} y` }), [quoted]))).toEqual({ v: `x ${REDACTED} y` });
    // Base64 of a longer text, such as `env | base64`, wherever the secret falls in it.
    for (let lead = 0; lead < 6; lead++) {
      const plain = Buffer.from(`${"a".repeat(lead)}TOKEN=${secret}\nMORE=1\n`).toString("base64");
      for (const encoded of [plain, plain.replace(/\+/g, "-").replace(/\//g, "_")]) {
        const out = redact(encoded, [secret]);
        expect(out, `${lead} ${encoded}`).toContain(REDACTED);
        const left = Buffer.from(out.split(REDACTED).join(""), "base64").toString("latin1");
        expect(left).not.toContain(secret.slice(3, -3));
      }
    }
  });

  it("removes AWS keys, private keys, passwords in addresses and values named secret", () => {
    const key = ["-----BEGIN RSA PRIVATE KEY-----", "MIIEpAIBAAKCAQEA1b2c3d4e5f6", "Zm9vYmFyYmF6cXV4", "-----END RSA PRIVATE KEY-----"].join("\n");
    const cases: [string, string][] = [
      ["id AKIAIOSFODNN7EXAMPLE here", "id [redacted] here"],
      ["aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "aws_secret_access_key = [redacted]"],
      [`before\n${key}\nafter`, "before\n[redacted]\nafter"],
      [`cut ${key.slice(0, 60)}`, "cut [redacted]"],
      ["postgres://app:s3cretPass@db.internal:5432/app", "postgres://app:[redacted]@db.internal:5432/app"],
      ["DB_PASSWORD=hunter2hunter2", "DB_PASSWORD=[redacted]"],
      ['{"api_key": "abcd1234efgh5678"}', '{"api_key": "[redacted]"}'],
      ["//registry.npmjs.org/:_authToken=npm_abcdef123456", "//registry.npmjs.org/:_authToken=[redacted]"],
    ];
    for (const [input, output] of cases) expect(redact(input), input).toBe(output);
    // Code and ordinary output stay as they are.
    for (const plain of [
      "const token = await getToken();",
      "password: string;",
      "max_tokens=4096",
      "token: ${{ secrets.GITHUB_TOKEN }}",
      '"input_tokens": 5432',
      "https://example.com:8080/path@x",
      "secretsmanager:GetSecretValue",
      "PWD=/home/agent/work",
    ]) {
      expect(redact(plain), plain).toBe(plain);
    }
  });

  it("keeps a line of JSON valid when it is cleaned whole", () => {
    const key = "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU\n-----END OPENSSH PRIVATE KEY-----";
    const message = {
      type: "user",
      content: [
        { type: "tool_result", content: `cat id\n${key}\ndone` },
        { type: "tool_result", content: `head -2 id\n${key.slice(0, 50)}` },
        { type: "tool_result", content: 'export DB_PASSWORD="hunter2hunter2"; psql postgres://app:s3cretPass@db/app' },
        { type: "text", content: 'key AKIAIOSFODNN7EXAMPLE and a \\"quoted\\" word' },
      ],
    };
    const cleaned = JSON.parse(redact(JSON.stringify(message))) as typeof message;
    expect(cleaned.content.map((part) => part.content)).toEqual([
      `cat id\n${REDACTED}\ndone`,
      `head -2 id\n${REDACTED}`,
      `export DB_PASSWORD="${REDACTED}"; psql postgres://app:${REDACTED}@db/app`,
      `key ${REDACTED} and a \\"quoted\\" word`,
    ]);
  });

  it("leaves nothing of a private key whose start the cut has dropped", () => {
    const body = `${"A".repeat(64)}\n`.repeat(400);
    const text = `${"lead ".repeat(8_000)}-----BEGIN RSA PRIVATE KEY-----\n${body}-----END RSA PRIVATE KEY-----\nafter the key`;
    const cut = text.length - 20_000;
    const at = text.indexOf(body);
    expect(cut > at && cut < at + body.length).toBe(true);
    const out = cleanTail(text, 500);
    expect(out).not.toContain("AAAA");
    expect(out.endsWith("after the key")).toBe(true);
  });

  it("leaves nothing of a cut-off private key whose end line never comes", () => {
    // The output stops inside the key: no end line follows its last lines.
    const body = Array.from({ length: 400 }, (_, i) => `${String(i).padStart(3, "0")}${"S2V5bWF0ZXJpYWw".repeat(5)}`.slice(0, 64));
    const key = `-----BEGIN RSA PRIVATE KEY-----\n${body.join("\n")}\nU2hvcnQ=`;
    for (const after of ["", "\nError: the job was cancelled"]) {
      const out = cleanTail(`${"lead ".repeat(8_000)}${key}${after}`, 500);
      expect(out).not.toContain("S2V5bWF0ZXJpYWw");
      expect(out).not.toContain("U2hvcnQ");
      expect(out).toBe(after === "" ? "…" : "…Error: the job was cancelled");
    }
    // As a GitHub Actions log prints it, each line after its time.
    const timed = key
      .split("\n")
      .map((line, i) => `2026-12-05T10:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.1234567Z ${line}`)
      .join("\n");
    expect(cleanTail(`${"lead ".repeat(8_000)}${timed}`, 500)).toBe("…");

    // The start of a cut text is taken off only as far as it looks like a key's body.
    expect(withoutCutKey(`${body.slice(0, 3).join("\n")}\nU2hvcnQ=\nRun tests`)).toBe("Run tests");
    expect(withoutCutKey(`Q0\n${body[0]}\nnext line`)).toBe("next line");
    expect(withoutCutKey("Done\nRun tests")).toBe("Done\nRun tests");
    expect(withoutCutKey("ok\nfine\nthe rest")).toBe("ok\nfine\nthe rest");
    expect(withoutCutKey(`a line with words\n${body[0]}`)).toBe(`a line with words\n${body[0]}`);
    expect(withoutCutKey(`${body[0]}\n${body[1]}`)).toBe("");
    // A key's end line with no begin line before it: all of it up to there goes, as before.
    expect(withoutCutKey(`${body[0]}\n-----END RSA PRIVATE KEY-----\nafter`)).toBe("\nafter");
  });

  it("leaves nothing of a cut-off encrypted key, wherever in its header the cut falls", () => {
    // An encrypted PEM key's body comes after two header lines and a blank line.
    const body = Array.from({ length: 300 }, (_, i) => `${String(i).padStart(3, "0")}${"RW5jcnlwdGVk+/".repeat(5)}`.slice(0, 64));
    const lines = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "Proc-Type: 4,ENCRYPTED",
      "DEK-Info: AES-128-CBC,3F17F5316E2BAC89A3F3E8C2D2A1A1B2",
      "",
      ...body,
      "U2hvcnQ=",
    ];
    // As printed, and as a GitHub Actions log prints it, each line after its time.
    const timed = lines.map((line, i) => `2026-12-06T09:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.1234567Z ${line}`);
    for (const key of [lines.join("\n"), timed.join("\n")]) {
      // Every cut from inside the begin line to inside the body's first line, with no end line after.
      const second = key.indexOf("\n", key.indexOf(body[0]!));
      for (let from = 1; from < second; from++) {
        const out = withoutCutKey(`${key.slice(from)}\nError: the job was cancelled`);
        expect(out, `cut at ${from}`).toBe("Error: the job was cancelled");
      }
      // Through the whole tail: the piece kept may start anywhere in the header.
      for (let shift = 0; shift < 200; shift += 3) {
        const out = cleanTail(`${"lead ".repeat(8_000)}${key}\nError: ${"x".repeat(shift)}`, 500);
        expect(out, `shift ${shift}`).not.toContain("RW5jcnlwdGVk");
        expect(out, `shift ${shift}`).not.toContain("U2hvcnQ");
      }
    }
    // Header lines alone, or ones a key's body does not follow, are left as they are.
    expect(withoutCutKey("Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,3F17\n\nRun tests")).toBe(
      "Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,3F17\n\nRun tests",
    );
    expect(withoutCutKey(`a line with words\n\n${body[0]}\nmore output`)).toBe("more output");
    expect(withoutCutKey(`a line with words\n${body[0]}\nmore output`)).toBe(`a line with words\n${body[0]}\nmore output`);
  });

  it("cleans hostile text for the newer shapes in good time", () => {
    for (const hostile of [
      "password=".repeat(300_000),
      "-----BEGIN RSA PRIVATE KEY-----".repeat(100_000),
      `"-----BEGIN RSA PRIVATE KEY-----${"x".repeat(50)}"`.repeat(30_000),
      "https://a:".repeat(300_000),
      `tokentoken${"-".repeat(18)}`.repeat(100_000),
    ]) {
      const before = Date.now();
      redact(hostile, ["a-known-secret-value"]);
      cleanTail(hostile, 3_000, ["a-known-secret-value"]);
      expect(Date.now() - before, hostile.slice(0, 30)).toBeLessThan(3_000);
    }
  });

  it("keeps the start of a long text, cut between words", () => {
    expect(head("short", 10)).toBe("short");
    expect(head("one two three four", 9)).toBe("one two…");
    expect(head(`start ghs_${"Q".repeat(60)}`, 30)).toBe("start…");
    expect(head("Q".repeat(50), 10)).toBe("…");
  });
});

describe("a part of a secret", () => {
  const secret = `k${"9fQ2xY7kLm".repeat(3)}Zt`;
  it("is taken out when eight or more of its characters run together", () => {
    expect(redactPieces(`refused, ending ${secret.slice(-12)}.`, [secret])).toBe("refused, ending [redacted].");
    expect(redactPieces(`a ${secret.slice(3, 11)} b ${secret}`, [secret])).toBe("a [redacted] b [redacted]");
  });
  it("leaves a shorter run, and text with none, as it was", () => {
    expect(redactPieces(`ends ${secret.slice(-4)}`, [secret])).toBe(`ends ${secret.slice(-4)}`);
    expect(redactPieces("nothing here", [secret, undefined, "short"])).toBe("nothing here");
  });
});
