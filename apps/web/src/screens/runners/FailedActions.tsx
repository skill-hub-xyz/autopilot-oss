import { useId, useState, type ReactNode } from "react";
import type { FailedRunDetail } from "../../api/types";
import { Button } from "../../components/Button";
import { markFlaky, rerunJob } from "./api";
import "./runners.css";

/**
 * What can be done about a failed run: re-run its failed job, and mark it as flaky or take the
 * mark off. A re-run that may deploy asks first, and says which commit it may send to
 * production. Runners' failed-run panel and the run's log page both show this. `children`
 * goes at the end of the row of buttons: a link, such as the run on GitHub.
 */
export function FailedActions({
  run,
  onChanged,
  children,
}: {
  run: FailedRunDetail;
  /** After the server took one: which it was. */
  onChanged: (what: "rerun" | "flaky") => void;
  children?: ReactNode;
}) {
  const [busy, setBusy] = useState<"rerun" | "flaky" | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** A re-run that may deploy waits here for the person to agree to the commit. */
  const [confirming, setConfirming] = useState(false);
  const rerunId = useId();
  const confirmId = useId();
  const act = async (kind: "rerun" | "flaky", work: () => Promise<string>) => {
    setBusy(kind);
    setError(null);
    setSaid(null);
    try {
      setSaid(await work());
      onChanged(kind);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "That did not work.");
    } finally {
      setBusy(null);
    }
  };
  const failedJob = run.failedJob;
  const deploys = run.deploys;
  const rerun = (job: { id: number; name: string }) =>
    act("rerun", async () => {
      await rerunJob(run.runnerId, job.id, deploys ?? undefined);
      return deploys === null ? `${job.name} is queued to run again.` : `${job.name} is queued to run again at commit ${deploys}.`;
    });
  const backToRerun = () => {
    setConfirming(false);
    window.setTimeout(() => document.getElementById(rerunId)?.focus(), 0);
  };
  return (
    <>
      <div className="runners__actions">
        {failedJob !== null && (
          <Button
            id={rerunId}
            variant="primary"
            size="compact"
            disabled={!run.canRerun || busy !== null || confirming}
            onClick={() => (deploys === null ? rerun(failedJob) : setConfirming(true))}
          >
            {busy === "rerun" ? "Re-running…" : "Re-run job"}
          </Button>
        )}
        <Button
          variant="tertiary"
          size="compact"
          disabled={busy !== null}
          onClick={() =>
            act("flaky", async () => {
              await markFlaky(run.runnerId, !run.flaky);
              return run.flaky ? "No longer marked as flaky." : "Marked as flaky.";
            })
          }
        >
          {run.flaky ? "Unmark as flaky" : "Mark as flaky"}
        </Button>
        {children}
      </div>
      {failedJob !== null && !run.canRerun && run.rerunNote !== null && <p className="caption">{run.rerunNote}</p>}
      {confirming && failedJob !== null && deploys !== null && (
        <div className="runners__confirm" role="group" aria-labelledby={confirmId}>
          <p id={confirmId} className="runners__confirm-line">
            Re-running {failedJob.name} may deploy commit <code className="runners__commit">{deploys}</code> to production.
          </p>
          <div className="runners__actions">
            <Button
              variant="primary"
              size="compact"
              disabled={busy !== null}
              onClick={() => {
                setConfirming(false);
                rerun(failedJob);
              }}
            >
              Re-run and deploy
            </Button>
            {/* Cancel takes the focus: a second press of Enter deploys nothing. */}
            <Button variant="tertiary" size="compact" autoFocus onClick={backToRerun}>
              Cancel
            </Button>
          </div>
        </div>
      )}
      <p className="runners__said" role="status">
        {said}
      </p>
      {error !== null && (
        <p className="runners__error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}
