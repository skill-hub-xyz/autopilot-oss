import type { HomeScreen, Summary as Numbers } from "../../api/types";
import { plural } from "../../lib/format";
import { Link } from "../../lib/router";
import { PATHS } from "../../routes";

/** A count as shown and as said: "100+" is "at least 100", and a dash is "not known". */
function count(value: number | null | undefined, atLeast = false) {
  if (value === null || value === undefined) return { value: "–", spoken: "not known" };
  return atLeast
    ? { value: `${value}+`, spoken: `at least ${value}` }
    : { value: String(value), spoken: String(value) };
}

type WeekAgo = NonNullable<HomeScreen["weekAgo"]>;
type PullsDetail = NonNullable<HomeScreen["openPullsDetail"]>;

/** "3 more than last week", "2 fewer than last week", "the same as last week". Null without both figures. */
export function changeWords(now: number | null | undefined, before: number | null | undefined): string | null {
  if (now === null || now === undefined || before === null || before === undefined) return null;
  const change = now - before;
  if (change === 0) return "the same as last week";
  return `${Math.abs(change)} ${change > 0 ? "more" : "fewer"} than last week`;
}

/** "3 months", "19 days", "5 hours": how old something is, said roughly. */
export function oldWords(iso: string, now: number): string {
  const hours = Math.max(0, (now - Date.parse(iso)) / 3_600_000);
  if (hours < 24) return plural(Math.max(1, Math.floor(hours)), "hour");
  const days = Math.floor(hours / 24);
  if (days < 60) return plural(days, "day");
  if (days < 730) return plural(Math.floor(days / 30), "month");
  return plural(Math.floor(days / 365), "year");
}

/** "2 drafts · oldest 3 months", "no drafts · oldest 19 days". */
export function pullsWords(detail: PullsDetail, now: number): string {
  const drafts = detail.drafts === 0 ? "no drafts" : plural(detail.drafts, "draft");
  return detail.oldestAt === null ? drafts : `${drafts} · oldest ${oldWords(detail.oldestAt, now)}`;
}

/**
 * Four numbers: the team's open tickets, how many of them are ready for Autopilot, the open
 * pull requests across the repositories, and those merged in the last seven days. They are
 * there before the first run. A count that stopped short of the whole is shown with a plus:
 * of more open tickets than were read, only those read were judged.
 *
 * Each leads where it is looked into (the tickets, the pull requests, Insights), and says what
 * changed since a week ago once a week of days is kept, one line each: Open PRs says how many are
 * drafts and how old the oldest is when it knows, and the change only when it does not.
 */
export function Summary({
  summary,
  shippedWeek,
  weekAgo,
  pulls,
  now = Date.now(),
}: {
  summary: Numbers;
  shippedWeek?: number | null;
  weekAgo?: WeekAgo;
  pulls?: PullsDetail | null;
  now?: number;
}) {
  const tiles = [
    {
      label: "Open tickets",
      ...count(summary.openTickets, summary.more),
      href: `${PATHS.development}?tab=tickets`,
      notes: [summary.more ? null : changeWords(summary.openTickets, weekAgo?.openTickets)],
    },
    {
      label: "Ready for Autopilot",
      ...count(summary.ready, summary.more),
      href: `${PATHS.development}?tab=tickets`,
      notes: [summary.more ? null : changeWords(summary.ready, weekAgo?.ready)],
    },
    {
      label: "Open PRs",
      ...count(summary.openPulls, summary.pullsMore === true),
      href: `${PATHS.development}?tab=pulls`,
      // One line per tile: what the open pull requests are, when known; otherwise the change since last week.
      notes: [pulls ? pullsWords(pulls, now) : summary.pullsMore === true ? null : changeWords(summary.openPulls, weekAgo?.openPulls)],
    },
    {
      label: "Shipped this week",
      ...count(shippedWeek, summary.mergedMore === true),
      href: PATHS.insights,
      notes: [summary.mergedMore === true ? null : changeWords(shippedWeek, weekAgo?.shippedWeek)],
    },
  ];
  return (
    <dl className="summary">
      {tiles.map((tile) => (
        <div key={tile.label} className="summary__tile">
          <dt className="caption">{tile.label}</dt>
          <dd className="summary__value">
            <Link className="summary__link" href={tile.href}>
              {tile.spoken === tile.value ? (
                tile.value
              ) : (
                <>
                  <span aria-hidden="true">{tile.value}</span>
                  <span className="visually-hidden">{tile.spoken}</span>
                </>
              )}
            </Link>
          </dd>
          {tile.notes
            .filter((note): note is string => note !== null)
            .map((note) => (
              <dd key={note} className="summary__note caption">
                {note}
              </dd>
            ))}
        </div>
      ))}
    </dl>
  );
}
