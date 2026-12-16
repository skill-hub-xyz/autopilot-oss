import { repoByKey, type RepoOwnRead, type RepoOwnSkillsData, type RepoTarget } from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import { keptOwnSkills, repoOwnSkills, type OwnSkillsRead } from "../tickets/skills";
import type { WebCall } from "../route";

const WHAT = "GET /api/settings/skills/repos/:repo";

/** A file on the branch, on GitHub: each part of the branch and the path in its own escape. */
export const fileOnGitHub = (target: Pick<RepoTarget, "owner" | "name">, branch: string, path: string): string => {
  const parts = (text: string) => text.split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${encodeURIComponent(target.owner)}/${encodeURIComponent(target.name)}/blob/${parts(branch)}/${parts(path)}`;
};

function readOf(target: RepoTarget, kept: OwnSkillsRead): RepoOwnRead {
  const link = (path: string) => fileOnGitHub(target, kept.branch, path);
  return {
    at: new Date(kept.at).toISOString(),
    branch: kept.branch,
    skills: kept.skills.map((skill) => {
      const path = kept.paths[skill.name] ?? `.claude/skills/${skill.name}/SKILL.md`;
      return { name: skill.name, description: skill.description, path, url: link(path) };
    }),
    claudeMd: kept.claudeMd ? link("CLAUDE.md") : null,
    agentsMd: kept.agentsMd ? link("AGENTS.md") : null,
    commands: kept.commands,
  };
}

/**
 * Settings → Skills, the Repository part: the repository's own skills and what else its default
 * branch gives a run (docs/design/README.md, "Settings → Skills"). Read by everyone, as the tab
 * is. The same read and the same five minutes as the Send sheet's (repoOwnSkills): no second
 * reader. When GitHub fails it answers the last read that worked, marked failed, so the page
 * says so in one line with when that read was.
 */
export async function getRepoOwnSkills({ params, deps }: WebCall): Promise<HttpResponse> {
  const target = repoByKey(params.repo);
  if (!target) return json(404, { error: "no such repository" });
  try {
    const body: RepoOwnSkillsData = { repo: target.key, read: readOf(target, await repoOwnSkills(deps, target)) };
    return json(200, body);
  } catch (error) {
    deps.recent.note(WHAT, `the skills of ${target.owner}/${target.name} could not be read from GitHub: ${safeReason(error)}`);
    const last = keptOwnSkills(deps, target);
    const body: RepoOwnSkillsData = { repo: target.key, read: last === null ? null : readOf(target, last), failed: true };
    return json(200, body);
  }
}
