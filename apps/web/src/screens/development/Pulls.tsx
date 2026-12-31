import { useEffect, useRef, useState } from "react";
import { useActions } from "../../api/actions";
import { failureWords } from "../../api/resource";
import type { OpenPullRow } from "../../api/types";
import { Button } from "../../components/Button";
import { RepoChip } from "../../components/Chip";
import { DataTable } from "../../components/DataTable";
import type { Column } from "../../components/DataTable";
import { ExternalLink } from "../../components/ExternalLink";
import { SparkIcon } from "../../components/icons";
import { StatusMark } from "../../components/StatusPill";
import { formatAge } from "../../lib/format";
import { Link, pathTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import { ticketCloses } from "../waits";
import { askCodex, mergePull } from "./api";
import { checksMark, reviewText, shortName } from "./labels";

export type PullFilter = "agent" | "people" | "yours" | null;

export function pullShown(row: OpenPullRow, filter: PullFilter): boolean {
  if (filter === "agent") return row.author.kind === "agent";
  if (filter === "people") return row.author.kind === "person";
  if (filter === "yours") return row.author.you;
  return true;
}

/**
 * Merge is offered on Autopilot's own pull requests once their checks passed, or they have none.
 * Checks GitHub did not give just now are not known, and offer nothing. People's pull requests
 * are merged on GitHub. The server looks again before it merges.
 */
export const canMerge = (row: OpenPullRow) =>
  row.author.kind === "agent" &&
  !row.draft &&
  row.checksStale !== true &&
  (row.checks === "passed" || row.checks === "none");

/** Codex can be asked for a pull request it has not given its word on. */
export const canAsk = (row: OpenPullRow, canReview: boolean) =>
  canReview && !row.draft && row.reviewBy !== "codex" && !canMerge(row);

/** What happened to a pull request on this page: told above the table. */
export interface PullNews {
  tone: "done" | "failed";
  text: string;
}

type Step = { step: "idle" } | { step: "confirm" } | { step: "busy" } | { step: "asked" } | { step: "merged" };

function Action({
  row,
  canReview,
  onNews,
  onMerged,
}: {
  row: OpenPullRow;
  canReview: boolean;
  onNews: (news: PullNews) => void;
  onMerged: () => void;
}) {
  const [now, setNow] = useState<Step>({ step: "idle" });
  const actions = useActions();
  const box = useRef<HTMLSpanElement>(null);
  const before = useRef(now.step);
  useEffect(() => {
    if (now.step === "confirm" || (before.current === "confirm" && now.step === "idle")) {
      box.current?.querySelector("button")?.focus();
    }
    before.current = now.step;
  }, [now.step]);
  const name = `${shortName(row.fullName)} #${row.number}`;

  // Merged here: the row says so until the list, read again at once, leaves it out.
  if (now.step === "merged") return <StatusMark tone="completed" label="Merged" />;

  // GitHub's merge rules would not let it merge now: why stands in Merge's place.
  if (canMerge(row) && row.githubBlocks) return <span className="caption dev-why">{row.githubBlocks}</span>;

  if (canMerge(row)) {
    // Without checks, the confirm says so, and the merge says it was meant without them.
    const noChecks = row.checks === "none";
    const merge = () => {
      setNow({ step: "busy" });
      mergePull({ repo: row.fullName, number: row.number, sha: row.headSha, ...(noChecks ? { noChecks: true } : {}) }).then(
        (result) => {
          setNow({ step: result.merged ? "merged" : "idle" });
          if (result.merged) {
            onNews({ tone: "done", text: `Merged ${name}.` });
            // Linear closes the ticket a few seconds later: until then it is still listed as open.
            if (row.ticketKey !== null) actions.wait(ticketCloses(row.ticketKey));
            onMerged();
          } else {
            onNews({ tone: "failed", text: `${name} was not merged. ${result.reason}` });
          }
        },
        (cause: unknown) => {
          setNow({ step: "idle" });
          onNews({ tone: "failed", text: `${name} was not merged. ${failureWords(cause)}` });
        },
      );
    };
    if (now.step === "confirm" || now.step === "busy") {
      return (
        <span className="dev-action" ref={box}>
          {noChecks && <span className="caption">No checks ran on this pull request.</span>}
          {row.method && (
            <span className="caption">{row.method === "rebase" ? "Rebased: the repository allows no merge commits." : "Squashed: the repository allows no merge commits."}</span>
          )}
          <Button variant="primary" size="compact" disabled={now.step === "busy"} onClick={merge} aria-label={`Confirm merging ${name}`}>
            {now.step === "busy" ? "Merging" : "Confirm"}
          </Button>
          <Button variant="ghost" size="compact" disabled={now.step === "busy"} onClick={() => setNow({ step: "idle" })}>
            Cancel
          </Button>
        </span>
      );
    }
    return (
      <span className="dev-action" ref={box}>
        <Button variant="secondary" size="compact" onClick={() => setNow({ step: "confirm" })} aria-label={`Merge ${name}`}>
          Merge
        </Button>
      </span>
    );
  }

  if (canAsk(row, canReview)) {
    const ask = () => {
      setNow({ step: "busy" });
      askCodex(row.fullName, row.number).then(
        () => {
          setNow({ step: "asked" });
          onNews({ tone: "done", text: `Codex is reviewing ${name}. Its verdict comes as a comment on the pull request.` });
        },
        (cause: unknown) => {
          setNow({ step: "idle" });
          onNews({ tone: "failed", text: `Codex was not asked about ${name}. ${failureWords(cause)}` });
        },
      );
    };
    return (
      <span className="dev-action" ref={box}>
        <Button
          variant="tertiary"
          size="compact"
          disabled={now.step === "busy" || now.step === "asked"}
          onClick={ask}
          aria-label={`Ask Codex to review ${name}`}
        >
          {now.step === "busy" ? "Asking" : now.step === "asked" ? "Asked" : "Ask Codex"}
        </Button>
      </span>
    );
  }
  return null;
}

function columns(now: number, canReview: boolean, onNews: (news: PullNews) => void, onMerged: () => void): Column<OpenPullRow>[] {
  return [
    {
      key: "pull",
      header: "Pull request",
      width: "fill",
      cell: (row) => (
        <span className="dev-stack">
          <span className="dev-title" title={row.title}>
            <ExternalLink href={row.url}>{row.title}</ExternalLink>
          </span>
          <span className="caption">
            {shortName(row.fullName)} #{row.number}
            {row.draft && " · draft"}
            {row.reviewing && " · you review it"}
            {row.ticketKey !== null && (
              <>
                {" · "}
                {isReady(PATHS.feature) ? (
                  <Link href={pathTo(PATHS.feature, { key: row.ticketKey })}>{row.ticketKey}</Link>
                ) : (
                  row.ticketKey
                )}
              </>
            )}
          </span>
        </span>
      ),
    },
    { key: "repo", header: "Repo", cell: (row) => <RepoChip repo={row.repo} /> },
    {
      key: "author",
      header: "Author",
      cell: (row) =>
        row.author.kind === "agent" ? (
          <span className="dev-working">
            <SparkIcon />
            Claude
          </span>
        ) : row.author.you ? (
          "You"
        ) : (
          (row.author.login ?? "Someone")
        ),
    },
    {
      key: "checks",
      header: "Checks",
      cell: (row) => {
        const mark = checksMark(row.checks, row.checksStale === true);
        return <StatusMark tone={mark.tone} label={mark.label} />;
      },
    },
    { key: "review", header: "Review", cell: (row) => reviewText(row.review, row.reviewBy).label },
    {
      key: "age",
      header: "Age",
      cell: (row) => <time dateTime={row.openedAt}>{formatAge(row.openedAt, now)}</time>,
    },
    {
      key: "action",
      header: "Action",
      cell: (row) => <Action row={row} canReview={canReview} onNews={onNews} onMerged={onMerged} />,
    },
  ];
}

/** Every open pull request of the repositories in Settings, agent and human. */
export function PullsTable({
  rows,
  now,
  canReview,
  loading = false,
  onNews,
  onMerged,
}: {
  rows: OpenPullRow[];
  now: number;
  canReview: boolean;
  loading?: boolean;
  onNews: (news: PullNews) => void;
  onMerged: () => void;
}) {
  return (
    <DataTable
      caption="Open pull requests"
      columns={columns(now, canReview, onNews, onMerged)}
      rows={rows}
      rowKey={(row) => `${row.fullName}#${row.number}`}
      emptyLine="No open pull request fits the filter."
      skeletonRows={loading ? 4 : 0}
    />
  );
}
