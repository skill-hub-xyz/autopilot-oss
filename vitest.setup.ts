import { beforeEach } from "vitest";
import { setRepositories } from "./packages/core/src/repos";
import { TEST_REPOS } from "./packages/core/test/repositories";

// The repositories are a setting (Settings, Repositories). Every test starts with the made-up
// organization's in force, as a copy that has read the setting would have them.
setRepositories(TEST_REPOS);
beforeEach(() => {
  setRepositories(TEST_REPOS);
});
