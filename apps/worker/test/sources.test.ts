import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ANSWERS_HEADING, runSources, type RunInput } from "@autopilot/core";
import { figmaFor, sourcesOf } from "../src/sources";

/** What a coding run reports it works from, for the live run screen's Working from. */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function clone(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "autopilot-sources-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

function input(change: { description?: string; repo?: string; requested?: string[]; tools?: RunInput["tools"] } = {}): RunInput {
  return {
    runId: "0123456789ab",
    issue: { id: "i", key: "ENG-42", title: "[FE-web] Fix the login", description: change.description ?? "Fix the login.", url: "https://example.com/ENG-42" },
    repo: { owner: "acme", name: change.repo ?? "site", cloneUrl: "https://example.com/x.git", defaultBranch: "main" },
    branch: "autopilot/eng-42-fix-login",
    github: { token: "t", expiresAt: "2030-01-01T00:00:00Z" },
    author: { name: "bot", email: "bot@example.com" },
    ...(change.requested ? { continues: 7, requested: change.requested } : {}),
    ...(change.tools ? { tools: change.tools } : {}),
  };
}

const answer = [ANSWERS_HEADING, "", "From sample-approver, in Autopilot, 7 Dec. Claude asked:", "", "- Keep the name?", "", "Answer:", "", "Yes."].join("\n");
const FIGMA = "https://www.figma.com/design/abc123/Login?node-id=1-2";
const figmaTool = { id: "figma", url: "https://mcp.figma.com/mcp", access: "read" as const, tokenKey: "figma@https://mcp.figma.com" };
/** The worker's tokens, by key: Figma's, saved for its own address. */
const TOKENS = { "figma@https://mcp.figma.com": "figma-token" };

describe("what a coding run works from", () => {
  it("counts the answers in the description and the comments it reads, and finds CLAUDE.md", async () => {
    const dir = clone({ "CLAUDE.md": "# Rules\n" });
    expect(await sourcesOf(input({ description: `Fix the login.\n\n${answer}` }), dir)).toEqual({
      answers: 1,
      comments: 0,
      rules: "CLAUDE.md",
      figma: "none",
    });
    // However many answers the description holds, the account reaches the screen.
    const many = await sourcesOf(input({ description: Array.from({ length: 100 }, () => answer).join("\n\n") }), dir);
    expect(many.answers).toBe(100);
    expect(runSources(JSON.parse(JSON.stringify(many)))).toEqual(many);
    // A run that adds to its pull request reads the changes asked for since: those with words.
    const more = await sourcesOf(input({ requested: ["Rename it.", "  \n", "And the test."] }), clone());
    expect(more).toMatchObject({ answers: 0, comments: 2, rules: null });
  });

  it("takes a link to a rules file in the clone for the file, but not a folder of that name", async () => {
    const dir = clone({ "AGENTS.md": "# Rules\n" });
    symlinkSync("AGENTS.md", path.join(dir, "CLAUDE.md"));
    expect((await sourcesOf(input(), dir)).rules).toBe("CLAUDE.md");
    const folder = clone({ "CLAUDE.md/notes.md": "not a file at the root\n" });
    expect((await sourcesOf(input(), folder)).rules).toBeNull();
  });

  it("says nothing about a file outside the clone that a link leads to", async () => {
    // The runner can read where the agent cannot: what is there must not show.
    const outside = clone({ "rules.md": "# Not the repository's\n" });
    const absolute = clone();
    symlinkSync(path.join(outside, "rules.md"), path.join(absolute, "CLAUDE.md"));
    expect((await sourcesOf(input(), absolute)).rules).toBeNull();
    const relative = clone();
    symlinkSync(path.join("..", path.basename(outside), "rules.md"), path.join(relative, "CLAUDE.md"));
    expect((await sourcesOf(input(), relative)).rules).toBeNull();
    // A folder beside the clone whose name starts with the clone's is outside it too.
    const near = clone();
    const twin = `${near}-twin`;
    dirs.push(twin);
    mkdirSync(twin);
    writeFileSync(path.join(twin, "CLAUDE.md"), "# Beside it\n");
    symlinkSync(path.join("..", path.basename(twin), "CLAUDE.md"), path.join(near, "CLAUDE.md"));
    expect((await sourcesOf(input(), near)).rules).toBeNull();
    // Nothing there at the end of the link: no rules either.
    const dangling = clone();
    symlinkSync("missing.md", path.join(dangling, "CLAUDE.md"));
    expect((await sourcesOf(input(), dangling)).rules).toBeNull();
  });

  it("says whether a design is needed, linked and reachable", () => {
    // The backend has no screens: without a link it needs no design.
    expect(figmaFor(input({ repo: "api" }))).toBe("not_ui");
    // A link comes first, wherever the run is: what it could open is what it says.
    expect(figmaFor(input({ repo: "api", description: `See ${FIGMA}` }))).toBe("unreachable");
    expect(figmaFor(input({ repo: "api", description: `See ${FIGMA}`, tools: [figmaTool] }), TOKENS)).toBe("design");
    expect(figmaFor(input())).toBe("none");
    expect(figmaFor(input({ description: `See ${FIGMA}` }))).toBe("unreachable");
    expect(figmaFor(input({ description: `See ${FIGMA}`, tools: [figmaTool] }), TOKENS)).toBe("design");
    expect(figmaFor(input({ repo: "app", description: `See ${FIGMA}`, tools: [figmaTool] }), TOKENS)).toBe("design");
    // Another server is not Figma's.
    const linear = { id: "linear", url: "https://mcp.linear.app/mcp", access: "read" as const, tokenKey: null };
    expect(figmaFor(input({ description: `See ${FIGMA}`, tools: [linear] }))).toBe("unreachable");
  });

  it("counts a Figma server only when Claude Code can be given it", async () => {
    const linked = input({ description: `See ${FIGMA}`, tools: [figmaTool] });
    // The run names Figma, but this worker lacks its token: Claude Code is not given it.
    expect(figmaFor(linked)).toBe("unreachable");
    expect(figmaFor(linked, {})).toBe("unreachable");
    // A token saved for another address is not sent to Figma either.
    const elsewhere = { ...figmaTool, tokenKey: "figma@https://elsewhere.example.com" };
    expect(figmaFor(input({ description: `See ${FIGMA}`, tools: [elsewhere] }), { [elsewhere.tokenKey]: "t" })).toBe("unreachable");
    // A key that names no address counts as saved for another.
    const bare = { ...figmaTool, tokenKey: "figma" };
    expect(figmaFor(input({ description: `See ${FIGMA}`, tools: [bare] }), { figma: "t" })).toBe("unreachable");
    // A Figma server that needs no token is given as it is.
    const open = { ...figmaTool, tokenKey: null };
    expect(figmaFor(input({ description: `See ${FIGMA}`, tools: [open] }))).toBe("design");
    // As the clone says it.
    expect((await sourcesOf(linked, clone())).figma).toBe("unreachable");
    expect((await sourcesOf(linked, clone(), TOKENS)).figma).toBe("design");
  });
});
