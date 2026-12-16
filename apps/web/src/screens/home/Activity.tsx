import { Card } from "../../components/Card";
import type { ActivityEvent } from "../../api/types";
import { ActorMark } from "../../components/ActorMark";
import { ExternalLink } from "../../components/ExternalLink";
import { formatAgo, plural } from "../../lib/format";
import { actorName } from "../../lib/labels";
import { Link, pathTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";

const SHOWN = 10;

/** Where an event opens: one about Autopilot's ticket on the ticket's page here, the rest where the server says. */
function EventLink({ event }: { event: ActivityEvent }) {
  if (event.ticketKey && isReady(PATHS.feature)) {
    return (
      <Link className="text-link" href={pathTo(PATHS.feature, { key: event.ticketKey })}>
        {event.text}
      </Link>
    );
  }
  return <ExternalLink href={event.url}>{event.text}</ExternalLink>;
}

/**
 * The last ten things the agent and people did, newest first: Autopilot's runs, and the pull
 * requests merged in the repositories. `merged30` counts those of the last 30 days. Those about
 * Autopilot's tickets open the ticket's page here.
 */
export function Activity({
  events,
  now,
  merged30 = null,
  mergedMore = false,
}: {
  events: ActivityEvent[];
  now: number;
  merged30?: number | null;
  /** More were merged than were counted. */
  mergedMore?: boolean;
}) {
  const latest = events.slice(0, SHOWN);
  return (
    <Card
      title="Activity"
      end={
        merged30 !== null && (
          <p className="caption">
            {mergedMore ? `${merged30}+ pull requests` : plural(merged30, "pull request")} merged
            in 30 days
          </p>
        )
      }
    >
      {latest.length === 0 ? (
        <p className="caption">Nothing has happened yet.</p>
      ) : (
        <ol className="activity" role="list">
            {latest.map((event) => {
              const ago = formatAgo(event.at, now);
              return (
                <li key={event.id} className="activity__item">
                  <ActorMark actor={event.actor} who={event.who} labelled={false} />
                  <div className="activity__body">
                    <p className="activity__text">
                      <EventLink event={event} />
                    </p>
                    <p className="caption">
                      {actorName(event.actor, event.who)}
                      {ago !== "" && (
                        <>
                          {" · "}
                          <time dateTime={event.at}>{ago}</time>
                        </>
                      )}
                    </p>
                  </div>
                </li>
              );
            })}
        </ol>
      )}
    </Card>
  );
}
