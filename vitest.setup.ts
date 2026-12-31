import { beforeEach } from "vitest";
import { setKeptClaudeModels, trustHandedClaudeModels } from "./packages/core/src/claude";
import { setRepositories } from "./packages/core/src/repos";
import { TEST_REPOS } from "./packages/core/test/repositories";

// The repositories are a setting (Settings, Repositories). Every test starts with the made-up
// organization's in force, as a copy that has read the setting would have them. And with no
// model added in Settings, Models: only what comes with Autopilot, by the strict rule of the
// control function and the web app (a worker's test switches on the worker's own).
setRepositories(TEST_REPOS);
beforeEach(() => {
  setRepositories(TEST_REPOS);
  setKeptClaudeModels(null);
  trustHandedClaudeModels(false);
});
