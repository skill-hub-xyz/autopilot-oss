import { describe, expect, it } from "vitest";
import {
  PROTECTED_EVERYWHERE,
  mapTitleToRepo,
  protectedPatternsFor,
  repoFullName,
  repositories,
  setRepositories,
  signSession,
  suiteOf,
  type RepoTarget,
  type RepositoriesData,
  type SessionClaims,
  type ShellData,
} from "@autopilot/core";
import { json } from "../src/http";
import { REPOS_STALE, SEEDED_BY, applyRepositories, handedRepositories } from "../src/web/settings/repositories";
import { applyProductionSeed } from "../src/web/settings/install-seed";
import { NO_BUCKET } from "../src/web/settings/tools";
import { teamOrg } from "../src/web/team/members";
import { ANSWER_DIFF_BYTES, DIFF_BUDGET_BYTES, diffBudgetFor } from "../src/web/development/diff";
import { TEST_REPOS } from "../../../packages/core/test/repositories";
import { configStore } from "../src/store";
import { NOW, RUN_KEY, http, httpEvent, noted, setup, taggedObjects, type World } from "./world";

/**
 * Settings, Repositories: the repositories Autopilot works on are a setting in the bucket, entered
 * in the web app. An install that had them before they were a setting goes on exactly as before:
 * the setting is written once from the seed it puts in the bucket.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };

const sessionFor = (change: Partial<SessionClaims> = {}) =>
  signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600, ...change }, RUN_KEY);

const asApp = (method: string, path: string, body?: unknown) =>
  httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
    origin: ORIGIN,
    authorization: `Bearer ${sessionFor()}`,
    ...(body === undefined ? {} : { "content-type": "application/json" }),
  });

const bodyOf = <T = any>(response: { body: string }) => JSON.parse(response.body) as T;

/**
 * What an install had before the repositories were a setting, as the code held it then: the
 * title prefixes, test suites and protected paths of a Go backend, a React Native app and a web
 * app (here with the made-up organization's names).
 */
const BEFORE = {
  prefixes: { "[BE]": "api", "[FE-RN]": "app", "[FE-web]": "site" } as Record<string, string>,
  suites: {
    api: { runner: "go", flags: "-p 2", database: { migrations: "pkg/auth/migrations" }, minutes: 15 },
    app: { runner: "jest", command: "npm test -- --ci --forceExit", install: "npm ci --legacy-peer-deps", minutes: 12 },
    site: { runner: "jest", command: "CI=true npm test", install: "npm ci", minutes: 8 },
  } as Record<string, unknown>,
  protectedByRepo: {
    api: ["infra/**", "deployment/**", "**/Dockerfile", ".dockerignore", ".LLMREADME"],
    app: ["e2e/**", "codemagic.yaml", "fastlane/**", "Gemfile", "Gemfile.lock", ".bundle/**", ".husky/**"],
    site: ["amplify.yml", "customHttp.yml"],
  } as Record<string, string[]>,
};

/** The install seed as such an install puts it in the bucket, by hand, once: plain JSON. */
const SEED = JSON.parse(JSON.stringify({ repositories: TEST_REPOS, linearTeam: "ENG", production: { cluster: "acme-production", apiHost: "api.example.com", webHost: "example.com" } }));

/** A copy of the function that has read nothing yet, with a bucket holding what is given. */
function cold(saved: Record<string, unknown> = {}) {
  const world = setup({ web: WEB_ON });
  Object.assign(world.config.saved, saved);
  world.deps.webMemory.reposRead = undefined;
  world.deps.webMemory.repos = undefined;
  setRepositories([]);
  return world;
}

const shown = async (world: ReturnType<typeof setup>) => {
  const response = await http(asApp("GET", "/api/settings/repositories"), world.deps);
  expect(response.statusCode).toBe(200);
  return bodyOf<RepositoriesData>(response);
};

const save = async (world: ReturnType<typeof setup>, repositories: unknown, revision: string | null) => {
  const response = await http(asApp("PUT", "/api/settings/repositories", { repositories, revision }), world.deps);
  return { status: response.statusCode, body: bodyOf(response) };
};

