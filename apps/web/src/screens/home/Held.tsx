import type { HeldWord, TicketRow } from "../../api/types";
import { Card } from "../../components/Card";
import { RepoChip } from "../../components/Chip";
import { StatusMark } from "../../components/StatusPill";
import { formatAge } from "../../lib/format";
import { Link, pathTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import { HeldLine } from "../held";

/** A ticket Autopilot holds for the tickets that block it in Linear. */
export type HeldTicket = TicketRow & { held: HeldWord };

/** Home's held tickets, those held longest first. */
export const heldIn = (tickets: readonly TicketRow[]): HeldTicket[] =>
  tickets
    .filter((row): row is HeldTicket => row.held !== undefined)
    .sort((a, b) => Date.parse(a.held.since) - Date.parse(b.held.since));

/**
 * Waiting to start: the tickets Autopilot holds until the tickets they start after have merged,
 * whether the wait was set in Autopilot or Linear has them as blocked. Nothing here waits on a
 * person: each starts by itself once what it waits for is in. Each row says what it waits for and
 * leads to the ticket's page, where it can be started anyway; See the Queue shows them all with
 * their lines. None held: the region is not there.
 */
export function Held({ tickets, now }: { tickets: HeldTicket[]; now: number }) {
  if (tickets.length === 0) return null;
  return (
    <Card
      title="Waiting to start"
      end={
        // The Queue draws them all, with what each starts after.
        <Link className="text-link" href={`${PATHS.development}?tab=queue`}>
          See the Queue
        </Link>
      }
    >
      {tickets.map((row) => {
        const age = formatAge(row.held.since, now);
        const page = isReady(PATHS.feature) ? pathTo(PATHS.feature, { key: row.key }) : null;
        return (
          <article key={row.key} className="in-flight__run" aria-label={`${row.key}: ${row.title}`}>
            <div className="in-flight__head">
              <StatusMark tone="neutral" label="Held" />
              <p className="in-flight__title">
                <span className="in-flight__key">{row.key}</span> · {row.title}
              </p>
              {row.repo !== null && <RepoChip repo={row.repo} />}
              {age !== "" && (
                <span className="caption">
                  Held <time dateTime={row.held.since}>{age === "just now" ? "just now" : `for ${age}`}</time>
                </span>
              )}
              {page !== null && (
                <span className="in-flight__end">
                  <Link className="text-link" href={page}>
                    Open<span className="visually-hidden"> {row.key}</span>
                  </Link>
                </span>
              )}
            </div>
            <p className="caption">
              <HeldLine held={row.held} ticketKey={row.key} />
            </p>
          </article>
        );
      })}
    </Card>
  );
}
