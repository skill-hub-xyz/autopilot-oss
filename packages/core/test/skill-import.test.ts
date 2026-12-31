import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  ADDRESS_SAID,
  COPY_JSON_BYTES,
  IMPORT_LIMITS,
  jsonBytes,
  MAX_IMPORTED,
  MAX_IMPORTED_ON,
  NO_SKILL_MD,
  TREE_SAID,
  checkRepoSkillSettings,
  checkSkillTree,
  copyCanonical,
  defaultRepoSkillSettings,
  headerOfCopy,
  importLeftOutText,
  importSentences,
  isBucketKey,
  copyKey,
  licenceOf,
  lookKey,
  makeSkillCopy,
  parseSkillAddress,
  readImportedDoc,
  readRunImports,
  readRunSkills,
  readSkillCopy,
  readSkillLine,
  readSkillLook,
  runSkillsOf,
  type ImportedSkillRecord,
  type TreeEntry,
} from "../src/index";

const enc = (text: string) => new TextEncoder().encode(text);
const hash = (files: Parameters<typeof copyCanonical>[0]) => createHash("sha256").update(copyCanonical(files)).digest("hex");
const SKILL = "---\nname: safe-migrations\ndescription: Write a migration that can run on a live table.\nlicense: MIT\nallowed-tools: Bash, Read\n---\n\n# Body\n";

describe("the address a person gives", () => {
  it.each([
    ["github.com/example-org/agent-skills", { owner: "example-org", repo: "agent-skills", kind: "root", parts: [] }],
    ["https://github.com/example-org/agent-skills/", { owner: "example-org", repo: "agent-skills", kind: "root", parts: [] }],
    ["https://www.github.com/example-org/agent-skills.git", { owner: "example-org", repo: "agent-skills", kind: "root", parts: [] }],
    ["github.com/example-org/agent-skills/tree/main/skills/safe-migrations", { kind: "tree", parts: ["main", "skills", "safe-migrations"] }],
    ["https://github.com/example-org/agent-skills/tree/release/2/skills/x?tab=readme#top", { kind: "tree", parts: ["release", "2", "skills", "x"] }],
    ["github.com/example-org/agent-skills/blob/main/skills/safe-migrations/SKILL.md", { kind: "tree", parts: ["main", "skills", "safe-migrations"] }],
    ["WWW.GitHub.com/example-org/agent-skills/tree/main", { kind: "tree", parts: ["main"] }],
  ])("takes %s", (typed, want) => {
    expect(parseSkillAddress(typed)).toMatchObject(want);
  });

  it.each([
    ["", ADDRESS_SAID.empty],
    ["https://skills.example.com/example-org/agent-skills/safe-migrations", ADDRESS_SAID.shelf],
    ["https://example.com/github.com/example-org/x", ADDRESS_SAID.shelf],
    ["ftp://github.com/example-org/x", ADDRESS_SAID.shelf],
    ["http://github.com/example-org/x", ADDRESS_SAID.http],
    ["https://someone:secret@github.com/example-org/x", ADDRESS_SAID.login],
    ["https://github.com:8443/example-org/x", ADDRESS_SAID.login],
    ["https://gist.github.com/example-org/abc", ADDRESS_SAID.gist],
    ["github.com/example-org/x/tree//skills", ADDRESS_SAID.shape],
    ["github.com/example-org/x/tree/main/skills%2Fsafe", ADDRESS_SAID.encoded],
    ["github.com/example-org/x/tree/main/%2e%2e/etc", ADDRESS_SAID.encoded],
    ["github.com/example-org/x/issues/4", ADDRESS_SAID.shape],
    ["github.com/example-org/x/blob/main/skills/a/README.md", ADDRESS_SAID.shape],
    ["github.com/example-org", ADDRESS_SAID.shape],
    ["github.com/example-org/x/tree", ADDRESS_SAID.shape],
    ["github.com/example org/x", ADDRESS_SAID.shape],
  ])("refuses %j in words", (typed, said) => {
    expect(parseSkillAddress(typed)).toBe(said);
  });

  it.each(["github.com/example-org/x/tree/main/../secrets", "github.com/example-org/x/tree/main/./a", "github.com/example-org/x/tree/main/.hidden", "github.com/example-org/x/tree/main/a$b"])(
    "refuses a part outside the plain rule: %s",
    (typed) => {
      const said = parseSkillAddress(typed);
      expect(typeof said).toBe("string");
      expect(said as string).toMatch(/is not plain/);
    },
  );

  it("never refuses a part with more than its first hundred characters", () => {
    expect((parseSkillAddress(`github.com/example-org/x/tree/main/${"$".repeat(300)}`) as string).length).toBeLessThan(260);
  });
});

