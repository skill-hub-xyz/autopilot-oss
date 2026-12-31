import { isRecord, type UpdateBranchResult } from "@autopilot/core";
import { safeReason } from "../../errors";
import { UpstreamError } from "../../home";
import { json, type HttpResponse } from "../../http";
import type { Deps } from "../../ports";
import { updateAsPerson } from "./as-person";
import { fixAtWork } from "./conflict-fixes";
import { byAutopilot, forgetPull, freshPull, targetOf } from "./facts";
import { gateFor, isTeamKey } from "./features";
import { ownOf } from "./own-pulls";

const SHA = /^[0-9a-f]{40}$/;

/**
 * POST /api/features/:key/update-branch: Update branch, on one of the ticket's open pull
 * requests that is behind its base branch where GitHub needs it up to date. The base is merged
 * into its branch in the name of the person who presses (as-person.ts), only while its head is
 * still the commit the page showed; its checks then run again on the new commit, and the page
 * says it waits for them. Never in the App's name.
 *
 * Only Autopilot's own pull requests, and never one that conflicts with its base branch: that
 * one's conflicts are fixed by Merge (conflicts.ts), and the page offers no second button for it.
 */
export async function updateBranch(key: string, body: unknown, who: { id: number; login: string }, deps: Deps): Promise<HttpResponse> {
  const where = `POST /api/features/${key}/update-branch`;
  if (!isTeamKey(deps, key)) return json(404, { error: "no such ticket" });
  const target = isRecord(body) && typeof body.repo === "string" ? targetOf(body.repo) : undefined;
  const number = isRecord(body) ? body.number : undefined;
  const sha = isRecord(body) ? body.sha : undefined;
  if (!target || typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0 || typeof sha !== "string" || !SHA.test(sha)) {
    return json(400, { error: "name a pull request and its head commit" });
  }
  // As the page names it: "web #14".
  const name = `${target.key} #${number}`;
  const answer = (result: UpdateBranchResult) => {
    deps.recent.note(where, `${who.login} ${result.updated ? "updated" : "could not update"} ${target.name}#${number}${result.updated ? "" : `: ${result.said}`}`);
    return json(200, result);
  };

  const gate = await gateFor(deps, key, where);
  if (!gate) return json(404, { error: "no such ticket" });
  if (!gate.open.some((part) => part.target === target && part.number === number)) {
    return answer({ updated: false, said: "It is no longer one of the ticket's open pull requests." });
  }
  let pull;
  try {
    pull = await freshPull(deps, target.owner, target.name, number, true);
  } catch (error) {
    throw error instanceof UpstreamError ? error : new UpstreamError("GitHub", error);
  }
  if (!pull || pull.state !== "open") return answer({ updated: false, said: "It is not open." });
  if (!byAutopilot(pull, await ownOf(deps, [pull], true))) return answer({ updated: false, said: "Autopilot did not open it: update it on GitHub." });
  if (pull.headSha !== sha) return answer({ updated: false, said: "It changed since this page read it. Look again before updating it." });
  // Conflicts are the fixer's: Merge fixes them, then merges.
  if (pull.mergeable === false) return answer({ updated: false, said: "It conflicts with its base branch. Press Merge to fix it." });
  const objects = deps.ui.development.writes;
  if (objects && (await fixAtWork(deps, objects, target, number).catch(() => false))) {
    return answer({ updated: false, said: "Its conflicts are being fixed: that brings it up to date." });
  }

  let outcome;
  try {
    outcome = await updateAsPerson(deps, who, target, number, sha);
  } catch (error) {
    deps.recent.note(where, `GitHub failed: ${safeReason(error)}`);
    return answer({ updated: false, said: "GitHub could not be reached. Try again." });
  } finally {
    forgetPull(deps, target.owner, target.name, number);
  }
  if (!outcome.updated) return answer({ updated: false, said: outcome.said });
  return answer({ updated: true, said: `${name} is being brought up to date with ${pull.base ?? "its base branch"}. Its checks run again.` });
}
