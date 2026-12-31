import { describe, expect, it } from "vitest";
import { MAX_REPO_SKILLS, signSession, type RepoOwnSkillsData } from "@autopilot/core";
import { SKILLS_TTL_MS, SKILL_READS_AT_ONCE } from "../src/web/tickets/skills";
import { fileOnGitHub } from "../src/web/settings/repo-own";
import { NOW, RUN_KEY, http, httpEvent, noted, setup, type World } from "./world";

/**
 * Settings → Skills, the Repository part: what a repository itself gives a run, read from its
 * default branch as the Send sheet reads its skills, and kept the same five minutes.
 */

const ORIGIN = "https://autopilot.example.test";
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const session = () => signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3600 }, RUN_KEY);
const get = (path: string, token = session()) => httpEvent("GET", path, "", { origin: ORIGIN, authorization: `Bearer ${token}` });
// A member reads it too: the route is not an admin's (team.test.ts checks every settings route).
const own = async (deps: Parameters<typeof http>[1], repo: string) => {
  const answer = await http(get(`/api/settings/skills/repos/${repo}`), deps);
  return { status: answer.statusCode, body: JSON.parse(answer.body) as RepoOwnSkillsData };
};
const SKILL = (name: string, description = `The ${name} skill.`) => `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`;
const BLOB = "https://github.com/acme/api/blob/main";
const AT = new Date(NOW).toISOString();

