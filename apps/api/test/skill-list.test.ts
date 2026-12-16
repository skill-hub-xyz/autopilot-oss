import { beforeEach, describe, expect, it, vi } from "vitest";
import { LIBRARY_SKILLS, defaultRepoSkillSettings, signSession, type RepoSkillSettings } from "@autopilot/core";
import { NOW, RUN_KEY, http, httpEvent, setup, type World } from "./world";

/**
 * The Send sheet's list of skills in two groups (docs/design/README.md, "Skills: the library,
 * roles and reviews"): Autopilot's library, as Settings → Skills has it for the repository, and
 * the repository's own. Settings → Skills is stood in for here: skill-settings.ts is asked, and
 * answers what each test says.
 */

const settings = vi.hoisted(() => ({ byRepo: new Map<string, unknown>(), asked: [] as string[] }));
vi.mock("../src/skill-settings", () => ({
  skillsFor: async (_deps: unknown, repo: string) => {
    settings.asked.push(repo);
    return settings.byRepo.get(repo) ?? defaultRepoSkillSettings();
  },
}));

const ORIGIN = "https://autopilot.example.test";
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const session = () =>
  signSession({ v: 1, id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null, exp: NOW / 1000 + 3600 }, RUN_KEY);
const get = (path: string) => httpEvent("GET", path, "", { origin: ORIGIN, authorization: `Bearer ${session()}` });
const bodyOf = (response: { body: string }) => JSON.parse(response.body) as Record<string, unknown>;
const SKILL = (name: string) => `---\nname: ${name}\ndescription: The ${name} skill.\n---\n# ${name}\n`;
const LIBRARY = LIBRARY_SKILLS.map(({ name, summary }) => ({ name, summary }));

beforeEach(() => {
  settings.byRepo.clear();
  settings.asked.length = 0;
});

describe("the skills the Send sheet offers", () => {
  it("come in two groups: Autopilot's library and the repository's own, with the default and the author's binding", async () => {
    const { deps } = setup({
      web: WEB_ON,
      person: null,
      files: { "api": { ".claude/skills/api/SKILL.md": SKILL("api") } },
    });
    const body = bodyOf(await http(get("/api/repos/backend/skills"), deps));
    expect(body).toEqual({
      repo: "backend",
      skills: [{ name: "api", description: "The api skill." }],
      library: LIBRARY,
      defaultSkill: "ap-feature",
      author: { model: "claude-opus-5-5", effort: "max" },
      generatedAt: new Date(NOW).toISOString(),
    });
    expect(settings.asked).toEqual(["acme/api"]);
  });

  it("offers Autopilot's group to a repository with no skills of its own", async () => {
    const { deps } = setup({ web: WEB_ON, person: null, files: { app: { "src/App.tsx": "" } } });
    for (const repo of ["web", "mobile", "backend"]) {
      const body = bodyOf(await http(get(`/api/repos/${repo}/skills`), deps));
      expect(body.skills, repo).toEqual([]);
      expect(body.library, repo).toEqual(LIBRARY);
      expect(body.defaultSkill, repo).toBe("ap-feature");
    }
  });

  it("leaves out a library skill switched off for the repository, and starts the sheet from its author binding", async () => {
    const off: RepoSkillSettings = {
      ...defaultRepoSkillSettings(),
      // Off for this test: the default itself is never off in real settings, but the list must not offer what is.
      off: ["ap-feature"],
      bindings: { ...defaultRepoSkillSettings().bindings, author: { model: "claude-sonnet-5-5", effort: "high" } },
    };
    settings.byRepo.set("acme/site", off);
    const { deps } = setup({ web: WEB_ON, person: null, files: { site: {} } });
    const body = bodyOf(await http(get("/api/repos/web/skills"), deps));
    expect(body.library).toEqual([]);
    expect(body.author).toEqual({ model: "claude-sonnet-5-5", effort: "high" });
  });

  it("leaves out a repository's skill named ap-, a name only Autopilot's skills have", async () => {
    const { deps } = setup({
      web: WEB_ON,
      person: null,
      files: {
        "api": {
          ".claude/skills/ap-feature/SKILL.md": SKILL("ap-feature"),
          ".claude/skills/renamed/SKILL.md": SKILL("ap-other"),
          ".claude/skills/api/SKILL.md": SKILL("api"),
        },
      },
    });
    const body = bodyOf(await http(get("/api/repos/backend/skills"), deps));
    expect(body.skills).toEqual([{ name: "api", description: "The api skill." }]);
    expect(body.library).toEqual(LIBRARY);
  });

  it("reads the settings each time, while the repository's skills are kept for five minutes", async () => {
    const { deps } = setup({ web: WEB_ON, person: null, files: { site: {} } });
    expect(bodyOf(await http(get("/api/repos/web/skills"), deps)).library).toEqual(LIBRARY);
    settings.byRepo.set("acme/site", { ...defaultRepoSkillSettings(), off: ["ap-feature"] });
    expect(bodyOf(await http(get("/api/repos/web/skills"), deps)).library).toEqual([]);
  });
});