describe("an install that had its repositories before they were a setting", () => {
  it("is written its setting once from the seed, and routes, tests and protects exactly as before", async () => {
    const world = cold({ "install-seed": SEED });
    expect((await http(httpEvent("GET", "/health"), world.deps)).statusCode).toBe(200);

    expect(world.config.saved.repositories).toEqual({ v: 1, repositories: TEST_REPOS, by: SEEDED_BY, at: new Date(NOW).toISOString(), seeded: true });
    expect(repositories()).toEqual(TEST_REPOS);
    for (const [prefix, name] of Object.entries(BEFORE.prefixes)) {
      expect(mapTitleToRepo(`${prefix} Fix the thing`)?.target.name).toBe(name);
      expect(mapTitleToRepo(`${prefix.toLowerCase()} Fix the thing`)?.rest).toBe("Fix the thing");
    }
    expect(mapTitleToRepo("Fix the thing")).toBeNull();
    for (const [name, suite] of Object.entries(BEFORE.suites)) expect(suiteOf(name)).toEqual(suite);
    for (const [name, paths] of Object.entries(BEFORE.protectedByRepo)) {
      expect(protectedPatternsFor(name)).toEqual([...PROTECTED_EVERYWHERE, ...paths]);
    }
    expect(repositories().map(repoFullName)).toEqual(["acme/api", "acme/app", "acme/site"]);
    expect(repositories().map((one) => [one.key, one.kind])).toEqual([
      ["backend", "backend"],
      ["mobile", "mobile"],
      ["web", "web"],
    ]);
    expect(noted(world.deps)).toContain("repositories | set once from config/install-seed.json: backend, mobile, web");
    // The production view's cluster and addresses the install sets no variable for (ops.test.ts shows them).
    await applyProductionSeed(world.deps);
    expect(world.deps.env.ui).toMatchObject({ prodCluster: "acme-production", prodApiHost: "api.example.com", prodWebHost: "example.com" });
  });

  it("never has the seed written over a list a person saved", async () => {
    const world = cold({ "install-seed": SEED });
    const first = await shown(world);
    expect(first).toMatchObject({ seeded: true, changedBy: null, canSave: true });
    const mine = [TEST_REPOS[0]!];
    expect((await save(world, mine, first.revision)).status).toBe(200);

    // A cold copy reads the bucket again: the person's list stands, the seed is not read.
    setRepositories([]);
    world.deps.webMemory.reposRead = undefined;
    world.deps.webMemory.repos = undefined;
    expect(await applyRepositories(world.deps)).toBe(true);
    expect(repositories()).toEqual(mine);
    expect(await shown(world)).toMatchObject({ seeded: false, changedBy: "octo-cat", repositories: mine });
  });

  it("reads nothing from a seed that has no repositories, and works on none", async () => {
    const world = cold({ "install-seed": { linearTeam: "ENG" } });
    expect(await applyRepositories(world.deps)).toBe(true);
    expect(repositories()).toEqual([]);
    expect(world.config.saved.repositories).toBeUndefined();
    expect(noted(world.deps).filter((line) => line.startsWith("repositories |"))).toEqual([]);
  });

  it("is left as it is when the seed cannot be used, and says why", async () => {
    const world = cold({ "install-seed": { repositories: [{ ...TEST_REPOS[0], key: "Not A Key" }] } });
    expect(await applyRepositories(world.deps)).toBe(true);
    expect(repositories()).toEqual([]);
    expect(world.config.saved.repositories).toBeUndefined();
    expect(noted(world.deps).some((line) => line.startsWith("repositories | the repositories in config/install-seed.json were not used: "))).toBe(true);
  });
});

describe("a new install", () => {
  it("works on no repository until an admin adds one, and each page then names it", async () => {
    const world = cold();
    expect(await shown(world)).toMatchObject({ repositories: [], seeded: false, revision: null, changedBy: null });
    const api: RepoTarget = { prefix: "[API]", owner: "acme", name: "api", key: "api", kind: "backend", what: "the API", protected: ["deploy/**"] };
    const saved = await save(world, [api], null);
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({ repositories: [api], changedBy: "octo-cat", seeded: false });
    expect(world.config.saved.repositories).toMatchObject({ v: 1, repositories: [api], by: "octo-cat" });
    // In force at once on this copy: routing, and the frame's data every page names it from.
    expect(mapTitleToRepo("[API] Return 404")?.target.key).toBe("api");
    const frame = bodyOf<ShellData>(await http(asApp("GET", "/api/shell"), world.deps));
    expect(frame.repos).toEqual([{ key: "api", repo: "acme/api", name: "api", kind: "backend", prefix: "[API]" }]);
  });
});

