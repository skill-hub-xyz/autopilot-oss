import type { RepoTarget } from "../src/repos";

/**
 * The repositories every test works on, of a made-up organization: what Settings, Repositories
 * would hold for it. Each test starts with them in force (vitest.setup.ts). Their prefixes, tests
 * and protected paths are those of a typical install: a Go backend whose tests need Postgres, a
 * React Native app, and a web app.
 */
export const TEST_ORG = "acme";

export const TEST_REPOS: readonly RepoTarget[] = [
  {
    prefix: "[BE]",
    owner: TEST_ORG,
    name: "api",
    key: "backend",
    kind: "backend",
    what: "the backend: the API and the services behind both apps",
    tests: { runner: "go", flags: "-p 2", database: { migrations: "pkg/auth/migrations" }, minutes: 15 },
    protected: ["infra/**", "deployment/**", "**/Dockerfile", ".dockerignore", ".LLMREADME"],
  },
  {
    prefix: "[FE-RN]",
    owner: TEST_ORG,
    name: "app",
    key: "mobile",
    kind: "mobile",
    what: "the mobile app (React Native)",
    tests: { runner: "jest", command: "npm test -- --ci --forceExit", install: "npm ci --legacy-peer-deps", minutes: 12 },
    protected: ["e2e/**", "codemagic.yaml", "fastlane/**", "Gemfile", "Gemfile.lock", ".bundle/**", ".husky/**"],
  },
  {
    prefix: "[FE-web]",
    owner: TEST_ORG,
    name: "site",
    key: "web",
    kind: "web",
    what: "the web app",
    tests: { runner: "jest", command: "CI=true npm test", install: "npm ci", minutes: 8 },
    protected: ["amplify.yml", "customHttp.yml"],
  },
];
