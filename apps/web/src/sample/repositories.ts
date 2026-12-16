/**
 * Settings, Repositories, made up: the sample workspace `example-org` and its three
 * repositories. The frame's data names them on every page (server.ts). `?sample=empty` is a new
 * install, with none yet; a save here is kept until the page is loaded again.
 */
import { checkRepositories } from "@autopilot/core/screens";
import type { RepositoriesData, RepoTarget, ShellRepo } from "../api/types";
import type { SampleRoute } from "./registry";

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const wait = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
const SLOW_MS = 2_500;

export const SAMPLE_REPOSITORIES: readonly RepoTarget[] = [
  {
    prefix: "[BE]",
    owner: "example-org",
    name: "backend",
    key: "backend",
    kind: "backend",
    what: "the backend: the API and the services behind both apps",
    tests: { runner: "go", flags: "-p 2", database: { migrations: "db/migrations" }, minutes: 15 },
    protected: ["infra/**", "deploy/**", "**/Dockerfile"],
  },
  {
    prefix: "[FE-RN]",
    owner: "example-org",
    name: "mobile",
    key: "mobile",
    kind: "mobile",
    what: "the mobile app (React Native)",
    tests: { runner: "jest", command: "npm test -- --ci", install: "npm ci", minutes: 12 },
    protected: ["e2e/**", "fastlane/**", ".husky/**"],
  },
  {
    prefix: "[FE-web]",
    owner: "example-org",
    name: "web",
    key: "web",
    kind: "web",
    what: "the web app",
    tests: { runner: "jest", command: "CI=true npm test", install: "npm ci", minutes: 8 },
    protected: ["amplify.yml"],
  },
];

/** What a save here keeps: null until one is made, so each case starts as it was. */
let saved: { list: RepoTarget[]; by: string; at: string } | null = null;

function listFor(scenario: string | null): readonly RepoTarget[] {
  if (saved) return saved.list;
  return scenario === "empty" ? [] : SAMPLE_REPOSITORIES;
}

/** The repositories as the frame's data names them. */
export function sampleShellRepos(scenario: string | null): ShellRepo[] {
  return listFor(scenario).map((repo) => ({
    key: repo.key,
    repo: `${repo.owner}/${repo.name}`,
    name: repo.name,
    kind: repo.kind,
    prefix: repo.prefix,
  }));
}

function data(scenario: string | null): RepositoriesData {
  const seeded = saved === null && scenario !== "empty";
  const at = saved?.at ?? (seeded ? ago(9 * 86_400_000) : null);
  return {
    repositories: [...listFor(scenario)],
    changedBy: saved?.by ?? null,
    changedAt: at,
    seeded,
    revision: at === null ? null : `${at}|${saved?.by ?? "autopilot"}`,
    canSave: true,
    generatedAt: new Date().toISOString(),
  };
}

export const REPOSITORIES_SAMPLES: readonly SampleRoute[] = [
  {
    method: "GET",
    path: "/api/settings/repositories",
    async answer({ scenario }) {
      if (scenario === "slow") await wait(SLOW_MS);
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "AWS" } };
      return { status: 200, body: data(scenario) };
    },
  },
  {
    method: "PUT",
    path: "/api/settings/repositories",
    async answer({ body, scenario }) {
      if (scenario === "slow") await wait(SLOW_MS);
      if (scenario === "error") return { status: 502, body: { error: "upstream", connector: "AWS" } };
      const asked = typeof body === "object" && body !== null ? (body as { repositories?: unknown; revision?: unknown }) : {};
      if (asked.revision !== data(scenario).revision) {
        return { status: 409, body: { error: "Someone changed the repositories since this page read them. The page shows theirs now: make the change again." } };
      }
      const checked = checkRepositories(asked.repositories);
      if (!checked.ok) return { status: 400, body: { error: checked.why } };
      saved = { list: checked.value, by: "sample-approver", at: new Date().toISOString() };
      return { status: 200, body: data(scenario) };
    },
  },
];
