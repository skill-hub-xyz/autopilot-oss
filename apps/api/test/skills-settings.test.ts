import { describe, expect, it } from "vitest";
import {
  repositories,
  SKILLS_SAID,
  SKILLS_SETTINGS_KEY,
  bindingsRefusal,
  defaultRepoSkillSettings,
  defaultRunSkills,
  repoFullName,
  signRunToken,
  signSession,
  type CodeClaims,
  type RepoSkillSettings,
  type RunInput,
  type SessionClaims,
  type SkillsSettingsData,
} from "@autopilot/core";
import type { Deps, ObjectStorePort } from "../src/ports";
import { UNREADABLE_NOTE, runSkillsFor, skillsFor } from "../src/skill-settings";
import { STAMP_KEY } from "../src/stamp";
import type { ConditionalObjects } from "../src/web/settings/lease";
import { SKILLS_BUSY } from "../src/web/settings/skills";
import { SKILLS_STALE } from "@autopilot/core";
import { ISSUE_ID, NOW, REPO, RUN_KEY, checkedKey, http, httpEvent, noted, setup, type World } from "./world";

/**
 * Settings → Skills: the one document of every repository's settings, its two routes, and
 * what a run's input carries from it. The bucket is a map here, with S3's conditional writes.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const AT = new Date(NOW).toISOString();
const [BACKEND, MOBILE, WEB] = repositories().map(repoFullName) as [string, string, string];

const sessionFor = (change: Partial<SessionClaims> = {}) => signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600, ...change }, RUN_KEY);
const asApp = (method: string, path: string, body?: unknown, token: string | null = sessionFor()) =>
  httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
    origin: ORIGIN,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  });

/** The bucket as a map, with an ETag for each object. `between` runs after each tagged read. */
function bucket(deps: Deps) {
  const kept = new Map<string, { value: unknown; etag: string }>();
  let version = 0;
  const state = { failing: false, between: null as null | (() => void), conditional: [] as string[] };
  const put = (key: string, value: unknown) => kept.set(checkedKey(key), { value: structuredClone(value), etag: `"v${++version}"` });
  const objects: ObjectStorePort & ConditionalObjects = {
    getJson: async (key) => {
      if (state.failing && checkedKey(key) !== STAMP_KEY) throw new Error("S3 refused the read");
      return structuredClone(kept.get(key)?.value) ?? null;
    },
    putJson: async (key, value) => {
      // The change stamp has no version of its own here: the versions are the settings'.
      if (checkedKey(key) === STAMP_KEY) return void kept.set(key, { value: structuredClone(value), etag: "stamp" });
      put(key, value);
    },
    getJsonTagged: async (key) => {
      checkedKey(key);
      if (state.failing) throw new Error("S3 refused the read");
      const got = kept.get(key);
      const answer = got ? { value: structuredClone(got.value), etag: got.etag } : null;
      // Between reads of the settings themselves: the imported skills' record is read beside them.
      if (key === SKILLS_SETTINGS_KEY) state.between?.();
      return answer;
    },
    putJsonIf: async (key, value, condition) => {
      const got = kept.get(checkedKey(key));
      const ok = "ifNoneMatch" in condition ? got === undefined : got?.etag === condition.ifMatch;
      state.conditional.push(`${key} ${"ifNoneMatch" in condition ? "if-none-match" : `if-match ${condition.ifMatch}`} ${ok ? "written" : "refused"}`);
      if (!ok) return null;
      put(key, value);
      return kept.get(key)!.etag;
    },
    uploadUrl: async (key) => (checkedKey(key), "https://example.com/upload"),
    downloadUrl: async (key) => (checkedKey(key), "https://example.com/download"),
  };
  deps.ui.objects = objects;
  return { kept, put, state, get: (key: string) => kept.get(key)?.value };
}

const ready = () => {
  const world = setup({ web: WEB_ON, person: ADMIN });
  return { ...world, s3: bucket(world.deps) };
};

const bodyOf = <T = any>(response: { body: string }) => JSON.parse(response.body) as T;