const blob = (path: string, size = 10, mode = "100644"): TreeEntry => ({ path, mode, type: "blob", size, sha: "a".repeat(40) });
const tree = (path: string): TreeEntry => ({ path, mode: "040000", type: "tree", sha: "b".repeat(40) });

describe("what a skill's folder may hold, from the tree alone", () => {
  it("takes a plain folder, marks programs by their mode, and sorts by path", () => {
    const read = checkSkillTree([blob("scripts/run.sh", 20, "100755"), tree("scripts"), blob("SKILL.md")], false);
    expect(read).toEqual({
      files: [
        { path: "SKILL.md", program: false, size: 10, sha: "a".repeat(40) },
        { path: "scripts/run.sh", program: true, size: 20, sha: "a".repeat(40) },
      ],
    });
  });

  it.each([
    ["no SKILL.md at its top", [blob("docs/SKILL.md")], false, NO_SKILL_MD],
    ["a tree GitHub cut short", [blob("SKILL.md")], true, TREE_SAID.truncated],
    ["a link", [blob("SKILL.md"), { ...blob("to-env"), mode: "120000" }], false, TREE_SAID.link("to-env")],
    ["a submodule", [blob("SKILL.md"), { path: "vendor", mode: "160000", type: "commit", sha: "c".repeat(40) }], false, TREE_SAID.submodule("vendor")],
    ["a hidden file", [blob("SKILL.md"), blob(".env")], false, TREE_SAID.part(".env")],
    ["an odd name", [blob("SKILL.md"), blob("a b.md")], false, TREE_SAID.part("a b.md")],
    ["a name of 101 characters", [blob("SKILL.md"), blob("a".repeat(101))], false, TREE_SAID.part("a".repeat(101))],
    ["a file over 256 KB", [blob("SKILL.md"), blob("big.bin", IMPORT_LIMITS.fileBytes + 1)], false, TREE_SAID.fileBytes("big.bin")],
    ["more than 1 MB in all", [blob("SKILL.md"), ...Array.from({ length: 5 }, (_, i) => blob(`f${i}`, 250_000))], false, TREE_SAID.bytes(1_250_010)],
    ["more than 200 files", [blob("SKILL.md"), ...Array.from({ length: 200 }, (_, i) => blob(`f${i}`, 1))], false, TREE_SAID.files(201)],
    ["seven folders deep", [blob("SKILL.md"), blob("a/b/c/d/e/f/g/x.md")], false, TREE_SAID.depth("a/b/c/d/e/f/g/x.md")],
    ["an unknown kind", [blob("SKILL.md"), { ...blob("x"), mode: "100664" }], false, TREE_SAID.other("x")],
  ])("refuses %s, naming the rule and the path", (_what, entries, truncated, why) => {
    expect(checkSkillTree(entries as TreeEntry[], truncated as boolean)).toEqual({ why });
  });

  it("takes six folders deep", () => {
    expect("files" in checkSkillTree([blob("SKILL.md"), blob("a/b/c/d/e/f/x.md")], false)).toBe(true);
  });
});

