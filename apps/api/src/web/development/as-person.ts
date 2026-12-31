import { MERGE_AS_WORDS, UPDATE_AS_WORDS, type ActAsWhy } from "@autopilot/core";
import type { MergeMethod, MergeOutcome } from "@autopilot/connectors/github-pulls";
import { GitHubUserError, type GitHubUserRepo, type SendGuard } from "@autopilot/connectors/github-user";
import type { Deps } from "../../ports";
import { readPeople } from "../team/people";
import { actAsPerson, canKeepOf, whyNot } from "../team/github-token";
import { mergeToken } from "./facts";

/**
 * Merge and Update branch, in the name of the person who presses (docs/how-it-works.md, "Acting
 * as each person on GitHub").
 *
 * A merge from Autopilot goes out as the person who pressed Merge, with the GitHub permission
 * Autopilot keeps for them: GitHub names them, and holds them to its own rules, as on GitHub.
 * When Autopilot does not hold it (they never signed in since, or GitHub stopped taking it), or
 * GitHub does not let them merge there, nothing is merged, and the page says so in one way. It is
 * never merged in the App's own name instead: that would let anyone who may press Merge merge
 * what GitHub does not let them merge.
 *
 * One exception: an install that keeps no one's permission at all (no place for it, or its AWS
 * role may not keep people's secrets: Settings, Your account says so as `canKeep`) merges in the
 * App's own name, as it always did. Nobody there could merge from Autopilot otherwise.
 */

/** Who pressed: their GitHub number and login. A number not known (a fix kept before it was): null. */
export interface Presser {
  id: number | null;
  login: string;
}

/** A merge GitHub did not make, or one in the person's name Autopilot could not make: `as_you`, and why. */
export type AsYouOutcome = MergeOutcome | { merged: false; why: "as_you"; as: ActAsWhy; message: string };

/**
 * How one repository's pull requests are merged: in whose name, and the call, made ready only when it is needed.
 * The call's `guard`, when given (a merge by itself), is looked at just before each merge request,
 * with its token in hand: in the person's name before each attempt (the one after a renewed token
 * too), in the App's after its token is made. What it throws is thrown, and no request is sent.
 */
export interface MergeHand {
  as: "person" | "app";
  /** Makes what the merge needs (the App's token is made only now) and gives the call. */
  ready(): Promise<(number: number, sha: string, method?: MergeMethod, guard?: SendGuard) => Promise<AsYouOutcome>>;
}

/** A merge by itself stopped by its guard, just before its request: `reason` says why, in the page's words. */
export class MergeStopped extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "MergeStopped";
  }
}

/** Whether this install keeps anyone's GitHub permission: only one that keeps none merges in the App's name. */
async function keepsPermissions(deps: Deps, person: number | null): Promise<boolean> {
  return (await canKeepOf(deps, person ?? 0)) === "yes";
}

/**
 * The person's GitHub number when only their login is known: a merge that follows a fix of
 * conflicts kept before Autopilot kept the number. Null when Autopilot has no one of that login.
 */
async function idOf(deps: Deps, presser: Presser): Promise<number | null> {
  if (presser.id !== null) return presser.id;
  const people = (await readPeople(deps)).people;
  const found = Object.entries(people).find(([, one]) => one.login.toLowerCase() === presser.login.toLowerCase());
  return found ? Number(found[0]) : null;
}

/** Acts as the person on one repository, or why not. */
async function asPerson(deps: Deps, presser: Presser, repo: { owner: string; name: string }): Promise<{ ok: true; github: GitHubUserRepo } | { ok: false; why: ActAsWhy }> {
  const id = await idOf(deps, presser);
  if (id === null) return { ok: false, why: "not_connected" };
  return actAsPerson(deps, { id, login: presser.login }, repo);
}

/**
 * How the person who pressed merges in one repository, or why they cannot from Autopilot. Throws
 * when what it needs cannot be read (the bucket).
 */
export async function mergeHand(deps: Deps, presser: Presser, repo: { owner: string; name: string }): Promise<MergeHand | { why: ActAsWhy }> {
  if (!(await keepsPermissions(deps, presser.id))) {
    return {
      as: "app",
      ready: async () => {
        const merger = deps.ui.development.githubToMerge(repo.owner, repo.name, await mergeToken(deps, repo.owner, repo.name));
        return async (number, sha, method, guard) => {
          if (guard) await guard();
          return method && method !== "merge" ? merger.merge(number, sha, method) : merger.merge(number, sha);
        };
      },
    };
  }
  const act = await asPerson(deps, presser, repo);
  if (!act.ok) return { why: act.why };
  return { as: "person", ready: async () => (number, sha, method, guard) => mergeAsPerson(act.github, number, sha, method ?? "merge", guard) };
}

/** One merge in the person's name, as the App's merge says it: GitHub's own words are never read. */
async function mergeAsPerson(github: GitHubUserRepo, number: number, sha: string, method: MergeMethod, guard?: SendGuard): Promise<AsYouOutcome> {
  try {
    return { merged: true, ...(await github.merge({ pull: number, commit: sha, method, ...(guard ? { guard } : {}) })) };
  } catch (error) {
    if (!(error instanceof GitHubUserError)) throw error;
    const why = whyNot(error);
    if (why) return { merged: false, why: "as_you", as: why, message: MERGE_AS_WORDS[why] };
    if (error.status === 409) return { merged: false, why: "moved", message: "its head moved" };
    if (error.status === 405) return { merged: false, why: "not_mergeable", message: "its merge rules are not met, or it conflicts." };
    if (error.status === 422 || error.status === 200) return { merged: false, why: "refused", message: "it did not take the merge." };
    // Not answered, too many requests, or a failure on its side: try again.
    throw error;
  }
}

/** Update branch: what it did, in a sentence. */
export type UpdateOutcome = { updated: true } | { updated: false; said: string };

/**
 * Brings the base branch into a pull request's branch in the person's name, only while its head
 * is still `sha`. Never in the App's name: Update branch is not offered on an install that keeps
 * no one's permission.
 */
export async function updateAsPerson(deps: Deps, presser: Presser, repo: { owner: string; name: string }, number: number, sha: string): Promise<UpdateOutcome> {
  if (!(await keepsPermissions(deps, presser.id))) return { updated: false, said: "Update the branch on GitHub: Autopilot keeps no one's GitHub permission here." };
  const act = await asPerson(deps, presser, repo);
  if (!act.ok) return { updated: false, said: UPDATE_AS_WORDS[act.why] };
  try {
    await act.github.updateBranch({ pull: number, expectedHead: sha });
    return { updated: true };
  } catch (error) {
    if (!(error instanceof GitHubUserError)) throw error;
    const why = whyNot(error);
    if (why) return { updated: false, said: UPDATE_AS_WORDS[why] };
    // GitHub says 422 when the head is no longer that commit, or there is nothing to bring in.
    if (error.status === 422 || error.status === 409) return { updated: false, said: "It changed since this page read it. Look again before updating it." };
    throw error;
  }
}

/**
 * How a merge would go for this person in this repository now, for what a page offers: in their
 * name ("person"), in the App's ("app", an install that keeps no one's permission), or why
 * Autopilot cannot act as them. Throws when what it needs cannot be read (the bucket).
 */
export async function howActs(deps: Deps, presser: Presser, repo: { owner: string; name: string }): Promise<"person" | "app" | ActAsWhy> {
  if (!(await keepsPermissions(deps, presser.id))) return "app";
  const act = await asPerson(deps, presser, repo);
  return act.ok ? "person" : act.why;
}
