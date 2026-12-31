import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  SKILLS_SAID,
  SKILLS_SETTINGS_KEY,
  chooseSkill,
  defaultRepoSkillSettings,
  repoSkillsKey,
  signRunToken,
  signSession,
  verifyRunToken,
  type CodeClaims,
  type KeptSession,
  type RepoSkillSettings,
  type RunInput,
  type RunSkills,
  type SessionClaims,
  type SkillsSettingsData,
} from "@autopilot/core";
import { handle } from "../src/handler";
import * as say from "../src/messages";
import type { Deps, ObjectStorePort, StartJob } from "../src/ports";
import { runSettingsOf, settingsForRun } from "../src/claude-choice";
import { keptKey } from "../src/resume";
import type { StartOutcome } from "../src/start";
import type { ConditionalObjects } from "../src/web/settings/lease";
import { BASE, BRANCH, ISSUE_ID, NOW, REPO, RUN_KEY, checkedKey, http, httpEvent, noted, setup, type World } from "./world";

/**
 * Where Settings → Skills meets the library reaching a run: what is saved in Settings
 * is what the Send sheet starts from, what a run is given and written by, and what a run that
 * picks its session up again keeps.
 */

const EARLIER = "aaaaaaaaaaaa";
const TASK_ID = "0123abcd0123abcd0123abcd0123abcd";
const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const KEPT: KeptSession = {
  sessionId: "0f1e2d3c-4b5a-4968-8776-655443322110",
  base: "a".repeat(40),
  folder: "run-Ab12cd",
  session: { bytes: 2_000, sha256: "b".repeat(64) },
  patch: null,
};

const startJob: StartJob = {
  kind: "start",
  candidate: { issueId: ISSUE_ID, action: "update", previousLabelIds: ["label-bug"] },
  deliveryId: "delivery-1",
  baseUrl: BASE,
  receivedAt: NOW,
};
const start = async (deps: Deps) => (await handle(startJob, deps)) as StartOutcome;
const asWorker = (token: string, path: string, body?: unknown) =>
  httpEvent("POST", path, body === undefined ? "" : JSON.stringify(body), { authorization: `Bearer ${token}` });
const sessionFor = (change: Partial<SessionClaims> = {}) => signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600, ...change }, RUN_KEY);
const asApp = (method: string, path: string, body?: unknown) =>
  httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
    origin: ORIGIN,
    authorization: `Bearer ${sessionFor()}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  });
const codeClaims = (): CodeClaims => ({ v: 1, runId: EARLIER, issueId: ISSUE_ID, issueKey: "ENG-42", repo: REPO, branch: BRANCH, exp: NOW / 1000 + 3600 });

/** The bucket as a map, with S3's conditional writes, as Settings → Skills writes it. */
function bucket(deps: Deps) {
  const kept = new Map<string, { value: unknown; etag: string }>();
  let version = 0;
  const put = (key: string, value: unknown) => kept.set(checkedKey(key), { value: structuredClone(value), etag: `"v${++version}"` });
  const objects: ObjectStorePort & ConditionalObjects = {
    getJson: async (key) => structuredClone(kept.get(checkedKey(key))?.value) ?? null,
    putJson: async (key, value) => void put(key, value),
    getJsonTagged: async (key) => {
      const got = kept.get(checkedKey(key));
      return got ? { value: structuredClone(got.value), etag: got.etag } : null;
    },
    putJsonIf: async (key, value, condition) => {
      const got = kept.get(checkedKey(key));
      const ok = "ifNoneMatch" in condition ? got === undefined : got?.etag === condition.ifMatch;
      if (!ok) return null;
      put(key, value);
      return kept.get(key)!.etag;
    },
    uploadUrl: async (key) => `https://example-bucket.s3.amazonaws.com/${checkedKey(key)}?signed-put`,
    downloadUrl: async (key) => `https://example-bucket.s3.amazonaws.com/${checkedKey(key)}?signed-get`,
  };
  deps.ui.objects = objects;
  return { put, get: (key: string) => kept.get(key)?.value };
}

const ready = (change: Partial<Parameters<typeof setup>[0]> = {}) => {
  const world = setup({ web: WEB_ON, person: ADMIN, ...change });
  return { ...world, s3: bucket(world.deps) };
};

const authored = (model: string, effort: string, change: Partial<RepoSkillSettings> = {}): RepoSkillSettings => ({
  ...defaultRepoSkillSettings(),
  bindings: { ...defaultRepoSkillSettings().bindings, author: { model, effort } },
  ...change,
});

