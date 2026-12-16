import type { RunInput } from "@autopilot/core";
import type { StepKit } from "./kit";

export interface OpenPull {
  url: string;
  number: number;
}

/**
 * Where the run works: a branch of its own, made at the end (`new`); the open pull request it
 * adds to (`pull`); or the branch an earlier run of the ticket saved its work to, at the commit
 * the branch is at now (`saved`), on which this run builds and then opens the pull request.
 */
export type BranchPlace = { kind: "new" } | { kind: "pull"; pull: OpenPull } | { kind: "saved"; commit: string };

/**
 * Whether the run's branch is free, belongs to the open pull request this run adds to, or holds
 * the work an earlier run of the ticket saved there.
 *
 * Autopilot never pushes over another commit, so a branch left by an earlier run would stop this
 * one at the very end. Two branches are not in the way. One is the head of the pull request the
 * run's input names (`continues`). The ticket was labelled again while Autopilot's pull request
 * for it was open, and the control function checked that pull request before it launched the
 * run: open, opened by Autopilot, on this branch of this repository. The run confirms it is still
 * the open pull request on the branch, then works on that branch and adds a commit to it.
 *
 * The other is the branch an earlier run saved Claude's work to as it stopped (`saved`, which
 * the control function read from that run's note). The run builds on the branch as it is now,
 * whoever added to it since, and pushes on top of it: nothing is lost. A saved branch that is
 * gone was deleted on purpose: the run starts afresh from the default branch.
 *
 * Otherwise an existing branch ends the run now, as it always has. A run that was to add to a
 * pull request whose branch is gone stops instead: that pull request is closed with it, and the
 * next label starts afresh.
 */
export async function branchToWorkOn(kit: StepKit, input: RunInput): Promise<BranchPlace> {
  const { ctx } = kit;
  const { repo, branch, continues, saved } = input;
  const remote = await kit.git(
    undefined,
    ["ls-remote", "--heads", "--", repo.cloneUrl, `refs/heads/${branch}`],
    { what: "Checking that the branch is free", token: input.github.token },
  );
  if (remote.stdout.trim() === "") {
    if (saved !== undefined) {
      ctx.log.step(`The branch the earlier run saved its work to, ${branch}, is gone: this run starts from the default branch`);
    }
    if (continues === undefined) return { kind: "new" };
    throw kit.stop(
      "blocked",
      `This run was to add to pull request #${continues}, but its branch \`${branch}\` is gone, and the pull request with it. Add the label again to start afresh with a pull request of its own.`,
    );
  }
  if (continues === undefined && saved !== undefined) {
    const tip = remote.stdout.trim().split(/\s/)[0] ?? "";
    if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(tip)) throw new Error("GitHub did not say which commit the branch is at.");
    ctx.log.step(
      tip === saved
        ? `The branch holds the work an earlier run saved at ${saved.slice(0, 12)}: this run builds on it`
        : `The branch has moved on since an earlier run saved its work at ${saved.slice(0, 12)}: this run builds on it as it is now, at ${tip.slice(0, 12)}`,
    );
    return { kind: "saved", commit: tip };
  }
  if (continues === undefined) {
    throw kit.stop(
      "blocked",
      `The branch \`${branch}\` already exists. Delete it (close its pull request first), then add the label again.`,
    );
  }

  let pull: OpenPull | null = null;
  try {
    pull = await ctx.findPull({ token: input.github.token, owner: repo.owner, name: repo.name, head: branch });
  } catch (error) {
    ctx.log.step(`The branch's pull request could not be looked up: ${kit.describe(error)}`);
    throw kit.stop(
      "failed",
      `This run was to add to pull request #${continues}, but GitHub did not say whether it is still open. Add the label again to try once more.`,
    );
  }
  if (!pull || pull.number !== continues) {
    throw kit.stop(
      "blocked",
      `This run was to add to pull request #${continues}, but that pull request is no longer open on \`${branch}\`. Delete the branch, then add the label again.`,
    );
  }
  ctx.log.step(`The branch is the head of open pull request #${pull.number}: this run adds to it`);
  return { kind: "pull", pull };
}

/**
 * Before a run adds its commit to the pull request it continues: whether that pull request is
 * still the open one on the branch. It was when the run began (branchToWorkOn), and a run takes
 * hours: a person may have merged or closed it on GitHub meanwhile. The push would not notice.
 * Its lease only refuses a branch that moved or is gone, and a repository that keeps the branches
 * of merged pull requests leaves this one as it was. The commit would land on a branch whose
 * pull request is over, where nobody looks, while the ticket says it was added. So the run ends
 * here instead, and says what it did not push. It ends as over, not stuck (`pullOver`): the
 * ticket gets the same note as when the tick stops such a run (apps/api/src/pull-over.ts).
 *
 * When GitHub does not say, it is asked again a few times, a little apart (STILL_OPEN_WAITS_MS).
 * When it still does not, nothing is pushed: the run ends saying so, with Claude's session and
 * change kept as for any run that failed after Claude finished (runWorker's keepOnFail), so the
 * ticket's next run picks the work up.
 */
