import { describe, expect, it } from "vitest";
import {
  CLAUDE_MODELS,
  DEFAULT_CLAUDE,
  SHIPPED_MODELS,
  SKILLS_SETTINGS_KEY,
  defaultRepoSkillSettings,
  repoSkillsKey,
  defaultClaude,
  keptModelsFrame,
  type RepoSkillSettings,
  setKeptClaudeModels,
  signSession,
  type ModelsSettingsData,
  type SessionClaims,
  type ShellData,
} from "@autopilot/core";
import { handle } from "../src/handler";
import type { Deps, ObjectStorePort, StartJob } from "../src/ports";
import type { StartOutcome } from "../src/start";
import {
  CHECKING,
  CHECK_LOST,
  CHECK_LOST_MS,
  IS_DEFAULT,
  MODEL_ID_WRONG,
  MODEL_KNOWN,
  MODEL_NAME_WRONG,
  NOT_ADDED,
  NOT_ON_LIST,
  SLOTS_FULL,
  applyModels,
  keptOf,
  modelsDocOf,
} from "../src/web/settings/models";
import { BASE, ISSUE, NOW, RUN_KEY, checkedKey, http, httpEvent, setup, taggedObjects, type World } from "./world";

/**
 * Settings, Models: models an admin adds by id, after a check in a worker, kept in one document
 * in the bucket (web/settings/models.ts), and what a run may start on going by that list. The
 * worker is a stand-in that calls the control function back. Every model's id here is made up.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [ADMIN.id] } };
const NEW = "claude-opus-9-1";
const OTHER = "claude-sonnet-9-1";
const iso = (ms: number) => new Date(ms).toISOString();

const sessionFor = (change: Partial<SessionClaims> = {}) => signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600, ...change }, RUN_KEY);

function ready(change: Partial<World> = {}) {
  const made = setup({ web: WEB_ON, clientSecret: "client-secret-value", person: ADMIN, ...change });
  let clock = NOW;
  made.deps.now = () => clock;
  const advance = (ms: number) => {
    clock += ms;
  };
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await http(
      httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
        origin: ORIGIN,
        authorization: `Bearer ${sessionFor()}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      }),
      made.deps,
    );
    return { status: response.statusCode, body: JSON.parse(response.body) as any };
  };
  const settings = async () => {
    const read = await call("GET", "/api/settings/models");
    expect(read.status).toBe(200);
    return read.body as ModelsSettingsData;
  };
  const frame = async () => ((await call("GET", "/api/shell")).body as ShellData).models;
  /** The worker of the last check started, calling the control function back. */
  const worker = () => {
    const launch = made.launches.at(-1)!;
    const token = launch.environment.AUTOPILOT_RUN_TOKEN!;
    return async (route: string, body?: unknown) => {
      const response = await http(httpEvent("POST", route, body === undefined ? "" : JSON.stringify(body), { authorization: `Bearer ${token}` }), made.deps);
      return { status: response.statusCode, body: JSON.parse(response.body) as any };
    };
  };
  return { ...made, advance, call, settings, frame, worker };
}

type Ready = ReturnType<typeof ready>;

/** A model checked and added, as an admin adds one. */
async function added(world: Ready, id: string, name: string) {
  expect((await world.call("POST", "/api/settings/models/check", { id, name })).body).toEqual({ ok: true });
  const worker = world.worker();
  expect((await worker("/runs/input")).body).toMatchObject({ model: id });
  expect((await worker("/runs/result", { claude: { ok: true, detail: "Claude answered." } })).body).toEqual({ ok: true });
}

const doc = (over: object = {}) => ({
  v: 1,
  added: [{ id: NEW, name: "Opus 9.1", by: "octo-cat", at: iso(NOW) }],
  removed: [{ id: "claude-opus-8-8", name: "Opus 8.8" }],
  default: null,
  check: null,
  ...over,
});