/** Saves a repository's settings as a person does, in Settings → Skills. */
const save = async (deps: Deps, settings: RepoSkillSettings, repo = REPO) => {
  const read = JSON.parse((await http(asApp("GET", "/api/settings/skills"), deps)).body) as SkillsSettingsData;
  const revision = read.repos.find((row) => row.repo.toLowerCase() === repo.toLowerCase())?.revision ?? null;
  const answer = await http(asApp("PUT", "/api/settings/skills", { repo, settings, revision }), deps);
  expect(answer.statusCode, answer.body).toBe(200);
};
const inputOf = async (deps: Deps, token: string): Promise<RunInput> => {
  const answer = await http(asWorker(token, "/runs/input"), deps);
  expect(answer.statusCode, answer.body).toBe(200);
  return JSON.parse(answer.body) as RunInput;
};
const envOf = (launch: { environment: Record<string, string> }) => ({
  model: launch.environment.AUTOPILOT_CLAUDE_MODEL,
  effort: launch.environment.AUTOPILOT_CLAUDE_EFFORT,
});
const runOf = (deliveryId: string) => createHash("sha256").update(`${deliveryId}\n${ISSUE_ID}`).digest("hex").slice(0, 12);

describe("a ticket sent without a pick", () => {
  it("is written by the repository's author binding, and the pick of a person still wins", async () => {
    const { deps, launches, comments } = ready();
    await save(deps, authored("claude-sonnet-5-6", "high"));
    expect(await start(deps)).toMatchObject({ outcome: "started" });
    expect(envOf(launches[0]!)).toEqual({ model: "claude-sonnet-5-6", effort: "high" });
    // Its note, which the run page reads back, names the model that really writes.
    expect(comments.at(-1)).toContain("- Model: `claude-sonnet-5-6` at `high` effort");

    // A pick kept with the ticket, from the Send sheet, wins over the binding.
    const picked = ready();
    await save(picked.deps, authored("claude-sonnet-5-6", "high"));
    picked.s3.put("config/claude/ENG-42.json", { v: 1, model: "claude-haiku-5-5", effort: "low", by: "octo-cat", at: new Date(NOW).toISOString() });
    await start(picked.deps);
    expect(envOf(picked.launches[0]!)).toEqual({ model: "claude-haiku-5-5", effort: "low" });
  });

  it("is written by the product's default while nothing is saved", async () => {
    const { deps, launches } = ready();
    await start(deps);
    expect(envOf(launches[0]!)).toEqual({ model: "claude-opus-5-6", effort: "max" });
  });
});

describe("a run that picks its session up again", () => {
  /** A run before, that stopped with Claude's questions and kept its session with `skills`. */
  const parked = async (skills?: RunSkills) => {
    const world = ready();
    world.comments.push(say.startedComment({ repo: REPO, branch: BRANCH, runId: EARLIER, taskId: TASK_ID }));
    // Its worker keeps the session before it reports.
    const kept = await http(asWorker(signRunToken(codeClaims(), RUN_KEY), "/runs/resume", { ...KEPT, ...(skills ? { skills } : {}) }), world.deps);
    expect(kept.statusCode, kept.body).toBe(200);
    world.comments.push(
      say.resultComment(codeClaims(), {
        status: "blocked",
        summary: "Nobody answered Claude Code in the time Autopilot waits for a person, so the run stopped with its questions.",
        details: ["Which file is meant: a or b?"],
      }),
    );
    return world;
  };
  // The reviewers' copy, switched on then, travels with the kept skills as the rest does.
  const before = { ...authored("claude-sonnet-5-6", "high", { invariants: "docs/invariants.md" }), reviewersReadRepository: true, picked: null } satisfies RunSkills;
  const now = authored("claude-haiku-5-5", "low", { invariants: "RULES.md" });

  it("keeps the skills and the author it started with, whatever Settings says since", async () => {
    const { deps, launches, s3 } = await parked(before);
    expect(s3.get(keptKey(EARLIER))).toMatchObject({ skills: before });
    await save(deps, now);

    expect(await start(deps)).toMatchObject({ outcome: "started", runId: runOf("delivery-1") });
    const token = launches[0]!.environment.AUTOPILOT_RUN_TOKEN!;
    expect(verifyRunToken(token, RUN_KEY, NOW / 1000)).toMatchObject({ resumes: EARLIER });
    expect(envOf(launches[0]!)).toEqual({ model: "claude-sonnet-5-6", effort: "high" });
    const input = await inputOf(deps, token);
    expect(input.resume?.runId).toBe(EARLIER);
    expect(input.skills).toEqual(before);
  });

  it("reads the settings as they are when what was kept is from before, with no skills", async () => {
    const { deps, launches } = await parked();
    await save(deps, now);
    await start(deps);
    const token = launches[0]!.environment.AUTOPILOT_RUN_TOKEN!;
    expect(verifyRunToken(token, RUN_KEY, NOW / 1000)).toMatchObject({ resumes: EARLIER });
    expect(envOf(launches[0]!)).toEqual({ model: "claude-haiku-5-5", effort: "low" });
    expect((await inputOf(deps, token)).skills).toEqual({ ...now, picked: null });
  });

  it("keeps the session when its skills cannot be read, and leaves the skills out", async () => {
    const { deps, s3 } = ready();
    const answer = await http(
      asWorker(signRunToken(codeClaims(), RUN_KEY), "/runs/resume", { ...KEPT, skills: { off: "all" } }),
      deps,
    );
    // A save is never lost to its skills: the run that picks it up reads the settings as they are.
    expect(answer.statusCode).toBe(200);
    const kept = s3.get(keptKey(EARLIER)) as { sessionId?: string; skills?: unknown } | undefined;
    expect(kept?.sessionId).toBe(KEPT.sessionId);
    expect(kept?.skills).toBeUndefined();
  });
});

