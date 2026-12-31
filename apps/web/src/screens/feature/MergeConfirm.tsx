import type { Ref } from "react";
import type { FeatureDetail, StoppedOnPull } from "../../api/types";
import { openFindingsLine } from "@autopilot/core/screens";
import { Button } from "../../components/Button";
import { plural } from "../../lib/format";
import { Picker } from "./ConflictCard";
import { behindLine, type Behind } from "./behind";
import { pullKey, pullName, type Conflicts } from "./conflicts";
import { shortName } from "../development/labels";

type Merges = FeatureDetail["can"]["merge"];

/**
 * What the merge confirm says of a pull request whose last run stopped before it finished: what
 * that run was asked, and what gets merged. Its checks and Codex's review are read as for any
 * commit: those of the commit the page shows.
 */
export function afterStopWords(stop: StoppedOnPull, how: { codexOlder?: boolean } = {}): string {
  const name = pullName(stop);
  if (stop.pushed === true) {
    // When Codex's review is of an older commit, the line after says so: it is not sent to read it here.
    const look = how.codexOlder ? "Look at the checks of that commit first." : "Look at the checks and Codex's review of that commit first.";
    return `The last run on ${name} stopped before it finished. It was asked to ${stop.asked}, and pushed to the branch before it stopped: what it pushed is merged too. ${look}`;
  }
  return `The last run on ${name} stopped before it finished. It was asked to ${stop.asked}. ${name} is merged as it stands${stop.pushed === false ? ", without that run's work" : ""}.`;
}

/** How a pull request is merged where its repository allows no merge commits, in a line. */
export function methodLine(pull: { repo: string; number: number; method?: "squash" | "rebase" }): string {
  const how = pull.method === "rebase" ? "rebased onto its base branch" : "squashed into one commit";
  return `GitHub allows no merge commits in ${shortName(pull.repo)}: ${pullName(pull)} is ${how}.`;
}

/**
 * What a Merge press does, as the confirm says it and its button reads:
 * - `fix`: a pull request conflicts, and its conflicts are fixed first (Fix conflicts and merge);
 * - `join`: Claude is fixing a pull request's conflicts now, and the merge follows (Merge when fixed);
 * - `anyway`: checks failed, and the merge goes past them (Merge anyway);
 * - `now`: nothing is in the way (Merge now).
 * A fix comes before failed checks: those of a pull request being fixed count for nothing, as
 * the fix's commit is what gets merged.
 */
export type MergeForm = "fix" | "join" | "anyway" | "now";

export const MERGE_BUTTON: Record<MergeForm, string> = {
  fix: "Fix conflicts and merge",
  join: "Merge when fixed",
  anyway: "Merge anyway",
  now: "Merge now",
};

/** The pull requests the press fixes first, the ones whose fix it joins, and the form it takes. */
export function mergeFormOf(merges: Merges, conflicts: Pick<Conflicts, "fixFirst" | "joins">) {
  const named = new Set(merges.map(pullKey));
  const fixFirst = conflicts.fixFirst.filter((pull) => named.has(pullKey(pull.pull)));
  const joins = conflicts.joins.filter((pull) => named.has(pullKey(pull.pull)));
  const fixed = new Set([...fixFirst, ...joins].map((pull) => pullKey(pull.pull)));
  // The rest are merged at the commit the page shows, past what failed on it.
  const rest = merges.filter((pull) => !fixed.has(pullKey(pull)));
  const failing = rest.filter((pull) => (pull.failedChecks ?? []).length > 0);
  const form: MergeForm = fixFirst.length > 0 ? "fix" : joins.length > 0 ? "join" : failing.length > 0 ? "anyway" : "now";
  return { form, fixFirst, joins, rest, failing };
}

/**
 * The confirm of the page's Merge feature, drawn under the page's row of actions: the answer to
 * that button. It names the pull requests in the order they merge, and says what the press does
 * about each: merged at the commit the page shows, its conflicts fixed first (with the model and
 * effort the fix runs on), or merged once the fix at work is done. Its button names that.
 */