describe("the kept document", () => {
  it("is what comes with Autopilot when nothing is kept, or it cannot be understood", () => {
    for (const value of [null, undefined, "x", { v: 2, added: [], removed: [] }, { v: 1, added: "no", removed: [] }, doc({ added: [{ id: "-m", name: "x", by: "a", at: "b" }] }), doc({ default: 7 })]) {
      expect(modelsDocOf(value), JSON.stringify(value)).toEqual({ v: 1, added: [], removed: [], default: null, check: null });
    }
  });

  it("drops only a check it cannot read, its times too, and keeps the models, the removed and the default beside it", () => {
    const running = { runId: "0123456789ab", id: OTHER, name: "Sonnet 9.1", by: "octo-cat", startedAt: iso(NOW), state: "running", said: null, endedAt: null };
    const kept = { v: 1, added: [{ id: NEW, name: "Opus 9.1", by: "octo-cat", at: iso(NOW) }], removed: [{ id: "claude-opus-8-8", name: "Opus 8.8" }], default: NEW, check: null };
    expect(modelsDocOf(doc({ default: NEW, check: running }))).toEqual({ ...kept, check: running });
    for (const check of [
      { ...running, startedAt: "invalid" },
      { ...running, state: "passed", endedAt: "invalid" },
      { ...running, startedAt: "" },
      { ...running, state: "odd" },
      { ...running, runId: "nope" },
      "x",
    ]) {
      expect(modelsDocOf(doc({ default: NEW, check })), JSON.stringify(check)).toEqual(kept);
    }
  });

  it("keeps the added models in their order, the removed for their names, and leaves out what comes with Autopilot", () => {
    const read = modelsDocOf(
      doc({
        added: [
          { id: NEW, name: "Opus 9.1", by: "octo-cat", at: iso(NOW) },
          { id: CLAUDE_MODELS[0].id, name: "Shipped", by: "octo-cat", at: iso(NOW) },
          { id: OTHER, name: " Sonnet 9.1 ", by: "web-dev", at: iso(NOW + 1) },
        ],
      }),
    );
    expect(read.added.map((one) => [one.id, one.name])).toEqual([
      [NEW, "Opus 9.1"],
      [OTHER, "Sonnet 9.1"],
    ]);
    setKeptClaudeModels(keptOf(read));
    const frame = keptModelsFrame();
    expect(frame.claude.models.map((one) => one.id)).toEqual([...CLAUDE_MODELS.map((one) => one.id), NEW, OTHER]);
    expect(frame.claude.names).toMatchObject({ [NEW]: "Opus 9.1", [OTHER]: "Sonnet 9.1", "claude-opus-8-8": "Opus 8.8", "claude-opus-5-5": "Opus 5.5" });
    expect(frame.claude.default).toEqual({ model: DEFAULT_CLAUDE.model, effort: "max" });
  });

  it("has the kept default while it is on the list, else the one that comes with Autopilot, at max effort", () => {
    setKeptClaudeModels(keptOf(modelsDocOf(doc({ default: NEW }))));
    expect(keptModelsFrame().claude.default).toEqual({ model: NEW, effort: "max" });
    setKeptClaudeModels(keptOf(modelsDocOf(doc({ default: "claude-opus-8-8" }))));
    expect(keptModelsFrame().claude.default).toEqual({ model: DEFAULT_CLAUDE.model, effort: "max" });
    setKeptClaudeModels(null);
    expect(keptModelsFrame()).toEqual(SHIPPED_MODELS);
  });
});

