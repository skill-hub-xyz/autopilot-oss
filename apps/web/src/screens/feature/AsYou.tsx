import { useState } from "react";
import { MERGE_AS_WORDS, type ActAsWhy } from "@autopilot/core/screens";
import { SignedOutError, beginSignIn } from "../../api/client";
import { failureWords } from "../../api/resource";
import type { FeatureRepoRow } from "../../api/types";
import { Button } from "../../components/Button";
import { updateBranch } from "../development/api";
import "./as-you.css";

/**
 * The ticket page's part of acting as each person on GitHub (docs/design/README.md, "Ticket page:
 * merges in your name"): Merge and Update branch go out in the name of whoever presses.
 *
 * - SignInToMerge: Autopilot does not hold the reader's GitHub permission now, so Merge is not
 *   offered: one line, and Sign in again, the normal sign-in.
 * - OpenedAs: whose name the pull request carries on GitHub, a quiet line. One in Autopilot's
 *   own name says that GitHub does not stop the person who sent it from approving it.
 * - UpdateBranch: the base branch merged into a pull request that is behind it, where GitHub
 *   needs it up to date. Its checks run again after.
 */

export function SignInToMerge({ why }: { why: Exclude<ActAsWhy, "no_access"> }) {
  const [leaving, setLeaving] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  function signInAgain() {
    setLeaving(true);
    setFailed(null);
    beginSignIn().catch((cause: unknown) => {
      setLeaving(false);
      setFailed(failureWords(cause));
    });
  }
  return (
    <div className="as-you" role="group" aria-label="Merge">
      <p className="caption">{MERGE_AS_WORDS[why]} A merge from here goes out in your name on GitHub.</p>
      <Button variant="secondary" size="compact" disabled={leaving} onClick={signInAgain}>
        {leaving ? "Taking you to GitHub…" : "Sign in again"}
      </Button>
      {failed !== null && <p className="caption as-you__failed">{failed}</p>}
    </div>
  );
}

export function OpenedAs({ row }: { row: FeatureRepoRow }) {
  if (!row.openedAs) return null;
  return (
    <p className="caption as-you__opened">
      {row.openedAs.as === "person"
        ? `Opened on GitHub as ${row.openedAs.login}.`
        : "Opened on GitHub in Autopilot's name, as nobody's GitHub permission was on hand. GitHub does not stop the person who sent it from approving it."}
    </p>
  );
}

export function UpdateBranch({ ticketKey, row }: { ticketKey: string; row: FeatureRepoRow }) {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ text: string; bad: boolean } | null>(null);
  const pull = row.pull;
  if (!pull || (row.update !== true && said === null)) return null;
  async function press() {
    if (!pull) return;
    setBusy(true);
    setSaid(null);
    try {
      const answer = await updateBranch(ticketKey, { repo: pull.repo, number: pull.number, sha: pull.headSha });
      setSaid({ text: answer.said, bad: !answer.updated });
    } catch (cause) {
      if (!(cause instanceof SignedOutError)) setSaid({ text: failureWords(cause), bad: true });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="as-you as-you--update">
      {row.update === true && (
        <Button variant="secondary" size="compact" disabled={busy} onClick={() => void press()}>
          {busy ? "Updating branch…" : "Update branch"}
        </Button>
      )}
      <p className={said?.bad ? "caption as-you__failed" : "caption"}>
        {said?.text ?? "Brings the base branch into it, in your name. Its checks run again after."}
      </p>
    </div>
  );
}