describe("a run's settings, read once as it starts", () => {
  const first = authored("claude-sonnet-5-6", "high", { invariants: "docs/invariants.md" });
  const later = authored("claude-haiku-5-5", "low", { invariants: "RULES.md" });

  it("are what its input gives, whatever is saved between its start and its input", async () => {
    const { deps, launches } = ready();
    await save(deps, first);
    await start(deps);
    expect(envOf(launches[0]!)).toEqual({ model: "claude-sonnet-5-6", effort: "high" });
    // Saved after the task started, before its worker asked for its input: from the next run on.
    await save(deps, later);
    const input = await inputOf(deps, launches[0]!.environment.AUTOPILOT_RUN_TOKEN!);
    expect(input.skills).toEqual({ ...first, picked: null });
    expect(input.settingsOf).toBe(runOf("delivery-1"));
  });

  it("are kept once, by the first of two passes for the run, and the other goes by them", async () => {
    const { deps } = ready();
    await save(deps, first);
    const run = { runId: runOf("delivery-1"), issueId: ISSUE_ID, ticketKey: "ENG-42", repo: REPO };
    const key = `transcripts/sessions/${run.runId}/settings.json`;
    const objects = deps.ui.objects as ObjectStorePort & ConditionalObjects;
    // Pass A has read no record and worked its settings out; before it keeps them, a save in
    // Settings → Skills, and pass B, start to end.
    let second: Awaited<ReturnType<typeof settingsForRun>> | undefined;
    let meddled = false;
    const meddle = async (written: string) => {
      if (written !== key || meddled) return;
      meddled = true;
      await save(deps, later);
      second = await settingsForRun(deps, run, undefined, { branch: BRANCH });
    };
    const putJson = objects.putJson.bind(objects);
    const putJsonIf = objects.putJsonIf.bind(objects);
    objects.putJson = async (written, value) => (await meddle(written), await putJson(written, value));
    objects.putJsonIf = async (written, value, condition) => (await meddle(written), await putJsonIf(written, value, condition));
    const firstPass = await settingsForRun(deps, run, undefined, { branch: BRANCH });
    expect(second!.claude).toEqual({ model: "claude-haiku-5-5", effort: "low" });
    // One record, the one kept first, and both passes go by it.
    expect(firstPass).toEqual(second);
    expect(await runSettingsOf(deps, run)).toEqual(second);
  });

  it("are those kept first by another pass, read again a few times when the read fails", async () => {
    const { deps } = ready();
    await save(deps, first);
    const run = { runId: runOf("delivery-1"), issueId: ISSUE_ID, ticketKey: "ENG-42", repo: REPO };
    const key = `transcripts/sessions/${run.runId}/settings.json`;
    const kept = await settingsForRun(deps, run, undefined, { branch: BRANCH });
    await save(deps, later);
    const objects = deps.ui.objects as ObjectStorePort & ConditionalObjects;
    const getJson = objects.getJson.bind(objects);
    let failing = 0;
    objects.getJson = async (read) => {
      if (read === key && failing > 0) {
        failing -= 1;
        throw new Error("SlowDown");
      }
      return await getJson(read);
    };
    const waits: number[] = [];
    deps.sleep = async (ms: number) => void waits.push(ms);
    // Its own read, and the first two reads after its write lost, fail: the third finds the record.
    failing = 3;
    expect(await settingsForRun(deps, run, undefined, { branch: BRANCH })).toEqual(kept);
    expect(waits).toEqual([200, 400]);

    // Never read: it goes by its own, as a run from before would, and says so for the self-check.
    failing = 100;
    waits.length = 0;
    expect((await settingsForRun(deps, run, undefined, { branch: BRANCH })).claude).toEqual({ model: "claude-haiku-5-5", effort: "low" });
    expect(waits).toEqual([200, 400, 800]);
    expect(noted(deps).some((line) => line.includes(`the settings run ${run.runId} keeps could not be read`))).toBe(true);
  });

  it("are kept with a plain write by a bucket without conditional writes, as before", async () => {
    const { deps } = ready();
    await save(deps, first);
    const objects = deps.ui.objects as ObjectStorePort & Partial<ConditionalObjects>;
    deps.ui.objects = { getJson: objects.getJson, putJson: objects.putJson, uploadUrl: objects.uploadUrl, downloadUrl: objects.downloadUrl } as ObjectStorePort;
    const run = { runId: runOf("delivery-1"), issueId: ISSUE_ID, ticketKey: "ENG-42", repo: REPO };
    const kept = await settingsForRun(deps, run, undefined, { branch: BRANCH });
    expect(kept.claude).toEqual({ model: "claude-sonnet-5-6", effort: "high" });
    expect(await runSettingsOf(deps, run)).toEqual(kept);
  });

  it("are read as they are now by a run started before they were kept", async () => {
    const { deps, launches, s3 } = ready();
    await save(deps, first);
    await start(deps);
    // As a run started by a control function from before: nothing kept.
    s3.put(`transcripts/sessions/${runOf("delivery-1")}/settings.json`, null);
    await save(deps, later);
    const input = await inputOf(deps, launches[0]!.environment.AUTOPILOT_RUN_TOKEN!);
    expect(input.skills).toEqual({ ...later, picked: null });
    expect(input.settingsOf).toBeUndefined();
  });

  it("follow a session picked up from the shared disk: the earlier run's author and settings", async () => {
    // Run A started with the first settings, and lost its worker before it kept its session.
    const { deps, launches, comments } = ready();
    await save(deps, first);
    await start(deps);
    const lost = runOf("delivery-1");
    comments.push(say.workerWentQuietComment(lost, { lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 137 }));
    await save(deps, later);

    // The run after goes on from A's last save on the shared disk, by A's settings.
    const again = await handle({ ...startJob, deliveryId: "delivery-2" }, deps) as StartOutcome;
    expect(again).toMatchObject({ outcome: "started" });
    const token = launches[1]!.environment.AUTOPILOT_RUN_TOKEN!;
    expect(verifyRunToken(token, RUN_KEY, NOW / 1000)).toMatchObject({ resumes: lost });
    expect(envOf(launches[1]!)).toEqual({ model: "claude-sonnet-5-6", effort: "high" });
    const input = await inputOf(deps, token);
    expect(input.resumeShared?.runId).toBe(lost);
    expect(input.skills).toEqual({ ...first, picked: null });
    expect(input.settingsOf).toBe(lost);
  });
});