describe("Settings, Models", () => {
  it("lists what comes with Autopilot, and every page's frame has the same, before anything is added", async () => {
    const world = ready();
    expect(await world.settings()).toEqual({
      v: 1,
      models: CLAUDE_MODELS.map((model) => ({ id: model.id, name: model.name, from: "shipped", isDefault: model.id === DEFAULT_CLAUDE.model })),
      check: null,
    });
    expect(await world.frame()).toEqual(SHIPPED_MODELS);
  });

  it("refuses a check of an id or a name of the wrong shape, or of a model Autopilot knows", async () => {
    const world = ready();
    const check = (body: unknown) => world.call("POST", "/api/settings/models/check", body);
    for (const body of [{ id: "--model", name: "x" }, { id: "claude opus", name: "x" }, { name: "x" }, "x"]) {
      expect(await check(body), JSON.stringify(body)).toEqual({ status: 400, body: { error: MODEL_ID_WRONG } });
    }
    for (const body of [{ id: NEW }, { id: NEW, name: "" }, { id: NEW, name: "a\nb" }, { id: NEW, name: "x".repeat(41) }]) {
      expect(await check(body), JSON.stringify(body)).toEqual({ status: 400, body: { error: MODEL_NAME_WRONG } });
    }
    for (const id of [DEFAULT_CLAUDE.model, "claude-opus-5-5"]) {
      expect(await check({ id, name: "Again" })).toEqual({ status: 409, body: { error: MODEL_KNOWN } });
    }
    expect(world.launches).toHaveLength(0);
  });

  it("checks a model in a worker, adds it when Claude answered, and every page offers it", async () => {
    const world = ready();
    expect(await world.call("POST", "/api/settings/models/check", { id: NEW, name: " Opus 9.1 " })).toEqual({ status: 200, body: { ok: true } });
    const launch = world.launches.at(-1)!;
    expect(launch.environment.AUTOPILOT_TASK_KIND).toBe("model-check");
    expect((await world.settings()).check).toMatchObject({ id: NEW, name: "Opus 9.1", state: "running", by: "octo-cat", said: null, endedAt: null });
    // One at a time.
    expect(await world.call("POST", "/api/settings/models/check", { id: OTHER, name: "Sonnet 9.1" })).toEqual({ status: 409, body: { error: CHECKING } });

    const worker = world.worker();
    expect(await worker("/runs/token")).toMatchObject({ status: 403 });
    expect(await worker("/runs/input")).toMatchObject({ status: 200, body: { model: NEW } });
    world.advance(30_000);
    expect(await worker("/runs/result", { claude: { ok: true, detail: "Claude answered." } })).toEqual({ status: 200, body: { ok: true } });
    // Once only.
    expect((await worker("/runs/result", { claude: { ok: true, detail: "again" } })).status).toBe(409);

    const data = await world.settings();
    expect(data.check).toMatchObject({ id: NEW, state: "passed", endedAt: iso(NOW + 30_000) });
    expect(data.models.at(-1)).toEqual({ id: NEW, name: "Opus 9.1", from: "added", isDefault: false, addedBy: "octo-cat", addedAt: iso(NOW + 30_000) });
    const frame = (await world.frame())!;
    expect(frame.claude.models.at(-1)).toEqual({ id: NEW, name: "Opus 9.1" });
    expect(frame.claude.names[NEW]).toBe("Opus 9.1");
    expect(world.config.saved.models).toMatchObject({ v: 1, added: [{ id: NEW, name: "Opus 9.1", by: "octo-cat" }] });
    // Now known: not checked again.
    expect(await world.call("POST", "/api/settings/models/check", { id: NEW, name: "Opus 9.1" })).toEqual({ status: 409, body: { error: MODEL_KNOWN } });
  });

  it("adds nothing when Claude did not answer on the model, and keeps why, without a secret", async () => {
    const world = ready();
    expect((await world.call("POST", "/api/settings/models/check", { id: NEW, name: "Opus 9.1" })).status).toBe(200);
    const worker = world.worker();
    const secret = `sk-ant-oat01-${"a".repeat(40)}`;
    const said = `API Error: 404 {"type":"not_found_error","message":"model: ${NEW}"} with ${secret}`;
    expect((await worker("/runs/result", { claude: { ok: false, detail: said } })).status).toBe(200);
    const data = await world.settings();
    expect(data.check).toMatchObject({ state: "failed" });
    expect(data.check!.said).toContain("not_found_error");
    expect(data.check!.said).not.toContain(secret.slice(14));
    expect(data.models.map((one) => one.id)).toEqual(CLAUDE_MODELS.map((one) => one.id));
    expect(await world.frame()).toEqual(SHIPPED_MODELS);
    // A worker that could not try at all says why in its summary: a failed check too.
    expect((await world.call("POST", "/api/settings/models/check", { id: NEW, name: "Opus 9.1" })).status).toBe(200);
    expect((await world.worker()("/runs/result", { status: "failed", summary: "No Claude token is saved yet." })).status).toBe(200);
    expect((await world.settings()).check).toMatchObject({ state: "failed", said: "No Claude token is saved yet." });
  });

  it("reads a check that never reported as failed, with words that say so, and lets a new one start", async () => {
    const world = ready();
    expect((await world.call("POST", "/api/settings/models/check", { id: NEW, name: "Opus 9.1" })).status).toBe(200);
    const late = world.worker();
    world.advance(CHECK_LOST_MS + 1);
    expect((await world.settings()).check).toMatchObject({ state: "failed", said: CHECK_LOST, endedAt: iso(NOW + CHECK_LOST_MS) });
    // Its late word adds nothing.
    expect(await late("/runs/input")).toMatchObject({ status: 409 });
    expect(await late("/runs/result", { claude: { ok: true, detail: "late" } })).toMatchObject({ status: 409 });
    expect((await world.settings()).models.some((one) => one.id === NEW)).toBe(false);
    expect((await world.call("POST", "/api/settings/models/check", { id: NEW, name: "Opus 9.1" })).status).toBe(200);
  });

  it("starts one of two checks asked at the same moment", async () => {
    const world = ready();
    const both = await Promise.all([
      world.call("POST", "/api/settings/models/check", { id: NEW, name: "Opus 9.1" }),
      world.call("POST", "/api/settings/models/check", { id: OTHER, name: "Sonnet 9.1" }),
    ]);
    expect(both.map((one) => one.status).sort()).toEqual([200, 409]);
    expect(both.find((one) => one.status === 409)!.body).toEqual({ error: CHECKING });
    expect(world.launches).toHaveLength(1);
  });

  it("starts no check when every agent slot is in use, and keeps none running", async () => {
    const world = ready({ running: 2 });
    expect(await world.call("POST", "/api/settings/models/check", { id: NEW, name: "Opus 9.1" })).toEqual({ status: 409, body: { error: SLOTS_FULL } });
    expect((await world.settings()).check).toBeNull();
  });

  it("makes a model on the list the default, and removes an added one only when it is not the default", async () => {
    const world = ready();
    await added(world, NEW, "Opus 9.1");
    const post = (path: string, id: unknown) => world.call("POST", `/api/settings/models/${path}`, { id });
    expect(await post("default", "claude-opus-8-8")).toEqual({ status: 409, body: { error: NOT_ON_LIST } });
    expect(await post("default", NEW)).toEqual({ status: 200, body: { ok: true } });
    expect((await world.settings()).models.filter((one) => one.isDefault).map((one) => one.id)).toEqual([NEW]);
    expect((await world.frame())!.claude.default).toEqual({ model: NEW, effort: "max" });
    expect(await post("remove", NEW)).toEqual({ status: 409, body: { error: IS_DEFAULT } });
    expect(await post("remove", DEFAULT_CLAUDE.model)).toEqual({ status: 409, body: { error: NOT_ADDED } });
    expect(await post("default", CLAUDE_MODELS[1].id)).toEqual({ status: 200, body: { ok: true } });
    expect(await post("remove", NEW)).toEqual({ status: 200, body: { ok: true } });
    const frame = (await world.frame())!;
    expect(frame.claude.models.map((one) => one.id)).toEqual(CLAUDE_MODELS.map((one) => one.id));
    // Still named: what happened on it reads by its name.
    expect(frame.claude.names[NEW]).toBe("Opus 9.1");
    expect(world.config.saved.models).toMatchObject({ added: [], removed: [{ id: NEW, name: "Opus 9.1" }] });
    // A removed model may be added again, through a new check.
    await added(world, NEW, "Opus 9.1 again");
    expect((await world.frame())!.claude.models.at(-1)).toEqual({ id: NEW, name: "Opus 9.1 again" });
    expect(world.config.saved.models).toMatchObject({ removed: [] });
  });

  it("offers the models of a document whose check has a start it cannot read, shows no check, and lets a new one start over it", async () => {
    const world = ready();
    const broken = { runId: "0123456789ab", id: OTHER, name: "Sonnet 9.1", by: "octo-cat", startedAt: "invalid", state: "running", said: null, endedAt: null };
    world.config.saved.models = doc({ check: broken });
    const data = await world.settings();
    expect(data.check).toBeNull();
    expect(data.models.map((one) => one.id)).toEqual([...CLAUDE_MODELS.map((one) => one.id), NEW]);
    expect((await world.frame())!.claude.names["claude-opus-8-8"]).toBe("Opus 8.8");
    expect(await world.call("POST", "/api/settings/models/check", { id: OTHER, name: "Sonnet 9.1" })).toEqual({ status: 200, body: { ok: true } });
    expect(world.config.saved.models).toMatchObject({ added: [{ id: NEW }], check: { id: OTHER, state: "running", startedAt: iso(NOW) } });
    expect((await world.settings()).check).toMatchObject({ id: OTHER, state: "running" });
  });

  it("refuses every change without a bucket, and lists what comes with Autopilot", async () => {
    const world = ready();
    world.deps.ui.store = null;
    expect((await world.call("POST", "/api/settings/models/check", { id: NEW, name: "Opus 9.1" })).status).toBe(409);
    expect((await world.settings()).models).toHaveLength(CLAUDE_MODELS.length);
  });
});

