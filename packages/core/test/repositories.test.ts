import { describe, expect, it } from "vitest";
import {
  ASK_LIMITS,
  MAX_PLAN_PARTS,
  MAX_REPOSITORIES,
  PROTECTED_EVERYWHERE,
  checkRepositories,
  checkRepository,
  mapTitleToRepo,
  protectedPatternsFor,
  readPendingAsk,
  readPlan,
  repoAskOf,
  repoChoiceOf,
  repoLabel,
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

  it("labels every repository of the check's question apart, however long their names, and reads each pick back to its one repository", () => {
    const long = "a".repeat(85);
    // Alike over the label's whole length, one long name under two owners, and one that differs only in case.
    const many: RepoTarget[] = [
      one({ owner: "acme", name: `${long}-one`, key: "one" }),
      one({ owner: "acme", name: `${long}-two`, key: "two", prefix: null }),
      one({ owner: "first-owner-with-a-long-name-for-it", name: "the-same-long-service-name-under-two-owners-of-it", key: "first", prefix: null }),
      one({ owner: "second-owner-with-a-long-name-for-it", name: "the-same-long-service-name-under-two-owners-of-it", key: "second", prefix: null }),
      one({ owner: "third-owner-with-a-long-name-for-it-x", name: "THE-SAME-LONG-SERVICE-NAME-UNDER-TWO-OWNERS-OF-IT", key: "third", prefix: null }),
      one({ owner: "acme", name: "short", key: "short", prefix: null }),
    ];
    expect(checkRepositories(many).ok).toBe(true);
    setRepositories(many);
    const labels = many.map((target) => repoLabel(target));
    expect(new Set(labels.map((label) => label.toLowerCase())).size).toBe(many.length);
    for (const label of labels) expect(label.length).toBeLessThanOrEqual(ASK_LIMITS.label);
    expect(labels[0]).toBe(`${"a".repeat(80 - " (one)".length)} (one)`);
    expect(labels[2]).toBe("the-same-long-service-name-under-two-owners-of-it (first)");
    // Alone in its label, a repository keeps the one it always had.
    expect(labels[5]).toBe("acme/short");

    const candidates = many.map((target) => ({ repo: target.key, why: "Maybe." }));
    for (let i = 0; i + 1 < many.length; i += 2) {
      const ask = repoAskOf({ runId: "0123456789ab", ticket: "ENG-42", candidates: candidates.slice(i, i + 4), nowMs: 0 })!;
      // It reads as every page reads a question kept, so it is answered with a press.
      expect(readPendingAsk(structuredClone(ask))).toEqual(ask);
      const offered = ask.kind === "questions" ? ask.questions[0]!.options.map((option) => option.label) : [];
      const record = { v: 1 as const, askId: ask.askId, answer: { kind: "questions" as const, answers: [{ picked: offered }] }, by: "octo-cat", at: "2026-12-16T10:05:00.000Z" };
      expect(repoChoiceOf(ask, record)?.repos).toEqual(many.slice(i, i + 4).map((target) => target.key));
    }

    // A question kept before labels were told apart: while each label is one repository's, it is
    // the label that repository always had, and the pick reads back to it.
    const kept = [many[0]!, many[4]!, many[5]!];
    setRepositories(kept);
    const before = repoAskOf({ runId: "0123456789ab", ticket: "ENG-42", candidates: kept.map((target) => ({ repo: target.key, why: "Maybe." })), nowMs: 0 })!;
    const old = [long.slice(0, 80), "THE-SAME-LONG-SERVICE-NAME-UNDER-TWO-OWNERS-OF-IT", "acme/short"];
    expect(before.kind === "questions" && before.questions[0]!.options.map((option) => option.label)).toEqual(old);
    const all = { v: 1 as const, askId: before.askId, answer: { kind: "questions" as const, answers: [{ picked: old }] }, by: "octo-cat", at: "2026-12-16T10:05:00.000Z" };
    expect(repoChoiceOf(before, all)?.repos).toEqual(["one", "third", "short"]);
    // Repositories added since with labels like theirs: an old label still one repository's, as
    // written, reads back to it; one that two repositories have now names neither, rather than a guess.
    setRepositories(many);
    expect(repoChoiceOf(before, all)?.repos).toEqual(["third", "short"]);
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