describe("Settings → Skills, seen by the Send sheet and by a run", () => {
  it("starts the sheet's Model and Effort from the author binding saved, and the run goes by the same settings", async () => {
    const { deps, launches } = ready({ files: { site: {} } });
    const settings = authored("claude-sonnet-5-6", "high", { invariants: "docs/invariants.md" });
    await save(deps, settings);
    const list = JSON.parse((await http(asApp("GET", "/api/repos/web/skills"), deps)).body);
    expect(list.author).toEqual({ model: "claude-sonnet-5-6", effort: "high" });
    expect(list.defaultSkill).toBe(settings.defaultSkill);
    expect(list.library.map((skill: { name: string }) => skill.name)).toEqual(
      ["ap-feature"].filter((name) => !settings.off.includes(name)),
    );

    await start(deps);
    const input = await inputOf(deps, launches[0]!.environment.AUTOPILOT_RUN_TOKEN!);
    expect(input.skills).toEqual({ ...settings, picked: null });
    // The default saved is the one a run with no skill of the repository's falls back to.
    expect(chooseSkill(input.skills!, [], list.library.map((skill: { name: string }) => skill.name))).toMatchObject({
      skill: settings.defaultSkill,
      why: "default",
    });
  });

  it("says when what was kept cannot be read, and the next save clears it", async () => {
    const { deps, s3 } = ready();
    s3.put(SKILLS_SETTINGS_KEY, { v: 1, repos: { [repoSkillsKey(REPO)]: { off: "all of them" } } });
    const read = JSON.parse((await http(asApp("GET", "/api/settings/skills"), deps)).body) as SkillsSettingsData;
    expect(read.unreadable).toBe(true);
    expect(SKILLS_SAID.keptUnreadable).toBe("The saved settings could not be read, so every repository has the defaults until the next save.");
    await save(deps, authored("claude-sonnet-5-6", "high"));
    const after = JSON.parse((await http(asApp("GET", "/api/settings/skills"), deps)).body) as SkillsSettingsData;
    expect(after).not.toHaveProperty("unreadable");
  });
});