describe("the kept copy", () => {
  const files = [
    { path: "SKILL.md", program: false, data: enc(SKILL) },
    { path: "scripts/run.sh", program: true, data: enc("#!/bin/sh\necho hi\n") },
    { path: "assets/logo.png", program: false, data: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]) },
  ];

  it("gives the same key for the same content, whatever the order", () => {
    expect(hash(files)).toBe(hash([...files].reverse()));
  });

  it.each([
    ["a changed byte", files.map((f, i) => (i === 1 ? { ...f, data: enc("#!/bin/sh\necho ho\n") } : f))],
    ["a changed mode", files.map((f, i) => (i === 1 ? { ...f, program: false } : f))],
    ["a changed path", files.map((f, i) => (i === 1 ? { ...f, path: "scripts/go.sh" } : f))],
  ])("gives another key for %s", (_what, other) => {
    expect(hash(other)).not.toBe(hash(files));
  });

  it("keeps text as text and anything else in base64, and reads back to the same key", () => {
    const copy = makeSkillCopy(files);
    expect(copy.files.find((f) => f.path === "SKILL.md")).toMatchObject({ text: SKILL, bytes: enc(SKILL).length });
    expect(copy.files.find((f) => f.path === "assets/logo.png")).toMatchObject({ base64: expect.any(String) });
    const read = readSkillCopy(JSON.parse(JSON.stringify(copy)));
    expect("files" in read && hash(read.files)).toBe(hash(files));
  });

  it.each([
    ["a path out of its folder", { path: "../x", program: false, bytes: 1, text: "x" }],
    ["a hidden file", { path: ".env", program: false, bytes: 1, text: "x" }],
    ["a size that lies", { path: "a.md", program: false, bytes: 5, text: "x" }],
    ["text and base64 both", { path: "a.md", program: false, bytes: 1, text: "x", base64: "eA==" }],
  ])("refuses a copy with %s", (_what, bad) => {
    const copy = makeSkillCopy(files);
    expect("why" in readSkillCopy({ ...copy, files: [...copy.files, bad] })).toBe(true);
  });

  it("refuses a copy with a path twice, or a file under a file", () => {
    const copy = makeSkillCopy(files);
    expect("why" in readSkillCopy({ ...copy, files: [...copy.files, copy.files[0]] })).toBe(true);
    expect("why" in readSkillCopy({ ...copy, files: [...copy.files, { path: "SKILL.md/x", program: false, bytes: 1, text: "x" }] })).toBe(true);
  });

  it("refuses a copy with no SKILL.md, or over the limits", () => {
    expect(readSkillCopy({ v: 1, files: [{ path: "a.md", program: false, bytes: 1, text: "x" }] })).toEqual({ why: NO_SKILL_MD });
    const many = Array.from({ length: 201 }, (_, i) => ({ path: `f${i}`, program: false, bytes: 1, text: "x" }));
    expect("why" in readSkillCopy({ v: 1, files: many })).toBe(true);
  });

  it("never keeps a copy larger than its readers read, for any folder inside the limits", () => {
    // The worst a folder inside the limits can be: 200 files at the longest paths, 1 MB of bytes
    // that are not text, and the same as text of control characters and quotes.
    const deep = (i: number) => [...Array.from({ length: IMPORT_LIMITS.depth }, (_, d) => `${"d".repeat(99)}${d}`), `f${i}`.padEnd(100, "x")].join("/");
    const each = Math.floor(IMPORT_LIMITS.bytes / IMPORT_LIMITS.files);
    const worst = (fill: (i: number) => Uint8Array) => [
      { path: "SKILL.md", program: false, data: enc(SKILL) },
      ...Array.from({ length: IMPORT_LIMITS.files - 1 }, (_, i) => ({ path: deep(i), program: true, data: fill(i) })),
    ];
    const binary = (i: number) => Uint8Array.from({ length: each - 10 }, (_, at) => (at * 7 + i) % 256);
    const control = () => enc("\u0001\"".repeat(Math.floor((each - 10) / 2)));
    for (const files of [worst(binary), worst(control)]) {
      const copy = makeSkillCopy(files);
      expect(jsonBytes(copy)).toBeLessThanOrEqual(COPY_JSON_BYTES);
      const read = readSkillCopy(JSON.parse(JSON.stringify(copy)));
      expect("files" in read && hash(read.files)).toBe(hash(files));
    }
    // Text that would take more room as JSON than in base64 is kept in base64, and reads back as text.
    const copy = makeSkillCopy([{ path: "SKILL.md", program: false, data: enc(SKILL) }, { path: "noise.txt", program: false, data: enc("\u0001".repeat(300)) }]);
    expect(copy.files.find((f) => f.path === "noise.txt")).toMatchObject({ base64: expect.any(String) });
    const back = readSkillCopy(JSON.parse(JSON.stringify(copy)));
    expect("files" in back && back.files.find((f) => f.path === "noise.txt")?.text).toBe("\u0001".repeat(300));
    // A copy kept before, its control characters as text, reads as it did.
    const before = { v: 1, files: [{ path: "SKILL.md", program: false, bytes: enc(SKILL).length, text: SKILL }, { path: "noise.txt", program: false, bytes: 300, text: "\u0001".repeat(300) }] };
    expect("files" in readSkillCopy(before)).toBe(true);
  });

  it("keeps its copies and looks at keys the bucket takes", () => {
    expect(isBucketKey(copyKey("a".repeat(64)))).toBe(true);
    expect(isBucketKey(lookKey("b".repeat(64)))).toBe(true);
  });
});

