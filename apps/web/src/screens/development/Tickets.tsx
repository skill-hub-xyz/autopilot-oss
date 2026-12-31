import type { ReactNode } from "react";
import { ReviewMark } from "./ReviewMark";
import type { CommitRow, TeamTicketRow } from "../../api/types";
import { RepoChip } from "../../components/Chip";
import { DataTable } from "../../components/DataTable";
import type { Column } from "../../components/DataTable";
import { ExternalLink } from "../../components/ExternalLink";
import { StatusMark } from "../../components/StatusPill";
import { Waiting } from "../../components/Waiting";
import { formatAgo } from "../../lib/format";
import { Link, pathTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";

export type TicketFilter = "with" | "without" | null;

export const ticketShown = (row: TeamTicketRow, filter: TicketFilter) =>
  filter === "with" ? row.labelled : filter === "without" ? !row.labelled : true;

/** A ticket's key: its feature for one of Autopilot's, Linear for the rest. */
function TicketKey({ ticketKey, url, feature }: { ticketKey: string; url: string | null; feature: boolean }) {
  if (feature && isReady(PATHS.feature)) {
    return (
      <Link className="dev-key" href={pathTo(PATHS.feature, { key: ticketKey })}>
        {ticketKey}
      </Link>
    );
  }
  return (
    <span className="dev-key">
      <ExternalLink href={url}>{ticketKey}</ExternalLink>
    </span>
  );
}

/** The tick boxes of the tickets that can be sent: which are ticked, and what a tick does. */
export interface TicketTicks {
  picked: readonly string[];
  onTick(key: string, on: boolean): void;
}

/** A ticket is ticked to be sent with others: one not sent yet. */
const sendable = (row: TeamTicketRow) => !row.labelled;

function ticketColumns(now: number, ticks: TicketTicks | undefined, rows: readonly TeamTicketRow[]): Column<TeamTicketRow>[] {
  const can = rows.filter(sendable);
  const all = can.length > 0 && can.every((row) => ticks?.picked.includes(row.key));
  // The tick boxes sit in the Ticket column, before the key: a ticket with Autopilot has none, but its place.
  const tickAll =
    ticks === undefined ? null : (
      <label className="dev-tick">
        <input
          type="checkbox"
          aria-label="Tick every ticket shown that can be sent"
          checked={all}
          disabled={can.length === 0}
          onChange={(event) => {
            for (const row of can) if (ticks.picked.includes(row.key) !== event.target.checked) ticks.onTick(row.key, event.target.checked);
          }}
        />
      </label>
    );
  const tickOf = (row: TeamTicketRow) =>
    ticks === undefined ? null : sendable(row) ? (
      <label className="dev-tick">
        <input
          type="checkbox"
          aria-label={`Tick ${row.key} to send`}
          checked={ticks.picked.includes(row.key)}
          onChange={(event) => ticks.onTick(row.key, event.target.checked)}
        />
      </label>
    ) : (
      <span className="dev-tick" aria-hidden="true" />
    );
  const ticked = (row: TeamTicketRow, cell: ReactNode) =>
    ticks === undefined ? cell : (
      <span className="dev-ticked">
        {tickOf(row)}
        {cell}
      </span>
    );
  return [
    {
      key: "ticket",
      header:
        tickAll === null ? (
          "Ticket"
        ) : (
          <span className="dev-ticked">
            {tickAll}
            Ticket
          </span>
        ),
      width: "fill",
      cell: (row) =>
        ticked(
          row,
          <span className="dev-stack">
            <TicketKey ticketKey={row.key} url={row.url} feature={row.labelled} />
            <span className="dev-title" title={row.title}>
              {row.title}
            </span>
            {row.reviewing && <ReviewMark />}
          </span>,
        ),
    },
    { key: "repo", header: "Repo", cell: (row) => <RepoChip repo={row.repo} /> },
    // A ticket whose pull request was merged here reads Merged until Linear has closed it.
    { key: "state", header: "State", cell: (row) => <Waiting about={row.key}>{row.state}</Waiting> },
    {
      key: "autopilot",
      header: "Autopilot",
      cell: (row) =>
        row.labelled ? <StatusMark tone="primary" label="With Autopilot" /> : <span className="caption">Not sent</span>,
    },
    {
      key: "updated",
      header: "Updated",
      cell: (row) => <time dateTime={row.updatedAt}>{formatAgo(row.updatedAt, now)}</time>,
    },
  ];
}

/** The team's open tickets, the most recently changed first, with or without the label. */
export function TicketsTable({ rows, now, loading = false, ticks }: { rows: TeamTicketRow[]; now: number; loading?: boolean; ticks?: TicketTicks }) {
  return (
    <DataTable
      caption="Tickets"
      columns={ticketColumns(now, ticks, rows)}
      rows={rows}
      rowKey={(row) => row.key}
      emptyLine="No open ticket fits the filter."
      skeletonRows={loading ? 4 : 0}
    />
  );
}

function commitColumns(now: number, features: ReadonlySet<string>): Column<CommitRow>[] {
  return [
    {
      key: "commit",
      header: "Commit",
      cell: (row) => (
        <code className="dev-sha">
          <ExternalLink href={row.url}>{row.sha.slice(0, 7)}</ExternalLink>
        </code>
      ),
    },
    {
      key: "title",
      header: "Title",
      width: "fill",
      cell: (row) => <span title={row.title}>{row.title}</span>,
    },
    { key: "repo", header: "Repo", cell: (row) => <RepoChip repo={row.repo} /> },
    { key: "author", header: "Author", cell: (row) => row.author ?? <span className="caption">Not known</span> },
    {
      key: "ticket",
      header: "Ticket",
      cell: (row) =>
        row.ticketKey === null ? (
          <span className="caption">none</span>
        ) : (
          <TicketKey ticketKey={row.ticketKey} url={null} feature={features.has(row.ticketKey)} />
        ),
    },
    { key: "at", header: "When", cell: (row) => <time dateTime={row.at}>{formatAgo(row.at, now)}</time> },
  ];
}

/** The newest commits on each repository's default branch, newest first. */
export function CommitsTable({
  rows,
  now,
  features,
  loading = false,
}: {
  rows: CommitRow[];
  now: number;
  /** Autopilot's tickets: a commit of one links to its feature. */
  features: ReadonlySet<string>;
  loading?: boolean;
}) {
  return (
    <DataTable
      caption="Commits"
      columns={commitColumns(now, features)}
      rows={rows}
      rowKey={(row) => `${row.repo}:${row.sha}`}
      emptyLine="No commit fits the filter."
      skeletonRows={loading ? 4 : 0}
    />
  );
}