describe("what a run may start on", () => {
  /** The bucket the ticket's pick is kept in, in memory. */
  const bucket = (kept: Map<string, unknown>): ObjectStorePort => ({
    getJson: async (key) => structuredClone(kept.get(checkedKey(key)) ?? null),
    putJson: async (key, value) => void kept.set(checkedKey(key), structuredClone(value)),
    uploadUrl: async () => "",
    downloadUrl: async () => "",
  });
  const startJob = (): StartJob => ({
    kind: "start",
    candidate: { issueId: ISSUE.id, action: "update", previousLabelIds: ["label-bug"] },
    deliveryId: "delivery-1",
    baseUrl: BASE,
    receivedAt: NOW,
  });
  const start = async (deps: Deps) => (await handle(startJob(), deps)) as StartOutcome;
  /**
   * Settings → Skills with the web repository's author saved as `author`: the start of ENG-42
   * works there. Every other setting the default's, as a save keeps them.
   */
  const savedAuthor = (author: { model: string; effort: string }) => ({
    v: 1,
    repos: { [repoSkillsKey("acme/site")]: { ...defaultRepoSkillSettings(), bindings: { ...defaultRepoSkillSettings().bindings, author }, by: "octo-cat", at: iso(NOW) } },
  });
  /** A run of ENG-42 started with this pick kept, and these models kept in Settings, Models. */
  async function startedOn(pick: object | null, models: object | null, skills?: object) {
    const world = ready();
    const kept = new Map<string, unknown>();
    if (pick) kept.set("config/claude/ENG-42.json", { v: 1, by: "octo-cat", at: iso(NOW), ...pick });
    if (skills) kept.set(SKILLS_SETTINGS_KEY, skills);
    world.deps.ui.objects = bucket(kept);
    if (models) world.config.saved.models = models;
    expect(await start(world.deps)).toMatchObject({ outcome: "started" });
    const { AUTOPILOT_CLAUDE_MODEL: model, AUTOPILOT_CLAUDE_EFFORT: effort } = world.launches.at(-1)!.environment;
    return { model, effort, comment: world.comments[0] ?? "" };
  }

  it("starts a ticket sent with an added model on it, and its note names it", async () => {
    const run = await startedOn({ model: NEW, effort: "high" }, doc());
    expect(run).toMatchObject({ model: NEW, effort: "high" });
    expect(run.comment).toContain(`- Model: \`${NEW}\` at \`high\` effort`);
  });

  it("starts a kept pick of a removed model on the default, at the effort kept", async () => {
    expect(await startedOn({ model: "claude-opus-8-8", effort: "low" }, doc())).toMatchObject({ model: DEFAULT_CLAUDE.model, effort: "low" });
    expect(await startedOn({ model: "claude-opus-8-8", effort: "low" }, doc({ default: NEW }))).toMatchObject({ model: NEW, effort: "low" });
  });

  it("still starts an earlier model's pick on the model that took its place", async () => {
    expect(await startedOn({ model: "claude-opus-5-5", effort: "medium" }, doc())).toMatchObject({ model: "claude-opus-5-6", effort: "medium" });
  });

  it("starts a ticket nobody picked for on the kept default", async () => {
    expect(await startedOn(null, doc({ default: NEW }))).toMatchObject({ model: NEW, effort: "max" });
    expect(await startedOn(null, null)).toMatchObject({ model: DEFAULT_CLAUDE.model, effort: "max" });
  });

  it("starts a repository nobody set on the kept default, and the Send sheet starts from it", async () => {
    const world = ready({ files: { site: {} } });
    world.deps.ui.objects = bucket(new Map());
    await added(world, NEW, "Opus 9.1");
    expect((await world.call("POST", "/api/settings/models/default", { id: NEW })).status).toBe(200);
    expect((await world.call("GET", "/api/repos/web/skills")).body.author).toEqual({ model: NEW, effort: "max" });
    expect(await startedOn(null, doc({ default: NEW }))).toMatchObject({ model: NEW, effort: "max" });
  });

  it("keeps a model saved for a repository, and starts one saved there and since removed on the default, at the effort kept", async () => {
    const saved = savedAuthor({ model: CLAUDE_MODELS[1].id, effort: "high" });
    expect(await startedOn(null, doc({ default: NEW }), saved)).toMatchObject({ model: CLAUDE_MODELS[1].id, effort: "high" });
    const removed = savedAuthor({ model: "claude-opus-8-8", effort: "low" });
    expect(await startedOn(null, doc({ default: NEW }), removed)).toMatchObject({ model: NEW, effort: "low" });
    // The Send sheet starts from the same.
    for (const [skills, author] of [
      [saved, { model: CLAUDE_MODELS[1].id, effort: "high" }],
      [removed, { model: NEW, effort: "low" }],
    ] as const) {
      const world = ready({ files: { site: {} } });
      world.deps.ui.objects = bucket(new Map([[SKILLS_SETTINGS_KEY, skills]]));
      world.config.saved.models = doc({ default: NEW });
      expect((await world.call("GET", "/api/repos/web/skills")).body.author).toEqual(author);
    }
  });

  it("does not take a model nobody added", async () => {
    expect(await startedOn({ model: OTHER, effort: "high" }, doc())).toMatchObject({ model: DEFAULT_CLAUDE.model, effort: "max" });
  });

  it("takes an added model on Send, and refuses one nobody added", async () => {
    const world = ready({ issue: { ...structuredClone(ISSUE), labels: [{ id: "label-bug", name: "Bug" }], stateType: "backlog" } });
    const kept = new Map<string, unknown>();
    world.deps.ui.objects = bucket(kept);
    world.config.saved.models = doc();
    expect(await world.call("POST", "/api/send", { ticket: "ENG-42", model: OTHER, effort: "high" })).toEqual({ status: 400, body: { error: "pick one of the models and effort levels" } });
    expect(await world.call("POST", "/api/send", { ticket: "ENG-42", model: NEW, effort: "high" })).toEqual({ status: 200, body: { ok: true } });
    expect(kept.get("config/claude/ENG-42.json")).toMatchObject({ model: NEW, effort: "high" });
  });

  describe("on another copy of the function, sharing one store, within fifteen seconds of a change", () => {
    /**
     * Two copies of the function on one bucket. Each is a process of its own, with its own copy of
     * core's list (`asB`): here, where both run in one, the list B last read is put back in force
     * before B works, as B's own process would still have it.
     */
    async function twoCopies(models: object) {
      const a = ready();
      const b = ready();
      const kept = new Map<string, unknown>();
      b.deps.ui.objects = a.deps.ui.objects = bucket(kept);
      b.deps.ui.store = a.deps.ui.store;
      a.config.saved.models = models;
      // B reads the list for a call of its own, a moment before the change.
      await applyModels(b.deps);
      const asB = keptOf(modelsDocOf(models));
      return { a, b, kept, asB };
    }
    const startOnB = async (world: Ready, kept: Map<string, unknown>, pick: object) => {
      kept.set("config/claude/ENG-42.json", { v: 1, by: "octo-cat", at: iso(NOW), ...pick });
      expect(await start(world.deps)).toMatchObject({ outcome: "started" });
      const { AUTOPILOT_CLAUDE_MODEL: model, AUTOPILOT_CLAUDE_EFFORT: effort } = world.launches.at(-1)!.environment;
      return { model, effort };
    };

    it("starts a pick of a model removed on A a second ago on the default, at the effort kept", async () => {
      const { a, b, kept, asB } = await twoCopies(doc());
      expect((await a.call("POST", "/api/settings/models/remove", { id: NEW })).body).toEqual({ ok: true });
      setKeptClaudeModels(asB);
      b.advance(1_000);
      expect(await startOnB(b, kept, { model: NEW, effort: "low" })).toEqual({ model: DEFAULT_CLAUDE.model, effort: "low" });
    });

    it("keeps a pick of a model added on A a second ago", async () => {
      const { a, b, kept, asB } = await twoCopies(doc({ added: [] }));
      await added(a, NEW, "Opus 9.1");
      setKeptClaudeModels(asB);
      b.advance(1_000);
      expect(await startOnB(b, kept, { model: NEW, effort: "high" })).toEqual({ model: NEW, effort: "high" });
    });

    it("goes by the list in force when the store cannot be read, and still starts", async () => {
      const { b, kept, asB } = await twoCopies(doc());
      const store = b.deps.ui.store!;
      b.deps.ui.store = { ...store, get: async (key) => (key === "models" ? Promise.reject(new Error("S3 is down")) : store.get(key)), getTagged: undefined };
      setKeptClaudeModels(asB);
      b.advance(1_000);
      expect(await startOnB(b, kept, { model: NEW, effort: "high" })).toEqual({ model: NEW, effort: "high" });
    });

    it("leaves a web call on the change stamp's rule: a list read a moment ago is not read again", async () => {
      const { b } = await twoCopies(doc());
      const store = b.deps.ui.store!;
      let reads = 0;
      b.deps.ui.store = { ...store, getTagged: async (key) => (key === "models" && reads++, store.getTagged!(key)) };
      // The first call learns the stamp; the next, a second later with the stamp where it was, reads nothing.
      expect((await b.call("GET", "/api/shell")).status).toBe(200);
      reads = 0;
      b.advance(1_000);
      expect((await b.call("GET", "/api/shell")).status).toBe(200);
      expect(reads).toBe(0);
    });
  });

  it("keeps Settings, Skills saved with an added model as the author, and one saved with a removed model as the default, at the effort kept", async () => {
    const world = ready({ files: { site: {} } });
    const kept = new Map<string, unknown>();
    world.deps.ui.objects = { ...bucket(kept), ...taggedObjects(kept) };
    world.config.saved.models = doc({ default: NEW });
    const save = async (author: { model: string; effort: string }) => {
      const read = await world.call("GET", "/api/settings/skills");
      const revision = read.body.repos.find((row: { repo: string }) => row.repo === "acme/site").revision;
      const settings = { ...defaultRepoSkillSettings(), bindings: { ...defaultRepoSkillSettings().bindings, author } };
      const saved = await world.call("PUT", "/api/settings/skills", { repo: "acme/site", settings, revision });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      return (kept.get(SKILLS_SETTINGS_KEY) as { repos: Record<string, RepoSkillSettings> }).repos[repoSkillsKey("acme/site")]!.bindings.author;
    };
    expect(await save({ model: NEW, effort: "high" })).toEqual({ model: NEW, effort: "high" });
    expect((await world.call("GET", "/api/repos/web/skills")).body.author).toEqual({ model: NEW, effort: "high" });
    expect(await save({ model: "claude-opus-8-8", effort: "low" })).toEqual({ model: NEW, effort: "low" });
  });

  it("is read by each copy within seconds, and at once on the copy that changed it", async () => {
    const world = ready();
    await applyModels(world.deps);
    expect(defaultClaude().model).toBe(DEFAULT_CLAUDE.model);
    // Another copy made it the default: this one goes by what it read until the stamp moves or a few seconds pass.
    world.config.saved.models = doc({ default: NEW });
    await applyModels(world.deps);
    expect(defaultClaude().model).toBe(DEFAULT_CLAUDE.model);
    world.advance(15_000);
    await applyModels(world.deps);
    expect(defaultClaude().model).toBe(NEW);
  });
});