describe("the name, the licence and what it asks to use", () => {
  const read = (text: string, extra: { path: string; text: string }[] = []) =>
    [{ path: "SKILL.md", text }, ...extra].map((f) => ({ path: f.path, program: false, data: enc(f.text), text: f.text }));

  it("reads the name and description from the top block, and what it asks to use as a line", () => {
    expect(headerOfCopy(read(SKILL), "x")).toMatchObject({ name: "safe-migrations", description: "Write a migration that can run on a live table.", asksToUse: "Bash, Read" });
  });

  it("refuses a top block with no name of its own, or none at all", () => {
    expect("why" in headerOfCopy(read("---\ndescription: d\n---\n"), "folder")).toBe(true);
    expect("why" in headerOfCopy(read("# no top block\n"), "folder")).toBe(true);
    expect("why" in headerOfCopy(read("---\nname: Not Plain\ndescription: d\n---\n"), "folder")).toBe(true);
  });

  it("finds the licence in the top block, then a licence file, then the repository's, else none", () => {
    expect(licenceOf(read(SKILL), SKILL, "Apache-2.0")).toEqual({ name: "MIT", where: "skill" });
    const plain = "---\nname: a\ndescription: d\n---\n";
    expect(licenceOf(read(plain, [{ path: "LICENSE.txt", text: "\nApache License\nVersion 2.0" }]), plain, "MIT")).toEqual({ name: "Apache License", where: "folder", file: "LICENSE.txt" });
    expect(licenceOf(read(plain), plain, "MIT")).toEqual({ name: "MIT", where: "repository" });
    expect(licenceOf(read(plain), plain, null)).toEqual({ name: null, where: "none" });
  });
});

const record = (name: string, extra: Partial<ImportedSkillRecord> = {}): ImportedSkillRecord => ({
  name,
  description: "What it is for.",
  source: { owner: "example-org", repo: "agent-skills", path: `skills/${name}`, ref: "main" },
  commit: "8b41d07c2e9f1a3b5d7c9e0f2a4b6c8d0e1f3a5b",
  committedAt: "2026-12-01T10:00:00.000Z",
  licence: { name: "MIT", where: "skill" },
  asksToUse: null,
  counts: { files: 2, bytes: 300, programs: 1 },
  copy: "c".repeat(64),
  addedBy: "dev-lee",
  addedAt: "2026-12-02T10:00:00.000Z",
  ...extra,
});

describe("the record and its bounds", () => {
  it("reads a record, removed ones kept", () => {
    const doc = { v: 1, skills: [record("a"), record("a", { removed: { by: "dev-lee", at: "2026-12-03T00:00:00.000Z" } }), record("b")] };
    expect(readImportedDoc(doc)?.skills).toHaveLength(3);
  });

  it.each([
    ["two live skills of one name", { v: 1, skills: [record("a"), record("a")] }],
    ["more than 50 live", { v: 1, skills: Array.from({ length: MAX_IMPORTED + 1 }, (_, i) => record(`s${i}`)) }],
    ["a description over a line", { v: 1, skills: [record("a", { description: "one\ntwo" })] }],
    ["a commit that is not one", { v: 1, skills: [record("a", { commit: "main" })] }],
    ["a copy key that is not a hash", { v: 1, skills: [record("a", { copy: "../x" })] }],
    ["a source path out of the repository", { v: 1, skills: [record("a", { source: { owner: "o", repo: "r", path: "../etc", ref: null } })] }],
    ["an adder who is no login", { v: 1, skills: [record("a", { addedBy: "<b>x</b>" })] }],
  ])("cannot read %s", (_what, doc) => {
    expect(readImportedDoc(doc)).toBeNull();
  });

  it("reads a look as a record without who added it", () => {
    const { addedBy: _a, addedAt: _b, ...look } = record("a");
    expect(readSkillLook({ v: 1, ...look })).toMatchObject({ name: "a" });
    expect(readSkillLook({ v: 1, ...look, name: "Bad Name" })).toBeNull();
  });
});

