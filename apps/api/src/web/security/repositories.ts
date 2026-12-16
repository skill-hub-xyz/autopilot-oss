import { SECURITY_LIMITS, type SecurityRepo, type SecurityReposData } from "@autopilot/core";
import { toRepo, whenFor } from "@autopilot/core/security";
import { json } from "../../http";
import type { WebRoute } from "../route";
import { repositoriesSeen } from "./registry";
import { answering, readSettings, readSummary } from "./store";

/**
 * The repositories, each with its last scan and what is open in it.
 *
 * GET /api/security/repositories  SecurityReposData
 *
 * Three reads whatever the number of repositories: the list the GitHub App sees
 * (repositoriesSeen), the summary (readSummary) and the settings (readSettings); toRepo makes
 * each row, with whenFor for the schedule a repository goes by.
 */
export const listRepositories: WebRoute["handle"] = ({ deps }) =>
  answering(async () => {
    const [seen, summary, settings] = await Promise.all([repositoriesSeen(deps), readSummary(deps), readSettings(deps)]);
    const now = deps.now();
    const repos: SecurityRepo[] = [];
    for (const repository of seen.repositories) {
      const repo = toRepo(repository, summary.repositories[String(repository.id)], whenFor(settings, repository.id), now);
      if (repo !== null) repos.push(repo);
    }
    const data: SecurityReposData = {
      generatedAt: new Date(now).toISOString(),
      repos: repos.slice(0, SECURITY_LIMITS.repos),
      more: seen.more || repos.length > SECURITY_LIMITS.repos,
      // Everyone signed in may scan: the list of accounts is the door's.
      canScan: true,
      whyNot: null,
    };
    return json(200, data);
  });
