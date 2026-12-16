import { useId } from "react";
import { canStart } from "@autopilot/core/screens";
import type { BacklogRow } from "../../api/types";
import { RepoChip } from "../../components/Chip";
import { ExternalLink } from "../../components/ExternalLink";
import { StatusMark } from "../../components/StatusPill";
import { plural } from "../../lib/format";
import { readinessLabel, readinessTone, startNote } from "../../lib/labels";
import { Link } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import { SendLink } from "../send/SendControl";

/** The reason most of the tickets that cannot start give, and how many give it. */
function commonReason(backlog: readonly BacklogRow[]): { reason: string; count: number } | null {
  const counts = new Map<string, number>();
  for (const row of backlog) {
    if (!canStart(row)) counts.set(row.reason, (counts.get(row.reason) ?? 0) + 1);
  }
  let best: { reason: string; count: number } | null = null;
  for (const [reason, count] of counts) if (!best || count > best.count) best = { reason, count };
  return best;
}

/**
 * The one obvious first action: start the best ready ticket. With none ready, the first ticket
 * a session can take all the same, as Claude asks for what it lacks. With none of those, it
 * says why most tickets cannot start, and where new work begins.
 */
export function StartHere({
  backlog,
  suggested,
  primary,
}: {
  backlog: BacklogRow[];
  suggested: string | null;
  /** Whether its button is the one Home asks for. Not while decisions wait. */
  primary: boolean;
}) {
  const titleId = useId();
  // The server's pick, or the first ready ticket when that one is not in the list any more,
  // or the first that lacks details.
  const row =
    backlog.find((entry) => entry.key === suggested && entry.readiness === "ready") ??
    backlog.find((entry) => entry.readiness === "ready") ??
    backlog.find((entry) => canStart(entry));
  const why = row ? null : commonReason(backlog);
  return (
    <section className="start-here" aria-labelledby={titleId}>
      <h2 id={titleId} className="section-title">
        Start here
      </h2>
      {row ? (
        <div className="start-here__card">
          <div className="start-here__body">
            <p className="start-here__line">
              <span className="home__ticket-key">
                <ExternalLink href={row.url}>{row.key}</ExternalLink>
              </span>
              <RepoChip repo={row.repo} />
              <StatusMark
                tone={readinessTone(row.readiness)}
                label={readinessLabel(row.readiness)}
              />
            </p>
            <p className="start-here__title">{row.title}</p>
            <p className="caption">
              {startNote(row)} Claude works on it in a session you can follow, then opens a pull
              request. Nothing is merged without you.
            </p>
          </div>
          <SendLink ticketKey={row.key} size="default" primary={primary} />
        </div>
      ) : (
        <p className="start-here__none">
          No ticket can start now.
          {why !== null && ` The most common reason: ${why.reason.toLowerCase()}, on ${plural(why.count, "ticket")}.`}{" "}
          {isReady(PATHS.newTask) ? (
            <>
              For new work, use <Link href={PATHS.newTask}>New task</Link>.
            </>
          ) : (
            "Add the autopilot label in Linear to send any ticket yourself."
          )}
        </p>
      )}
    </section>
  );
}