describe("a model no longer offered (Opus 5.5, Sonnet 5.5)", () => {
  const pickKey = "config/claude/ENG-42.json";
  const settingsKey = (runId: string) => `transcripts/sessions/${runId}/settings.json`;
  const run = { runId: runOf("delivery-1"), issueId: ISSUE_ID, ticketKey: "ENG-42", repo: REPO };
  const keptAs = (model: string) => ({ ...authored(model, "high", { invariants: "docs/invariants.md" }), picked: null }) satisfies RunSkills;

  it("kept as a ticket's pick starts its next run on the model that took its place, at the effort kept, and the pick stays as it was", async () => {
    const { deps, launches, comments, s3 } = ready();
    const kept = { v: 1, model: "claude-opus-5-5", effort: "high", skill: "ap-feature", by: "octo-cat", at: new Date(NOW - 7 * 86_400_000).toISOString() };
    s3.put(pickKey, kept);
    expect(await start(deps)).toMatchObject({ outcome: "started" });
    expect(envOf(launches[0]!)).toEqual({ model: "claude-opus-5-6", effort: "high" });
    expect(launches[0]!.environment.AUTOPILOT_CLAUDE_SKILL).toBe("ap-feature");
    expect(comments.at(-1)).toContain("- Model: `claude-opus-5-6` at `high` effort");
    expect(s3.get(pickKey)).toEqual(kept);
  });

  it("kept with a run's own settings is what that same run goes by, on a later pass or a restart", async () => {
    const { deps, launches, s3 } = ready();
    await save(deps, authored("claude-haiku-5-5", "low"));
    // Started before the upgrade: its settings were kept on Opus 5.5.
    const own = { v: 1, runId: run.runId, issueId: ISSUE_ID, repo: REPO, of: run.runId, skills: keptAs("claude-sonnet-5-5"), claude: { model: "claude-opus-5-5", effort: "max" }, picked: true };
    s3.put(settingsKey(run.runId), own);
    expect((await settingsForRun(deps, run, undefined, { branch: BRANCH })).claude).toEqual({ model: "claude-opus-5-5", effort: "max" });
    expect((await runSettingsOf(deps, run))?.skills.bindings.author).toEqual({ model: "claude-sonnet-5-5", effort: "high" });
    // A pass for this very run starts its task on what it kept, and its input says the same.
    await start(deps);
    expect(envOf(launches[0]!)).toEqual({ model: "claude-opus-5-5", effort: "max" });
    const input = await inputOf(deps, launches[0]!.environment.AUTOPILOT_RUN_TOKEN!);
    expect(input.skills?.bindings.author).toEqual({ model: "claude-sonnet-5-5", effort: "high" });
    expect(input.settingsOf).toBe(run.runId);
  });

  it("kept with the session a new run goes on from starts it on the model that took its place", async () => {
    const world = ready();
    world.comments.push(say.startedComment({ repo: REPO, branch: BRANCH, runId: EARLIER, taskId: TASK_ID }));
    const parked = await http(asWorker(signRunToken(codeClaims(), RUN_KEY), "/runs/resume", { ...KEPT, skills: keptAs("claude-sonnet-5-5") }), world.deps);
    expect(parked.statusCode, parked.body).toBe(200);
    world.comments.push(
      say.resultComment(codeClaims(), {
        status: "blocked",
        summary: "Nobody answered Claude Code in the time Autopilot waits for a person, so the run stopped with its questions.",
        details: ["Which file is meant: a or b?"],
      }),
    );
    await save(world.deps, authored("claude-haiku-5-5", "low"));

    expect(await start(world.deps)).toMatchObject({ outcome: "started" });
    const token = world.launches[0]!.environment.AUTOPILOT_RUN_TOKEN!;
    expect(verifyRunToken(token, RUN_KEY, NOW / 1000)).toMatchObject({ resumes: EARLIER });
    expect(envOf(world.launches[0]!)).toEqual({ model: "claude-sonnet-5-6", effort: "high" });
    const input = await inputOf(world.deps, token);
    expect(input.resume?.runId).toBe(EARLIER);
    expect(input.skills).toEqual(keptAs("claude-sonnet-5-6"));
    // What the session's run kept stays as it was: it is that run's record.
    expect((world.s3.get(keptKey(EARLIER)) as { skills: RunSkills }).skills.bindings.author.model).toBe("claude-sonnet-5-5");
  });

  it("kept with the settings of the run a new one goes on from starts it on the model that took its place", async () => {
    const { deps, launches, comments, s3 } = ready();
    const lost = runOf("delivery-1");
    s3.put(settingsKey(lost), { v: 1, runId: lost, issueId: ISSUE_ID, repo: REPO, of: lost, skills: keptAs("claude-sonnet-5-5"), claude: { model: "claude-sonnet-5-5", effort: "xhigh" }, picked: false });
    comments.push(say.startedComment({ repo: REPO, branch: BRANCH, runId: lost, taskId: TASK_ID }));
    comments.push(say.workerWentQuietComment(lost, { lastStatus: "STOPPED", stopCode: "EssentialContainerExited", exitCode: 137 }));

    expect(await handle({ ...startJob, deliveryId: "delivery-2" }, deps)).toMatchObject({ outcome: "started" });
    const token = launches[0]!.environment.AUTOPILOT_RUN_TOKEN!;
    expect(verifyRunToken(token, RUN_KEY, NOW / 1000)).toMatchObject({ resumes: lost });
    expect(envOf(launches[0]!)).toEqual({ model: "claude-sonnet-5-6", effort: "xhigh" });
    const input = await inputOf(deps, token);
    expect(input.skills?.bindings.author).toEqual({ model: "claude-sonnet-5-6", effort: "high" });
    expect(input.settingsOf).toBe(lost);
    // The lost run's own record still says what it used.
    expect((await runSettingsOf(deps, { runId: lost, issueId: ISSUE_ID, repo: REPO }))?.claude).toEqual({ model: "claude-sonnet-5-5", effort: "xhigh" });
  });

  it("saved as a repository's author shows and runs as the model that took its place, with nothing saved again", async () => {
    const { deps, launches, s3 } = ready({ files: { site: {} } });
    // Saved before the upgrade, as Settings kept it then.
    s3.put(SKILLS_SETTINGS_KEY, { v: 1, repos: { [repoSkillsKey(REPO)]: { ...authored("claude-opus-5-5", "max"), by: "octo-cat", at: new Date(NOW - 86_400_000).toISOString() } } });
    const read = JSON.parse((await http(asApp("GET", "/api/settings/skills"), deps)).body) as SkillsSettingsData;
    expect(read.repos.find((row) => row.repo.toLowerCase() === REPO.toLowerCase())?.settings.bindings.author).toEqual({ model: "claude-opus-5-6", effort: "max" });
    const list = JSON.parse((await http(asApp("GET", "/api/repos/web/skills"), deps)).body);
    expect(list.author).toEqual({ model: "claude-opus-5-6", effort: "max" });
    await start(deps);
    expect(envOf(launches[0]!)).toEqual({ model: "claude-opus-5-6", effort: "max" });
    expect((await inputOf(deps, launches[0]!.environment.AUTOPILOT_RUN_TOKEN!)).skills?.bindings.author).toEqual({ model: "claude-opus-5-6", effort: "max" });
    // Saving it as it shows changes nothing a person did not change.
    await save(deps, authored("claude-opus-5-5", "max"));
    const kept = s3.get(SKILLS_SETTINGS_KEY) as { repos: Record<string, RepoSkillSettings> };
    expect(kept.repos[repoSkillsKey(REPO)]!.bindings.author).toEqual({ model: "claude-opus-5-6", effort: "max" });
  });
});