export function MergeConfirm({
  merges,
  conflicts,
  merging,
  behind: older = [],
  onMerge,
  onCancel,
  boxRef,
  afterStop = null,
  openFindings = 0,
}: {
  merges: Merges;
  conflicts: Conflicts;
  /** Each pull request whose verdict or explanation was written before its latest commit. */
  behind?: readonly Behind[];
  /** The press is on its way to the server. */
  merging: boolean;
  onMerge(): void;
  onCancel(): void;
  boxRef: Ref<HTMLDivElement>;
  /** The last run on one of them stopped or failed while it was adding to it. Left out otherwise. */
  afterStop?: StoppedOnPull | null;
  /** The critical and high findings of the code review still open on the pull requests merged. */
  openFindings?: number;
}) {
  const { form, fixFirst, joins, rest, failing } = mergeFormOf(merges, conflicts);
  // The stopped run pushed to a pull request whose verdict or explanation is older: said once, together.
  const pushedOver = afterStop?.pushed === true ? (older.find((was) => pullKey(was.pull) === pullKey(afterStop)) ?? null) : null;
  const order = merges.map(pullName).join(", then ");
  const several = merges.length > 1;
  const fixes = form === "fix" || form === "join";
  // The server marks those without checks: the confirm says so, and the merge sends the mark back.
  const unchecked = rest.filter((pull) => pull.noChecks === true).map(pullName);
  const others = rest.map(pullName);
  const findingsLine = openFindingsLine(openFindings);

  return (
    <div className="feature-confirm" ref={boxRef} role="group" aria-label="Merge feature">
      <p>
        {`Merge ${plural(merges.length, "pull request")}${several ? " in this order" : ""}: ${order}. ${
          fixes
            ? "Nothing is merged until the conflicts are fixed."
            : several
              ? "Each is merged only if it is still the commit this page shows; a refusal stops the rest."
              : "It is merged only if it is still the commit this page shows."
        }`}
      </p>
      {afterStop !== null && <p>{afterStopWords(afterStop, { codexOlder: pushedOver?.codex != null })}</p>}
      {/* What was written before a pull request's latest commit: after the stopped run, whose push it may be. */}
      {older.map((was) => (
        <p key={pullKey(was.pull)}>{behindLine(was, { afterPush: was === pushedOver })}</p>
      ))}
      {fixFirst.map((pull) => (
        <p key={pullKey(pull.pull)}>
          {`${pullName(pull.pull)} has merge conflicts with ${pull.base ?? "its base branch"}. Claude fixes them first, then Autopilot merges it by itself once the checks on the fix's commit have passed. The fix's commit goes on top, and that is what gets merged.`}
        </p>
      ))}
      {joins.map((pull) => (
        <p key={pullKey(pull.pull)}>
          {`Claude is fixing the conflicts of ${pullName(pull.pull)} now. Autopilot merges it by itself once they are fixed and the checks on the fix's commit have passed. The fix's commit goes on top, and that is what gets merged.`}
        </p>
      ))}
      {fixes && others.length > 0 && (
        <p>
          {`Then ${others.join(" and ")} ${others.length === 1 ? "is" : "are"} merged only if still at the commit this page shows; a refusal stops the rest.`}
        </p>
      )}
      {unchecked.length > 0 && <p>No checks ran on {unchecked.join(" or ")}.</p>}
      {/* GitHub allows no merge commits there: merged the way it does allow. */}
      {merges.flatMap((pull) => (pull.method ? [<p key={`method:${pullKey(pull)}`}>{methodLine(pull)}</p>] : []))}
      {failing.map((pull) => (
        <p key={pullName(pull)} className="feature-confirm__failed">
          {plural(pull.failedChecks!.length, "check")} failed on {pullName(pull)}: {pull.failedChecks!.join(", ")}. The merge goes past{" "}
          {pull.failedChecks!.length === 1 ? "it" : "them"}. Look at the Evidence first: it says which tests fail because of the change.
        </p>
      ))}
      {findingsLine !== null && <p className="feature-confirm__failed">{findingsLine}</p>}
      {form === "fix" && <Picker value={conflicts.pick} onChange={conflicts.setPick} disabled={merging} />}
      <div className="feature-confirm__actions">
        <Button variant="primary" disabled={merging} onClick={onMerge}>
          {merging ? (fixes ? "Starting" : "Merging") : MERGE_BUTTON[form]}
        </Button>
        <Button variant="ghost" disabled={merging} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