const getSkills = async (deps: Deps) => {
  const response = await http(asApp("GET", "/api/settings/skills"), deps);
  return { status: response.statusCode, body: bodyOf<SkillsSettingsData & { error?: string }>(response) };
};
/** Saves as an open page does: with the row's revision as it was read just before, unless the body gives one. */
const saveSkills = async (deps: Deps, body: unknown) => {
  let sent = body;
  if (typeof body === "object" && body !== null && !("revision" in body) && typeof (body as { repo?: unknown }).repo === "string") {
    const repo = (body as { repo: string }).repo.toLowerCase();
    const read = await getSkills(deps);
    sent = { ...body, revision: read.body.repos?.find((row) => row.repo.toLowerCase() === repo)?.revision ?? null };
  }
  const response = await http(asApp("PUT", "/api/settings/skills", sent), deps);
  return { status: response.statusCode, body: bodyOf<SkillsSettingsData & { error?: string }>(response) };
};

const changed = (change: Partial<RepoSkillSettings> = {}): RepoSkillSettings => ({ ...defaultRepoSkillSettings(), ...change });

describe("Settings → Skills, kept", () => {
  it("answers every repository with the defaults while nothing is kept", async () => {
    const { deps } = ready();
    const { status, body } = await getSkills(deps);
    expect(status).toBe(200);
    expect(body.canSave).toBe(true);
    expect(body.whyNot).toBeNull();
    expect(body.library.map((skill) => skill.name)).toEqual(["ap-feature"]);
    expect(body.repos).toEqual(
      repositories().map((target) => ({
        repo: repoFullName(target),
        key: target.key,
        settings: defaultRepoSkillSettings(),
        savedBy: null,
        savedAt: null,
        revision: expect.any(String),
      })),
    );
    expect(await skillsFor(deps, WEB)).toEqual(defaultRepoSkillSettings());
  });

  it("keeps a save for its repository only, and answers the tab read again", async () => {
    const { deps, s3 } = ready();
    const settings = changed({ invariants: "docs/invariants.md", sameKindAllowed: true, bindings: { ...defaultRepoSkillSettings().bindings, author: { model: "claude-sonnet-5-5", effort: "high" }, codeReviewer: { model: "default", effort: "xhigh" } } });
    const saved = await saveSkills(deps, { repo: WEB, settings });
    expect(saved.status).toBe(200);
    expect(saved.body.repos.find((row) => row.repo === WEB)).toEqual({ repo: WEB, key: "web", settings, savedBy: "octo-cat", savedAt: AT, revision: expect.any(String) });
    expect(saved.body.repos.find((row) => row.repo === BACKEND)?.settings).toEqual(defaultRepoSkillSettings());
    expect(s3.get(SKILLS_SETTINGS_KEY)).toEqual({ v: 1, repos: { [WEB.toLowerCase()]: { ...settings, by: "octo-cat", at: AT } } });
    expect(s3.state.conditional).toEqual([`${SKILLS_SETTINGS_KEY} if-none-match written`]);
    // The next read, and every run from now, go by it.
    expect((await getSkills(deps)).body).toEqual(saved.body);
    expect(await skillsFor(deps, WEB)).toEqual(settings);
    expect(await skillsFor(deps, WEB.toUpperCase())).toEqual(settings);
    expect(await skillsFor(deps, MOBILE)).toEqual(defaultRepoSkillSettings());
    // A change any open page shows: the stamp moves.
    expect(s3.get(STAMP_KEY)).toBeDefined();
    expect(noted(deps).at(-1)).toBe(`PUT /api/settings/skills | octo-cat saved the skills of ${WEB}`);
  });

  it("keeps the reviewers' copy switched on for its repository only, and off as nothing at all", async () => {
    const { deps, s3 } = ready();
    const on = changed({ reviewersReadRepository: true });
    const saved = await saveSkills(deps, { repo: WEB, settings: on });
    expect(saved.status).toBe(200);
    expect(saved.body.repos.find((row) => row.repo === WEB)?.settings.reviewersReadRepository).toBe(true);
    expect(saved.body.repos.find((row) => row.repo === BACKEND)?.settings).not.toHaveProperty("reviewersReadRepository");
    expect(s3.get(SKILLS_SETTINGS_KEY)).toMatchObject({ repos: { [WEB.toLowerCase()]: { reviewersReadRepository: true } } });
    // What every run of the repository goes by from now.
    expect(await skillsFor(deps, WEB)).toMatchObject({ reviewersReadRepository: true });
    // Switched off again: kept as the defaults keep it, with no field.
    const off = await saveSkills(deps, { repo: WEB, settings: changed({ reviewersReadRepository: false }) });
    expect(off.status).toBe(200);
    expect(off.body.repos.find((row) => row.repo === WEB)?.settings).not.toHaveProperty("reviewersReadRepository");
    expect((s3.get(SKILLS_SETTINGS_KEY) as { repos: Record<string, object> }).repos[WEB.toLowerCase()]).not.toHaveProperty("reviewersReadRepository");
    expect(await skillsFor(deps, WEB)).not.toHaveProperty("reviewersReadRepository");
  });

  it("writes only over the version it read: a save of another repository in between is kept", async () => {
    const { deps, s3 } = ready();
    expect((await saveSkills(deps, { repo: WEB, settings: changed({ invariants: "RULES.md" }) })).status).toBe(200);
    const { revision } = (await getSkills(deps)).body.repos.find((row) => row.repo === BACKEND)!;
    let once = true;
    s3.state.between = () => {
      if (!once) return;
      once = false;
      const doc = s3.get(SKILLS_SETTINGS_KEY) as { v: 1; repos: Record<string, unknown> };
      s3.put(SKILLS_SETTINGS_KEY, { ...doc, repos: { ...doc.repos, [MOBILE.toLowerCase()]: { ...changed({ invariants: "docs/app-rules.md" }), by: "other-dev", at: AT } } });
    };
    const saved = await saveSkills(deps, { repo: BACKEND, settings: changed({ invariants: "docs/invariants.md" }), revision });
    expect(saved.status).toBe(200);
    expect(s3.state.conditional.slice(1)).toEqual([`${SKILLS_SETTINGS_KEY} if-match "v1" refused`, `${SKILLS_SETTINGS_KEY} if-match "v2" written`]);
    expect(saved.body.repos.map((row) => row.settings.invariants)).toEqual(["docs/invariants.md", "docs/app-rules.md", "RULES.md"]);
    expect(saved.body.repos.map((row) => row.savedBy)).toEqual(["octo-cat", "other-dev", "octo-cat"]);
  });

  it("refuses a save over settings of its repository saved since the page read them, and writes nothing", async () => {
    const { deps, s3 } = ready();
    const read = (await getSkills(deps)).body.repos.find((row) => row.repo === WEB)!;
    // Two pages open on the same settings: one changes the author, the other the invariants file.
    const first = await saveSkills(deps, { repo: WEB, settings: changed({ invariants: "RULES.md" }), revision: read.revision });
    expect(first.status).toBe(200);
    const kept = s3.get(SKILLS_SETTINGS_KEY);
    const second = await saveSkills(deps, { repo: WEB, settings: changed({ sameKindAllowed: true }), revision: read.revision });
    expect(second).toEqual({ status: 409, body: { error: SKILLS_STALE } });
    expect(s3.get(SKILLS_SETTINGS_KEY)).toEqual(kept);
    // A page from before revisions, or one that sends none, is refused the same way.
    expect(await saveSkills(deps, { repo: WEB, settings: changed({ sameKindAllowed: true }), revision: null })).toEqual({ status: 409, body: { error: SKILLS_STALE } });
    expect(await saveSkills(deps, { repo: WEB, settings: changed({ sameKindAllowed: true }), revision: undefined })).toEqual({ status: 409, body: { error: SKILLS_STALE } });
    expect(s3.get(SKILLS_SETTINGS_KEY)).toEqual(kept);
    // The revision the save answered is the one the next read gives, and it saves.
    const answered = first.body.repos.find((row) => row.repo === WEB)!.revision;
    expect((await getSkills(deps)).body.repos.find((row) => row.repo === WEB)!.revision).toBe(answered);
    expect(answered).not.toBe(read.revision);
    expect((await saveSkills(deps, { repo: WEB, settings: changed({ invariants: "RULES.md", sameKindAllowed: true }), revision: answered })).status).toBe(200);
    // Another repository's revision has not moved.
    expect((await getSkills(deps)).body.repos.find((row) => row.repo === BACKEND)!.revision).toBe((await getSkills(deps)).body.repos.find((row) => row.repo === MOBILE)!.revision);
  });

  it("refuses a save that loses its write to a save of the same repository, and retries one that loses to another's", async () => {
    const { deps, s3 } = ready();
    const read = (await getSkills(deps)).body.repos.find((row) => row.repo === WEB)!;
    let once = true;
    s3.state.between = () => {
      if (!once) return;
      once = false;
      s3.put(SKILLS_SETTINGS_KEY, { v: 1, repos: { [WEB.toLowerCase()]: { ...changed({ invariants: "docs/theirs.md" }), by: "other-dev", at: AT } } });
    };
    const saved = await saveSkills(deps, { repo: WEB, settings: changed({ sameKindAllowed: true }), revision: read.revision });
    expect(saved).toEqual({ status: 409, body: { error: SKILLS_STALE } });
    expect(s3.get(SKILLS_SETTINGS_KEY)).toMatchObject({ repos: { [WEB.toLowerCase()]: { invariants: "docs/theirs.md", by: "other-dev" } } });
  });

  it("tells a second writer that keeps losing to read again, and writes nothing", async () => {
    const { deps, s3 } = ready();
    s3.state.between = () => s3.put(SKILLS_SETTINGS_KEY, { v: 1, repos: {} });
    const saved = await saveSkills(deps, { repo: WEB, settings: changed({ invariants: "RULES.md" }) });
    expect(saved).toEqual({ status: 409, body: { error: SKILLS_BUSY } });
    expect(s3.state.conditional.every((line) => line.endsWith("refused"))).toBe(true);
    expect(s3.get(SKILLS_SETTINGS_KEY)).toEqual({ v: 1, repos: {} });
  });

  it("gives every repository the defaults when the document cannot be read, says why, and the next save writes over it", async () => {
    const { deps, s3 } = ready();
    s3.put(SKILLS_SETTINGS_KEY, { v: 1, repos: { [WEB.toLowerCase()]: { off: "all of them" } } });
    expect(await skillsFor(deps, WEB)).toEqual(defaultRepoSkillSettings());
    expect(noted(deps).at(-1)).toBe(`Settings → Skills | ${UNREADABLE_NOTE}`);
    expect((await getSkills(deps)).body.repos.every((row) => row.savedBy === null)).toBe(true);
    expect(await runSkillsFor(deps, WEB, "ap-feature")).toEqual(defaultRunSkills("ap-feature"));

    const saved = await saveSkills(deps, { repo: MOBILE, settings: changed({ invariants: "RULES.md" }) });
    expect(saved.status).toBe(200);
    expect(Object.keys((s3.get(SKILLS_SETTINGS_KEY) as { repos: object }).repos)).toEqual([MOBILE.toLowerCase()]);
  });

  it("gives the defaults when the bucket fails, and never throws", async () => {
    const { deps, s3 } = ready();
    expect((await saveSkills(deps, { repo: WEB, settings: changed({ invariants: "RULES.md" }) })).status).toBe(200);
    s3.state.failing = true;
    expect(await skillsFor(deps, WEB)).toEqual(defaultRepoSkillSettings());
    expect(noted(deps).at(-1)).toMatch(new RegExp(`^Settings → Skills \\| the settings could not be read, so ${WEB} has the defaults`));
    const read = await getSkills(deps);
    expect(read.status).toBe(502);
    expect(read.body).toEqual({ error: "upstream", connector: "AWS" });
  });

  it("without a bucket, shows the defaults read-only and refuses a save", async () => {
    const { deps } = ready();
    deps.ui.objects = null;
    const read = await getSkills(deps);
    expect(read.body.canSave).toBe(false);
    expect(read.body.whyNot).toBe(SKILLS_SAID.noBucket);
    expect(await saveSkills(deps, { repo: WEB, settings: changed() })).toEqual({ status: 409, body: { error: SKILLS_SAID.noBucket } });
    expect(await skillsFor(deps, WEB)).toEqual(defaultRepoSkillSettings());
  });
});