describe("switches and a run's input (rules 12, 13)", () => {
  it("keeps the switches by name, sorted, and none as absent", () => {
    const base = defaultRepoSkillSettings();
    expect(checkRepoSkillSettings({ ...base, imported: ["b", "a", "a"] })).toMatchObject({ ok: true, value: { imported: ["a", "b"] } });
    const none = checkRepoSkillSettings({ ...base, imported: [] });
    expect(none.ok && "imported" in none.value).toBe(false);
  });

  it("refuses more than 10 on, an ap- name, or a name no skill could have", () => {
    const base = defaultRepoSkillSettings();
    expect(checkRepoSkillSettings({ ...base, imported: Array.from({ length: MAX_IMPORTED_ON + 1 }, (_, i) => `s${i}`) }).ok).toBe(false);
    expect(checkRepoSkillSettings({ ...base, imported: ["ap-feature"] }).ok).toBe(false);
    expect(checkRepoSkillSettings({ ...base, imported: ["../x"] }).ok).toBe(false);
  });

  const runImport = { name: "safe-migrations", owner: "example-org", repo: "agent-skills", path: "skills/safe-migrations", commit: "8b41d07c2e9f1a3b5d7c9e0f2a4b6c8d0e1f3a5b", copy: "c".repeat(64) };

  it("carries the imports into a run's skills and reads them back", () => {
    const skills = runSkillsOf({ ...defaultRepoSkillSettings(), imported: ["safe-migrations"] }, null, [runImport]);
    expect(readRunSkills(JSON.parse(JSON.stringify(skills)))?.runImports).toEqual([runImport]);
  });

  it("reads an input from before as having none", () => {
    expect(readRunSkills(runSkillsOf(defaultRepoSkillSettings(), null))?.runImports).toBeUndefined();
  });

  it("refuses a run's imports that are not well formed, or more than 10", () => {
    expect(readRunImports([{ ...runImport, copy: "x" }])).toBeNull();
    expect(readRunImports([{ ...runImport, name: "ap-x" }])).toBeNull();
    expect(readRunImports([runImport, runImport])).toBeNull();
    expect(readRunImports(Array.from({ length: 11 }, (_, i) => ({ ...runImport, name: `s${i}` })))).toBeNull();
  });
});

describe("the run page's words (rules 15, 16, 17)", () => {
  it("says each way of being left out", () => {
    expect(importLeftOutText(["safe-migrations"], "relay")).toBe(
      "The imported skill safe-migrations was left out: in this run Claude's sign-in is within the agent's reach.",
    );
    expect(importLeftOutText(["a", "b"], "repository")).toBe("The imported skills a, b were left out: this repository has a skill of its own by those names.");
    expect(importLeftOutText(["ap-x"], "autopilot")).toMatch(/starts with ap-/);
    expect(importLeftOutText(["a"], "copy")).toMatch(/copy could not be read whole/);
  });

  it("names an imported skill only once a skill event says it was used", () => {
    const line = { imported: [{ name: "safe-migrations", source: "example-org/agent-skills", commit: "8b41d07c2e9f1a3b5d7c9e0f2a4b6c8d0e1f3a5b" }] };
    expect(importSentences(line, [])).toEqual([]);
    expect(importSentences(line, ["safe-migrations"])).toEqual(["Uses the imported skill safe-migrations, from example-org/agent-skills at 8b41d07."]);
  });

  it("keeps a skill line whose imported parts are not well formed, without them", () => {
    const line = {
      skill: "ap-feature",
      owner: "autopilot",
      why: "default",
      fallback: null,
      rubric: "ap-feature",
      missed: null,
      author: "Opus 5.5 · Max effort",
      planReviewer: "Codex · High effort",
      codeReviewer: "Codex · High effort",
    };
    expect(readSkillLine({ ...line, imported: [{ name: "<b>", source: "x", commit: "y" }] })).toEqual(line);
    expect(readSkillLine({ ...line, importsLeftOut: [{ name: "a", why: "relay" }] })?.importsLeftOut).toEqual([{ name: "a", why: "relay" }]);
    // Said as the run started: the default import removed, or the library not read.
    expect(readSkillLine({ ...line, importsLeftOut: [{ name: "a", why: "removed" }, { name: "b", why: "unread" }] })?.importsLeftOut).toEqual([
      { name: "a", why: "removed" },
      { name: "b", why: "unread" },
    ]);
  });
});

describe("imports a run could not be given as it started", () => {
  it("reads them with the run's skills, refuses a bad one, and reads a run from before without them", () => {
    const base = runSkillsOf(defaultRepoSkillSettings(), null);
    expect(base).not.toHaveProperty("importsMissing");
    const kept = runSkillsOf({ ...defaultRepoSkillSettings(), imported: ["safe-migrations"], defaultImport: "safe-migrations" }, null, [], [{ name: "safe-migrations", why: "removed" }]);
    expect(readRunSkills(JSON.parse(JSON.stringify(kept)))?.importsMissing).toEqual([{ name: "safe-migrations", why: "removed" }]);
    expect(readRunSkills({ ...kept, importsMissing: [{ name: "safe-migrations", why: "lost" }] })).toBeUndefined();
    expect(readRunSkills({ ...kept, importsMissing: [{ name: "../x", why: "unread" }] })).toBeUndefined();
    const { importsMissing: _gone, ...before } = kept;
    expect(readRunSkills(before)).not.toHaveProperty("importsMissing");
    expect(importLeftOutText(["a", "b"], "removed")).toBe("The imported skills a, b were left out: they were removed from the library before the run started.");
  });
});
