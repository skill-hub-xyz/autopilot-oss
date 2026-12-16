import { describe, expect, it } from "vitest";
import {
  MAX_PLAN_PARTS,
  MAX_REPOSITORIES,
  PROTECTED_EVERYWHERE,
  checkRepositories,
  checkRepository,
  mapTitleToRepo,
  protectedPatternsFor,
  readPlan,
  repoByKey,
  repoOfKind,
  repoWord,
  repositories,
  setRepositories,
  suiteOf,
  titleFor,
  type RepoTarget,
} from "../src/index";
import { TEST_REPOS } from "./repositories";

/** Settings, Repositories: the list an admin enters, checked, and every reader going by it. */

const one = (change: Partial<RepoTarget> = {}): RepoTarget => ({
  prefix: "[API]",
  owner: "acme",
  name: "api",
  key: "api",
  kind: "backend",
  what: "the API",
  protected: [],
  ...change,
});

const why = (value: unknown) => {
  const checked = checkRepositories(value);
  return checked.ok ? null : checked.why;
};

describe("a repository as entered", () => {
  it("is taken trimmed, with no prefix as none and repeated paths once", () => {
    expect(
      checkRepository({
        owner: " acme ",
        name: "api ",
        key: "api",
        kind: "backend",
        prefix: "  ",
        what: "the  API\nand more",
        protected: ["deploy/**", "", " deploy/** ", "Dockerfile"],
      }),
    ).toEqual({ prefix: null, owner: "acme", name: "api", key: "api", kind: "backend", what: "the API and more", protected: ["deploy/**", "Dockerfile"] });
  });

  it("keeps each kind of test suite as the worker runs it", () => {
    const go = checkRepository(one({ tests: { runner: "go", flags: "-p 2", minutes: 15, database: { migrations: "db/migrations" } } }));
    expect(go).toMatchObject({ tests: { runner: "go", flags: "-p 2", minutes: 15, database: { migrations: "db/migrations" } } });
    const jest = checkRepository(one({ tests: { runner: "jest", command: "CI=true npm test", install: "npm ci", minutes: 8 } }));
    expect(jest).toMatchObject({ tests: { runner: "jest", command: "CI=true npm test", install: "npm ci", minutes: 8 } });
    expect(checkRepository({ ...one(), tests: null })).not.toHaveProperty("tests");
  });

  it("is refused, with a sentence, when a part cannot be taken", () => {
    expect(checkRepository({ ...one(), owner: "acme/x" })).toMatch(/owner\/name/);
    expect(checkRepository({ ...one(), name: ".." })).toMatch(/owner\/name/);
    expect(checkRepository({ ...one(), key: "API" })).toMatch(/short name/);
    expect(checkRepository({ ...one(), key: "1api" })).toMatch(/short name/);
    expect(checkRepository({ ...one(), kind: "library" })).toMatch(/what sort of code/);
    expect(checkRepository({ ...one(), what: " " })).toMatch(/a few words/);
    expect(checkRepository({ ...one(), prefix: "x".repeat(25) })).toMatch(/one line/);
    expect(checkRepository({ ...one(), tests: { runner: "jest", command: "npm test", minutes: 5 } })).toMatch(/install command/);
    expect(checkRepository({ ...one(), tests: { runner: "go", flags: "", minutes: 0 } })).toMatch(/minutes/);
    expect(checkRepository({ ...one(), tests: { runner: "make", minutes: 5 } })).toMatch(/npm or with go/);
    expect(checkRepository({ ...one(), tests: { runner: "go", flags: "", minutes: 5, database: { migrations: "../db" } } })).toMatch(/inside the repository/);
    expect(checkRepository({ ...one(), protected: ["/etc/**"] })).toMatch(/inside the repository/);
    expect(checkRepository({ ...one(), protected: ["a/../b"] })).toMatch(/inside the repository/);
    expect(checkRepository({ ...one(), protected: "deploy/**" })).toMatch(/one to a line/);
  });
});