describe("a repository's own skills in Settings → Skills", () => {
  it("lists each with its description, its file and a link to it, and says what else the branch gives a run", async () => {
    const { deps } = setup({
      web: WEB_ON,
      person: null,
      files: {
        api: {
          ".claude/skills/api-change/SKILL.md": SKILL("api-change", "Change an endpoint: handler, validation and tests together."),
          // The name is the front matter's, not the folder's.
          ".claude/skills/db/SKILL.md": SKILL("migration", "Add a migration that can run on a live table."),
          // Autopilot's names are left out, as the worker leaves them out.
          ".claude/skills/ap-feature/SKILL.md": SKILL("ap-feature"),
          // No description: not a skill Claude Code would load.
          ".claude/skills/notes/SKILL.md": "---\nname: notes\n---\n",
          "CLAUDE.md": "# Rules\n",
          "AGENTS.md": "# Agents\n",
          ".claude/commands/release.md": "Cut a release.",
          ".claude/commands/db/reset.md": "Reset the database.",
          ".claude/commands/README.txt": "not a command",
          "docs/CLAUDE.md": "not at the root",
        },
      },
    });
    expect(await own(deps, "backend")).toEqual({
      status: 200,
      body: {
        repo: "backend",
        read: {
          at: AT,
          branch: "main",
          skills: [
            {
              name: "api-change",
              description: "Change an endpoint: handler, validation and tests together.",
              path: ".claude/skills/api-change/SKILL.md",
              url: `${BLOB}/.claude/skills/api-change/SKILL.md`,
            },
            { name: "migration", description: "Add a migration that can run on a live table.", path: ".claude/skills/db/SKILL.md", url: `${BLOB}/.claude/skills/db/SKILL.md` },
          ],
          claudeMd: `${BLOB}/CLAUDE.md`,
          agentsMd: `${BLOB}/AGENTS.md`,
          commands: 2,
        },
      },
    });
  });

  it("says plainly when the repository has no skills of its own, nor any rules file", async () => {
    const { deps } = setup({ web: WEB_ON, person: null, files: { site: { "src/App.tsx": "", "docs/AGENTS.md": "" } } });
    expect(await own(deps, "web")).toEqual({
      status: 200,
      body: { repo: "web", read: { at: AT, branch: "main", skills: [], claudeMd: null, agentsMd: null, commands: 0 } },
    });
  });

  it("shares the Send sheet's read and its five minutes: GitHub is asked once", async () => {
    const { deps, asked } = setup({ web: WEB_ON, person: null, files: { api: { ".claude/skills/api/SKILL.md": SKILL("api") } } });
    await own(deps, "backend");
    await http(get("/api/repos/backend/skills"), deps);
    await own(deps, "backend");
    expect(asked.filter((line) => line.startsWith("github tree api"))).toHaveLength(1);
    expect(asked.filter((line) => line.startsWith("github file api/"))).toEqual(["github file api/.claude/skills/api/SKILL.md with token-read"]);
  });

  it("reads every folder a run looks at, a few at a time, and none past them", async () => {
    const files: Record<string, string> = {};
    const folder = (i: number) => `s${String(i).padStart(3, "0")}`;
    for (let i = 0; i <= MAX_REPO_SKILLS; i++) files[`.claude/skills/${folder(i)}/SKILL.md`] = SKILL(folder(i));
    const { deps, asked } = setup({ web: WEB_ON, person: null, files: { api: files } });
    let now = 0;
    let most = 0;
    const repo = deps.repo;
    deps.repo = (...args) => {
      const port = repo(...args);
      return {
        ...port,
        fileText: async (path, ref) => {
          most = Math.max(most, ++now);
          await new Promise((resolve) => setTimeout(resolve, 1));
          now--;
          return port.fileText(path, ref);
        },
      };
    };
    const names = (await own(deps, "backend")).body.read?.skills.map((skill) => skill.name);
    // The Send sheet's list and Settings' are past thirty: as many as a run is given.
    expect(names).toEqual(Array.from({ length: MAX_REPO_SKILLS }, (_, i) => folder(i)));
    const read = asked.filter((line) => line.startsWith("github file api/"));
    expect(read).toHaveLength(MAX_REPO_SKILLS);
    // The one past them a run leaves out too (the worker's skills.ts), so it is never asked for.
    expect(read.some((line) => line.includes(folder(MAX_REPO_SKILLS)))).toBe(false);
    expect(most).toBe(SKILL_READS_AT_ONCE);
  });

  it("answers the last read that worked, marked failed, when GitHub cannot be read", async () => {
    const { deps, world } = setup({ web: WEB_ON, person: null, files: { api: { ".claude/skills/api/SKILL.md": SKILL("api"), "CLAUDE.md": "" } } });
    const first = await own(deps, "backend");
    expect(first.body.failed).toBeUndefined();
    // Five minutes on, the read is asked again, and GitHub fails.
    world.treeError = new Error("GitHub answered 502");
    deps.now = () => NOW + SKILLS_TTL_MS + 1;
    const failed = await own(deps, "backend");
    expect(failed).toEqual({ status: 200, body: { repo: "backend", read: first.body.read, failed: true } });
    expect(failed.body.read?.at).toBe(AT);
    expect(noted(deps).at(-1)).toBe("GET /api/settings/skills/repos/:repo | the skills of acme/api could not be read from GitHub: Error: GitHub answered 502");
    // Back again: the next read is fresh, and no longer failed.
    delete world.treeError;
    const back = await own(deps, "backend");
    expect(back.body.failed).toBeUndefined();
    expect(back.body.read?.at).toBe(new Date(NOW + SKILLS_TTL_MS + 1).toISOString());
  });

  it("answers no read at all, marked failed, when GitHub has never been read in this copy", async () => {
    const { deps } = setup({ web: WEB_ON, person: null, files: {}, treeError: new Error("GitHub answered 502") });
    expect(await own(deps, "web")).toEqual({ status: 200, body: { repo: "web", read: null, failed: true } });
  });

  it("knows no repository Autopilot does not work on", async () => {
    const { deps } = setup({ web: WEB_ON, person: null, files: {} });
    expect((await own(deps, "nowhere")).status).toBe(404);
  });

  it("links each file on its branch, every part escaped", () => {
    expect(fileOnGitHub({ owner: "acme", name: "api" }, "release/2.0", ".claude/skills/a b/SKILL.md")).toBe(
      "https://github.com/acme/api/blob/release/2.0/.claude/skills/a%20b/SKILL.md",
    );
  });
});