describe("Settings → Skills, refused", () => {
  const refusal = async (body: unknown) => {
    const { deps, s3 } = ready();
    const saved = await saveSkills(deps, body);
    expect(saved.status).toBe(400);
    expect(s3.get(SKILLS_SETTINGS_KEY)).toBeUndefined();
    return saved.body.error;
  };
  const defaults = defaultRepoSkillSettings();

  it("refuses each wrong save with the contract's sentence, word for word", async () => {
    expect(await refusal("not json")).toBe(SKILLS_SAID.unreadable);
    expect(await refusal({ repo: WEB })).toBe(SKILLS_SAID.unreadable);
    expect(await refusal({ repo: "example-org/elsewhere", settings: defaults })).toBe(SKILLS_SAID.noRepo);
    expect(await refusal({ repo: WEB, settings: { ...defaults, off: ["ap-gone"] } })).toBe(SKILLS_SAID.unknownSkill);
    expect(await refusal({ repo: WEB, settings: { ...defaults, defaultSkill: "ap-gone" } })).toBe(SKILLS_SAID.unknownSkill);
    expect(await refusal({ repo: WEB, settings: { ...defaults, off: ["ap-feature"] } })).toBe(SKILLS_SAID.defaultOff);
    for (const invariants of ["../secrets.md", ".git/config", "docs/../../x.md", "/etc/passwd", `${"a".repeat(201)}`, ""]) {
      expect(await refusal({ repo: WEB, settings: { ...defaults, invariants } })).toBe(SKILLS_SAID.invariants);
    }
    expect(await refusal({ repo: WEB, settings: { ...defaults, bindings: { ...defaults.bindings, planReviewer: { model: "default", effort: "max" } } } })).toBe(SKILLS_SAID.bindings);
    expect(await refusal({ repo: WEB, settings: { ...defaults, bindings: { ...defaults.bindings, author: { model: "default", effort: "high" } } } })).toBe(SKILLS_SAID.bindings);
    for (const odd of ["true", 1, null]) {
      expect(await refusal({ repo: WEB, settings: { ...defaults, reviewersReadRepository: odd } })).toBe(SKILLS_SAID.unreadable);
    }
  });

  it("never lets the judge be the author, whatever the same-kind switch says", async () => {
    const sonnetReviews = { ...defaults.bindings, codeReviewer: { model: "claude-sonnet-5-5", effort: "high" } };
    const ownModel = { ...defaults.bindings, planReviewer: { model: defaults.bindings.author.model, effort: "high" } };
    expect(await refusal({ repo: WEB, settings: { ...defaults, bindings: sonnetReviews } })).toBe(bindingsRefusal(sonnetReviews, false));
    expect(bindingsRefusal(sonnetReviews, false)).toBe(
      "The code reviewer is a Claude model, like the author. A reviewer must be a different kind of model, unless this repository allows the same kind.",
    );
    expect(await refusal({ repo: WEB, settings: { ...defaults, sameKindAllowed: true, bindings: ownModel } })).toBe(
      "The plan reviewer is the same model as the author. A reviewer must never judge its own work: pick another model.",
    );
    // Allowed the same kind, Claude still cannot review yet.
    expect(await refusal({ repo: WEB, settings: { ...defaults, sameKindAllowed: true, bindings: sonnetReviews } })).toBe(
      "Claude cannot review yet: bind the code reviewer to Codex.",
    );
  });

  it("is for a signed-in person only", async () => {
    const { deps } = ready();
    expect((await http(asApp("GET", "/api/settings/skills", undefined, null), deps)).statusCode).toBe(401);
    expect((await http(asApp("PUT", "/api/settings/skills", { repo: WEB, settings: defaults }, null), deps)).statusCode).toBe(401);
  });
});