describe("the list as entered", () => {
  it("takes the test repositories, and none at all", () => {
    expect(checkRepositories(TEST_REPOS)).toEqual({ ok: true, value: TEST_REPOS });
    expect(checkRepositories([])).toEqual({ ok: true, value: [] });
  });

  it("refuses two of one name, of one short name, or prefixes that begin alike", () => {
    expect(why([one(), one({ key: "api2", prefix: null, name: "API" })])).toBe("acme/API is in the list twice.");
    expect(why([one(), one({ name: "web", prefix: null })])).toBe("acme/api and acme/web have the same short name, api.");
    expect(why([one(), one({ name: "web", key: "web", prefix: "[api]" })])).toMatch(/begin the same way/);
    expect(why([one({ prefix: "API" }), one({ name: "web", key: "web", prefix: "API-v2" })])).toMatch(/begin the same way/);
    // "[FE-web] x" does not begin with "[FE]": each title still picks one.
    expect(why([one({ prefix: "[FE]" }), one({ name: "web", key: "web", prefix: "[FE-web]" })])).toBeNull();
    // Two without a prefix are fine: a plan picks between them.
    expect(why([one({ prefix: null }), one({ name: "web", key: "web", prefix: null })])).toBeNull();
  });

  it("holds as many as Autopilot works on, and no more", () => {
    const many = Array.from({ length: MAX_REPOSITORIES + 1 }, (_, i) => one({ name: `r${i}`, key: `r${i}`, prefix: null }));
    expect(why(many.slice(0, MAX_REPOSITORIES))).toBeNull();
    expect(why(many)).toBe(`Autopilot works on ${MAX_REPOSITORIES} repositories at most.`);
    expect(why("acme/api")).toBe("The repositories could not be read.");
  });
});

describe("every reader goes by the list in force", () => {
  const list: RepoTarget[] = [
    one({ tests: { runner: "go", flags: "", minutes: 10 }, protected: ["deploy/**"] }),
    one({ name: "storefront", key: "shop", kind: "web", prefix: null }),
    one({ name: "phone", key: "phone-app", kind: "mobile", prefix: "[APP]" }),
  ];

  it("routes, tests and protects by what Settings has", () => {
    setRepositories(list);
    expect(repositories()).toBe(list);
    expect(mapTitleToRepo("[api] Return 404")).toEqual({ target: list[0], rest: "Return 404" });
    expect(mapTitleToRepo("[APP] Dark mode")?.target.key).toBe("phone-app");
    // A repository without a prefix is never picked by a title: a plan picks it.
    expect(mapTitleToRepo("Show the cart")).toBeNull();
    expect(suiteOf("api")).toEqual({ runner: "go", flags: "", minutes: 10 });
    expect(suiteOf("storefront")).toBeNull();
    expect(protectedPatternsFor("api")).toEqual([...PROTECTED_EVERYWHERE, "deploy/**"]);
    expect(protectedPatternsFor("elsewhere")).toEqual([...PROTECTED_EVERYWHERE]);
    expect(repoByKey("shop")?.name).toBe("storefront");
    expect(repoOfKind("mobile")?.key).toBe("phone-app");
    expect(repoOfKind("other")).toBeUndefined();
  });

  it("names a repository and titles its tickets in plain words", () => {
    expect(repoWord("backend")).toBe("Backend");
    expect(repoWord("phone-app")).toBe("Phone-app");
    expect(titleFor({ prefix: "[APP]" }, "Dark mode")).toBe("[APP] Dark mode");
    expect(titleFor({ prefix: null }, "Dark mode")).toBe("Dark mode");
  });

  it("plans over the repositories in force, by their short names", () => {
    setRepositories(list);
    expect(readPlan({ summary: "s", parts: [{ repo: "shop", task: "t" }, { repo: "phone-app", task: "u" }] })).toMatchObject({
      parts: [{ repo: "shop" }, { repo: "phone-app" }],
    });
    expect(readPlan({ summary: "s", parts: [{ repo: "web", task: "t" }] })).toBe(
      "a part of the plan names a repository Autopilot does not work on",
    );
    expect(MAX_PLAN_PARTS).toBe(MAX_REPOSITORIES);
  });

  it("is none on a new install, until an admin adds one", () => {
    setRepositories([]);
    expect(mapTitleToRepo("[BE] Anything")).toBeNull();
    expect(suiteOf("api")).toBeNull();
    expect(readPlan({ summary: "s", parts: [{ repo: "backend", task: "t" }] })).toBe(
      "a part of the plan names a repository Autopilot does not work on",
    );
  });
});