export async function stillOpen(
  kit: StepKit,
  at: { pull: OpenPull; token: string; owner: string; name: string; branch: string },
): Promise<void> {
  let over: boolean | null = await lookUpOver(kit, at);
  for (const wait of STILL_OPEN_WAITS_MS) {
    if (over !== null) break;
    await kit.sleep(wait);
    over = await lookUpOver(kit, at);
  }
  if (over === null) {
    throw kit.stop(
      "failed",
      `GitHub did not say whether pull request #${at.pull.number} is still open, so nothing was pushed to \`${at.branch}\`: a commit there could be lost if it was merged or closed meanwhile. Claude's work is kept, and the ticket's next run picks it up: try again.`,
    );
  }
  if (!over) return;
  throw kit.stop(
    "blocked",
    `Pull request #${at.pull.number} was merged or closed on GitHub while this run worked, so this run's commit was not pushed to \`${at.branch}\`: nobody would see it there. If the change is still wanted, send the ticket again: its next run starts on a new branch, with a pull request of its own.`,
    undefined,
    { pullOver: true },
  );
}

/**
 * Whether the pull request a run adds to is over: merged or closed on GitHub since the run
 * began, so that it is no longer the open one on the branch. False when GitHub does not say.
 * Asked before anything is pushed to its branch: by the run for its commit (stillOpen), and
 * for the default branch's new commits merged in on the way (steps/newest.ts).
 */
export async function pullIsOver(
  kit: StepKit,
  at: { pull: OpenPull; token: string; owner: string; name: string; branch: string },
): Promise<boolean> {
  return (await lookUpOver(kit, at)) === true;
}

/** How long the last look before a push waits before each time it asks GitHub again. */
export const STILL_OPEN_WAITS_MS = [5_000, 15_000, 30_000];

/** Whether the pull request is over, or null when GitHub does not say. */
async function lookUpOver(
  kit: StepKit,
  at: { pull: OpenPull; token: string; owner: string; name: string; branch: string },
): Promise<boolean | null> {
  let now: OpenPull | null;
  try {
    now = await kit.ctx.findPull({ token: at.token, owner: at.owner, name: at.name, head: at.branch });
  } catch (error) {
    kit.ctx.log.step(`Whether pull request #${at.pull.number} is still open could not be looked up: ${kit.describe(error)}`);
    return null;
  }
  return now?.number !== at.pull.number;
}

/**
 * Pushes the runner's branch, by its full name, as a compare-and-swap. `after` is the commit the
 * branch is expected to be at on GitHub, as this run last saw it or pushed it: null for a branch
 * this push creates, which must not exist yet.
 *
 * The push carries that expectation as a lease (`--force-with-lease=refs/heads/<branch>:<after>`,
 * empty after the colon for a new branch), and GitHub takes it only while the branch is exactly
 * as expected. A plain push would not be enough: it only refuses to drop commits, so a branch
 * someone created at the base after the run looked, or moved back meanwhile, would still take
 * this run's commit. The lease is why the flag says "force", and it never forces anything over
 * another commit: before pushing, the run checks that the expected commit is an ancestor of what
 * it pushes. So every push adds commits on top of the branch as it was, fast-forward only.
 *
 * When the branch is not as expected, the run ends saying so, and nothing is pushed.
 */
export async function pushBranch(
  kit: StepKit,
  at: { trusted: string; cloneUrl: string; branch: string; token: string; after: string | null },
): Promise<void> {
  const ref = `refs/heads/${at.branch}`;
  if (at.after !== null) {
    const adds = await kit
      .git(at.trusted, ["merge-base", "--is-ancestor", at.after, "HEAD"], { what: "Checking that the push only adds commits" })
      .then(
        () => true,
        () => false,
      );
    if (!adds) {
      throw kit.stop(
        "failed",
        `This run's commit does not build on \`${at.branch}\` as the run found it, so it was not pushed. Autopilot never pushes over another commit.`,
      );
    }
  }
  // What is pushed: a push GitHub took whose answer was lost leaves the branch at just this.
  const pushing = (await kit.git(at.trusted, ["rev-parse", "--verify", "HEAD"], { what: "Reading the commit to push" })).stdout.trim();
  try {
    await kit.git(at.trusted, ["push", "--quiet", `--force-with-lease=${ref}:${at.after ?? ""}`, "origin", `HEAD:${ref}`], {
      what: "Pushing the branch",
      token: at.token,
      timeoutMs: 2 * 60_000,
    });
  } catch (error) {
    const now = await kit
      .git(undefined, ["ls-remote", "--heads", "--", at.cloneUrl, ref], {
        what: "Reading the branch on GitHub",
        token: at.token,
      })
      .then((run) => run.stdout.trim().split(/\s/)[0] || null)
      .catch(() => undefined);
    if (now === pushing) {
      kit.ctx.log.step(`GitHub took the push of ${pushing.slice(0, 12)}, though its answer was lost on the way`);
      return;
    }
    if (now !== undefined && now !== at.after) {
      throw kit.stop(
        "failed",
        at.after === null
          ? `The branch \`${at.branch}\` was created on GitHub while this run worked, so this run's commit was not pushed. Autopilot never pushes over another commit. Delete the branch (close its pull request first), then add the label again.`
          : `Someone else changed \`${at.branch}\` on GitHub while this run worked, so this run's commit was not pushed. Autopilot never pushes over another commit. Label the ticket again to start from the branch as it is now.`,
      );
    }
    throw error;
  }
}
