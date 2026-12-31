import { ReviewMark } from "./ReviewMark";
import type { FeaturePart, FeatureRow, RepoKey } from "../../api/types";
import { DataTable } from "../../components/DataTable";
import type { Column } from "../../components/DataTable";
import { SparkIcon } from "../../components/icons";
import { StatusMark } from "../../components/StatusPill";
import { Waiting } from "../../components/Waiting";
import { formatAgo } from "../../lib/format";
import { repoLabel } from "../../lib/labels";
import { columnKeys, useRepos } from "../../lib/repos";
import { Link, pathTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import { HeldLine } from "../held";
import { stageMark } from "./labels";

const DAY = 86_400_000;

export type FeatureFilter = "in_flight" | "merged_30" | null;

/** Whether a feature is over: merged, done in Linear without a merge, or cancelled. */
const isOver = (row: FeatureRow) => row.status === "merged" || row.status === "done" || row.status === "cancelled";

export function featureShown(row: FeatureRow, filter: FeatureFilter, now: number): boolean {
  if (filter === "in_flight") return !isOver(row);
  if (filter === "merged_30") return row.status === "merged" && now - Date.parse(row.updatedAt) <= 30 * DAY;
  return true;
}

function PartCell({ part, row }: { part: FeaturePart | undefined; row: FeatureRow }) {
  if (part === undefined) return <span className="caption">none</span>;
  // Held for the tickets that block it in Linear: nothing starts yet.
  if (row.held && part.pull === null) return <StatusMark tone="neutral" label="Held" />;
  // A run that stopped to ask waits on a person, not on a fix.
  if (part.stage === "stopped" && row.next.kind === "answer") {
    return <StatusMark tone="attention" label="Needs answers" />;
  }
  const mark = stageMark(part.stage);
  // An agent at work: its run, or Claude fixing the pull request's merge conflicts.
  if (part.stage === "implementing" || part.stage === "fixing_conflicts" || part.stage === "merging") {
    return (
      <span className="dev-working">
        <SparkIcon />
        {mark.label}
      </span>
    );
  }
  // Merged by Autopilot by itself (Settings, Runs' "Merge automatically"): said beside it.
  if (part.stage === "merged" && part.autoMerged) {
    return (
      <span>
        <StatusMark tone={mark.tone} label={mark.label} />
        <span className="caption"> by Autopilot</span>
      </span>
    );
  }
  return <StatusMark tone={mark.tone} label={mark.label} />;
}

function NextCell({ row }: { row: FeatureRow }) {
  const feature = pathTo(PATHS.feature, { key: row.key });
  switch (row.next.kind) {
    case "watch":
      return isReady(PATHS.run) ? (
        <Link className="text-link" href={pathTo(PATHS.run, { ticket: row.key })}>
          {row.next.label}
          <span className="visually-hidden">, {row.key}</span>
        </Link>
      ) : (
        <span className="caption">Agent working</span>
      );
    case "merge":
    case "answer":
    case "open":
      return (
        <Link className="text-link" href={feature}>
          {row.next.label}
          <span className="visually-hidden">, {row.key}</span>
        </Link>
      );
    default:
      return <span className="caption">{row.next.label}</span>;
  }
}

function columns(now: number, repos: readonly RepoKey[]): Column<FeatureRow>[] {
  return [
    {
      key: "feature",
      header: "Feature",
      width: "fill",
      cell: (row) => (
        <span className="dev-stack">
          <Link className="dev-key" href={pathTo(PATHS.feature, { key: row.key })}>
            {row.key}
          </Link>
          <span className="dev-title" title={row.title}>
            {row.title}
          </span>
          {row.reviewing && <ReviewMark />}
          {row.conflicts && <span className="caption">{row.conflicts.line}</span>}
          {row.held && (
            <span className="caption">
              Held. <HeldLine held={row.held} ticketKey={row.key} />
            </span>
          )}
        </span>
      ),
    },
    ...repos.map(
      (repo): Column<FeatureRow> => ({
        key: `repo-${repo}`,
        header: repoLabel(repo),
        cell: (row) => <PartCell part={row.parts.find((part) => part.repo === repo)} row={row} />,
      }),
    ),
    {
      key: "next",
      header: "Next",
      // What an action on the ticket waits for stands here until it shows: Starting, Merged.
      cell: (row) => (
        <Waiting about={row.key}>
          <NextCell row={row} />
        </Waiting>
      ),
    },
    {
      key: "updated",
      header: "Updated",
      cell: (row) => <time dateTime={row.updatedAt}>{formatAgo(row.updatedAt, now)}</time>,
    },
  ];
}

/** Autopilot's tickets, one row each: where each repository's share stands, and what is next. */
export function FeaturesTable({ rows, now, loading = false }: { rows: FeatureRow[]; now: number; loading?: boolean }) {
  // A column for each repository Settings has, and for any other a row still names.
  const repos = columnKeys(useRepos(), rows.flatMap((row) => row.parts.map((part) => part.repo)));
  return (
    <DataTable
      caption="Features"
      columns={columns(now, repos)}
      rows={rows}
      rowKey={(row) => row.key}
      emptyLine="No feature fits the filter."
      skeletonRows={loading ? 4 : 0}
    />
  );
}
