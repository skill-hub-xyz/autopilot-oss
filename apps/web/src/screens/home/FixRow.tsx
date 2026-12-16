import type { ConflictWord, TicketRow } from "../../api/types";
import { RepoChip } from "../../components/Chip";
import { SparkIcon } from "../../components/icons";
import { formatAge } from "../../lib/format";
import { Link, pathTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";

/** A ticket whose pull request Claude is fixing the merge conflicts of, or that waits to merge after that fix. */
export type FixingTicket = TicketRow & { conflicts: ConflictWord };

/** Home's tickets an agent works on without a run: a fix of merge conflicts, and the merge after it. */
export const fixingIn = (tickets: readonly TicketRow[]): FixingTicket[] =>
  tickets.filter(
    (row): row is FixingTicket =>
      row.status === "agent_working" && (row.conflicts?.state === "fixing" || row.conflicts?.state === "merging"),
  );

/**
 * One such ticket among the runs going now: which ticket, what is happening in plain words, and
 * the way to its page, where the fix's steps show. It has no live run to watch, and no Stop.
 */
export function FixRow({ row, now }: { row: FixingTicket; now: number }) {
  const { conflicts } = row;
  const age = formatAge(conflicts.at, now);
  const page = isReady(PATHS.feature) ? pathTo(PATHS.feature, { key: row.key }) : null;
  return (
    <article className="in-flight__run" aria-label={`${row.key}: ${row.title}`}>
      <div className="in-flight__head">
        <span className="in-flight__mark">
          <SparkIcon />
          <span className="visually-hidden">Agent</span>
        </span>
        <p className="in-flight__title">
          <span className="in-flight__key">{row.key}</span> · {row.title}
        </p>
        {row.repo !== null && <RepoChip repo={row.repo} />}
        <span className="caption">
          {conflicts.state === "fixing" ? "Fixing conflicts" : "Merging"}
          {age !== "" && (
            <>
              {" · "}
              <time dateTime={conflicts.at}>{age === "just now" ? "just started" : age}</time>
            </>
          )}
        </span>
        {page !== null && (
          <span className="in-flight__end">
            <Link className="text-link" href={page}>
              See the steps<span className="visually-hidden">, {row.key}</span>
            </Link>
          </span>
        )}
      </div>
      <p className="caption">{conflicts.line}</p>
    </article>
  );
}