describe("a run's input, from Settings → Skills", () => {
  const claims = (): CodeClaims => ({
    v: 1,
    runId: "bbbbbbbbbbbb",
    issueId: ISSUE_ID,
    issueKey: "ENG-42",
    repo: REPO,
    branch: "autopilot/eng-42-replace-manifest-placeholders",
    exp: NOW / 1000 + 3600,
  });
  const inputOf = async (deps: Deps): Promise<RunInput> => {
    const token = signRunToken(claims(), RUN_KEY);
    const answer = await http(httpEvent("POST", "/runs/input", "", { authorization: `Bearer ${token}` }), deps);
    expect(answer.statusCode).toBe(200);
    return JSON.parse(answer.body) as RunInput;
  };

  it("carries the repository's settings as they are when the run starts", async () => {
    const { deps } = ready();
    expect((await inputOf(deps)).skills).toEqual(defaultRunSkills(null));
    const settings = changed({ invariants: "docs/invariants.md", bindings: { ...defaultRepoSkillSettings().bindings, author: { model: "claude-sonnet-5-5", effort: "high" } } });
    expect((await saveSkills(deps, { repo: REPO, settings })).status).toBe(200);
    expect((await inputOf(deps)).skills).toEqual({ ...settings, picked: null });
    // A save after the start changes no input given already; the next start goes by it.
    const later = changed({ invariants: "RULES.md" });
    expect((await saveSkills(deps, { repo: REPO, settings: later })).status).toBe(200);
    expect((await inputOf(deps)).skills).toEqual({ ...later, picked: null });
  });
});
