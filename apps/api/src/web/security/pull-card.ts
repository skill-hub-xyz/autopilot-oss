import type { PullExplanation } from "@autopilot/core";
import { pullCheckBranchKey, readKeptPullCheck, toPullSecurity, type KeptSettings } from "@autopilot/core/security";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import type { FeaturePullRead } from "../development/features";
import { readSettings } from "./store";

/**
 * The ticket page's Security check card: each pull request's check, beside the explanation of
 * its fix (GET /api/features/:key/explanations).
 *
 * From a pull request to its check: a run keeps each check also as the newest check of its
 * branch (pullCheckBranchKey, pull-check.ts), and a pull request knows its repository and
 * branch, so the check is one read, with nothing to look up first. Before that, the settings
 * are read once for the page, and only the pull requests of repositories whose setting is on are
 * read at all. The check shown is the one made at the pull request's head commit; when the
 * newest one is of an older commit, it is shown and said to be from before the latest commit.
 *
 * Only the ticket page shows it. A change that is not merged is not the repository's standing,
 * so nothing of it goes into Security's lists: the next scan of the default branch sees it once
 * it is merged.
 *
 * Nothing here can fail the page: whatever cannot be read leaves the field out, and the page
 * loads as before. An absent field means no card.
 */

/** Whether pull requests of a repository are checked, by its name as Autopilot names it. */
function checkedNamed(settings: KeptSettings, fullName: string): boolean {
  const name = fullName.toLowerCase();
  const own = settings.each.find((one) => one.repo.toLowerCase() === name);
  return (own ?? settings.when).onPull;
}

/** Sets `security` on each shown pull request that has a check to show. `shown[i]` is `found[i]`'s. Never throws. */
export async function addSecurityChecks(deps: Deps, found: readonly FeaturePullRead[], shown: PullExplanation[]): Promise<void> {
  const objects = deps.ui.security.objects;
  if (!objects || found.length === 0) return;
  let settings: KeptSettings;
  try {
    settings = await readSettings(deps);
  } catch (error) {
    deps.recent.note("security", `the pull requests' checks were not read: ${safeReason(error)}`);
    return;
  }
  await Promise.all(
    found.map(async (one, index) => {
      const entry = shown[index];
      if (!entry || !checkedNamed(settings, one.pull.repo)) return;
      try {
        const read = await objects.getJsonTagged(pullCheckBranchKey(one.pull.repo, one.detail.branch), { maxBytes: 1_000_000 });
        const kept = read === null ? null : readKeptPullCheck(read.value);
        if (kept !== null) entry.security = toPullSecurity(kept, one.detail.headSha);
      } catch (error) {
        deps.recent.note("security", `the check of ${one.pull.repo}#${one.detail.number} was not read: ${safeReason(error)}`);
      }
    }),
  );
}