describe("a save", () => {
  it("is refused with its sentence when the list fails a check, and nothing is written", async () => {
    const world = cold();
    const twice = await save(world, [TEST_REPOS[0], TEST_REPOS[0]], null);
    expect(twice).toEqual({ status: 400, body: { error: "acme/api is in the list twice." } });
    expect((await save(world, "acme/api", null)).status).toBe(400);
    expect(world.config.saved.repositories).toBeUndefined();
  });

  it("over a list changed since the page read it is refused, and theirs stands", async () => {
    const world = cold();
    const read = await shown(world);
    expect((await save(world, [TEST_REPOS[0]], read.revision)).status).toBe(200);
    expect(await save(world, [TEST_REPOS[1]], read.revision)).toEqual({ status: 409, body: { error: REPOS_STALE } });
    expect(repositories()).toEqual([TEST_REPOS[0]]);
  });

  it("of two admins saving at the same moment keeps one, and tells the other theirs was not saved", async () => {
    const world = cold();
    const read = await shown(world);
    // Both read the list before either writes: each finds the revision its page read.
    const store = world.deps.ui.store!;
    let held = 2;
    const waiting: (() => void)[] = [];
    const bothRead = () =>
      new Promise<void>((resolve) => {
        waiting.push(resolve);
        if (waiting.length === 2) for (const go of waiting) go();
      });
    world.deps.ui = {
      ...world.deps.ui,
      store: {
        ...store,
        get: async (name) => {
          const value = await store.get(name);
          if (name === "repositories" && held-- > 0) await bothRead();
          return value;
        },
      },
    };
    const lists = [[TEST_REPOS[0]], [TEST_REPOS[1]]];
    const saves = await Promise.all(lists.map((list) => save(world, list, read.revision)));
    expect(saves.map((one) => one.status).sort()).toEqual([200, 409]);
    const lost = saves.find((one) => one.status === 409)!;
    expect(lost.body).toEqual({ error: REPOS_STALE });
    // What is kept is what the one told yes saved, and it is in force.
    const kept = lists[saves.findIndex((one) => one.status === 200)]!;
    expect(world.config.saved.repositories).toMatchObject({ repositories: kept, by: "octo-cat" });
    expect(repositories()).toEqual(kept);
    expect(noted(world.deps)).toContain("PUT /api/settings/repositories | octo-cat's save was refused: another save landed first");
  });

  it("on the bucket, is written only over the version it read", async () => {
    const bucket = taggedObjects();
    const store = configStore({ getJson: async (key) => bucket.saved.get(key) ?? null, putJson: async (key, value) => void bucket.saved.set(key, value), getJsonTagged: bucket.getJsonTagged, putJsonIf: bucket.putJsonIf });
    const first = await store.putIf!("repositories", { v: 1, repositories: [], by: "a", at: "1" }, { ifNoneMatch: "*" });
    expect(bucket.saved.get("config/repositories.json")).toMatchObject({ by: "a" });
    expect(await store.putIf!("repositories", { v: 1, repositories: [], by: "b", at: "2" }, { ifNoneMatch: "*" })).toBeNull();
    expect(await store.getTagged!("repositories")).toEqual({ value: { v: 1, repositories: [], by: "a", at: "1" }, etag: first });
    // A stand-in that has no conditional writes is given none: a save then writes as it is.
    expect(configStore({ getJson: async () => null, putJson: async () => undefined }).putIf).toBeUndefined();
  });

  it("cannot be kept without a bucket", async () => {
    const world = cold();
    world.deps.ui = { ...world.deps.ui, store: null };
    expect(await save(world, [TEST_REPOS[0]], null)).toEqual({ status: 409, body: { error: NO_BUCKET } });
  });
});

describe("a worker", () => {
  it("is handed the repositories in force with its input, and nothing else is changed", () => {
    setRepositories(TEST_REPOS);
    const handed = handedRepositories(json(200, { kind: "draft", text: "x" }));
    expect(JSON.parse(handed.body)).toEqual({ kind: "draft", text: "x", repositories: TEST_REPOS });
    const refused = json(409, { error: "this run has ended" });
    expect(handedRepositories(refused)).toBe(refused);
  });
});

describe("a ticket over many repositories", () => {
  it("shares one answer's room for its diffs, and gives up to three each as much as before", () => {
    for (const count of [0, 1, 2, 3]) expect(diffBudgetFor(count)).toBe(DIFF_BUDGET_BYTES);
    expect(diffBudgetFor(4)).toBe(750_000);
    expect(diffBudgetFor(20) * 20).toBeLessThanOrEqual(ANSWER_DIFF_BYTES);
  });
});

describe("the team", () => {
  it("comes from the organization that owns the repositories, and from none before there is one, on an install set up without setup", async () => {
    const world = cold();
    expect(await teamOrg(world.deps)).toBe("");
    setRepositories(TEST_REPOS);
    expect(await teamOrg(world.deps)).toBe("acme");
  });
});
