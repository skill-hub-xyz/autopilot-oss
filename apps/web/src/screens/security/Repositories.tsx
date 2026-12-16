import { FINDING_KINDS } from "@autopilot/core/screens";
import { Fragment, useState } from "react";
import { failureWords } from "../../api/resource";
import type { FindingKind, ScanTrigger, SecurityRepo, SecurityReposData } from "../../api/types";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { DataTable, type Column } from "../../components/DataTable";
import { EmptyState } from "../../components/EmptyState";
import { ExternalLink } from "../../components/ExternalLink";
import { ExternalLinkIcon, SecurityIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { StatusMark } from "../../components/StatusPill";
import { formatAge, formatAgo, plural } from "../../lib/format";
import { startScan } from "./api";
import { baseText, imageCountText, kindCount, kindPlural, repoNamer } from "./labels";
import { None } from "./parts";

/** "by sample-approver", "on its schedule", "for a pull request". */
function triggerWords(trigger: ScanTrigger, by: string | null): string {
  if (trigger === "schedule") return "on its schedule";
  if (trigger === "pull") return "for a pull request";
  return by === null ? "started by hand" : `by ${by}`;
}

/** When the next scan is due: "in 5 h", "due now". A time that is past is due. */
function inWords(iso: string, now: number): string {
  const left = Date.parse(iso) - now;
  if (Number.isNaN(left)) return "";
  if (left <= 60_000) return "due now";
  const minutes = Math.round(left / 60_000);
  if (minutes < 60) return `in ${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `in ${hours} h` : `in ${Math.round(hours / 24)} d`;
}

/** How many of a kind are open in a repository. Null: its last scan did not look at that kind, or none has run. */
function openOf(repo: SecurityRepo, kind: FindingKind): number | null {
  if (repo.open === null || repo.lastScan === null) return null;
  return repo.lastScan.looked.includes(kind) ? repo.open.kinds[kind] : null;
}

/**
 * "Open: 3 dependencies · 1 secret", or that nothing is open. For a narrow screen, where the
 * columns do not fit. Nothing where no scan of it has finished: its last scan's line says so.
 */
function CountsLine({ repo }: { repo: SecurityRepo }) {
  if (repo.open === null) return null;
  const parts = FINDING_KINDS.map((kind) => ({ kind, count: openOf(repo, kind) ?? 0 }))
    .filter((each) => each.count > 0)
    .map((each) => kindCount(each.kind, each.count));
  return (
    <span className="caption sec-row__more sec-repo__counts">
      {parts.length === 0
        ? "Nothing open"
        : // Each count stays in one piece with the dot after it: no line is cut after "in" or starts with a dot.
          parts.map((part, index) => (
            <Fragment key={part}>
              {index === 0 ? "Open: " : " "}
              <span className="sec-name">{index < parts.length - 1 ? `${part} ·` : part}</span>
            </Fragment>
          ))}
    </span>
  );
}

/**
 * The base images a repository's last scan came to: each one read, with what it brought, and
 * each one that could not be, with why. Nothing for a repository with none.
 */
function Images({ repo }: { repo: SecurityRepo }) {
  const images = repo.images ?? [];
  if (images.length === 0) return null;
  return (
    <ul className="sec-images" aria-label={`Base images of ${repo.fullName}`}>
      {images.map((image) => {
        const said = image.read
          ? [imageCountText(image), image.note].filter((part) => part !== null).join(". ")
          : image.note === null
            ? "Not read."
            : // The note says why; it says that it was not read too, unless it is only the reason.
              /not read/i.test(image.note)
              ? image.note
              : `Not read: ${image.note}`;
        return (
          <li key={`${image.image} ${image.platform}`} className="sec-images__item">
            <span className="sec-path sec-images__name" title={image.places.join(", ")}>
              {baseText(image)}
            </span>
            <span className="caption sec-images__said">
              {image.places.length > 0 && <span className="sec-path">{image.places.join(", ")}</span>}
              {image.places.length > 0 && " · "}
              {said}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function LastScan({ repo, now }: { repo: SecurityRepo; now: number }) {
  if (repo.scanning !== null) {
    return (
      <span className="sec-stack">
        <StatusMark tone="primary" label="Scanning" pulse />
        <span className="caption">
          Started {formatAgo(repo.scanning.since, now)} {triggerWords(repo.scanning.trigger, repo.scanning.by)}
        </span>
      </span>
    );
  }
  const scan = repo.lastScan;
  if (scan === null) return <StatusMark tone="archived" label="Not scanned yet" />;
  const when = formatAgo(scan.at, now);
  return (
    <span className="sec-stack">
      {scan.ok ? <StatusMark tone="success" label={`Scanned ${when}`} /> : <StatusMark tone="error" label={`Failed ${when}`} />}
      <span className="caption sec-wrap">
        {scan.ok ? triggerWords(scan.trigger, scan.by) : (scan.detail ?? "The scan did not finish.")}
        {scan.ok && scan.commit !== null && (
          <>
            {" · "}
            <span className="sec-sha">{scan.commit.slice(0, 7)}</span>
          </>
        )}
      </span>
      {/* Scanned, with what it could not check through nobody's failure (a base image behind a sign-in, say). */}
      {scan.ok && scan.detail && <span className="caption sec-wrap">{scan.detail}</span>}
    </span>
  );
}

export function RepositoriesTable({
  rows,
  now,
  canScan,
  starting,
  onScan,
  onFindings,
  loading = false,
}: {
  rows: SecurityRepo[];
  now: number;
  canScan: boolean;
  /** The repository whose scan was just asked for, until the server answers. */
  starting: string | null;
  onScan(repo: string): void;
  /** Opens the Findings tab on one repository's findings. */
  onFindings(repo: string): void;
  loading?: boolean;
}) {
  const nameOf = repoNamer(rows.map((row) => row.fullName));
  const columns: Column<SecurityRepo>[] = [
    {
      key: "repo",
      header: "Repository",
      width: "fill",
      cell: (row) => (
        <span className="sec-stack sec-repo">
          <span className="sec-repo__name">
            <a
              className="sec-row__name"
              href={`?repo=${encodeURIComponent(row.fullName)}`}
              title={`${row.fullName}: see its findings`}
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                event.preventDefault();
                onFindings(row.fullName);
              }}
            >
              {nameOf(row.fullName)}
            </a>
            <span className="sec-repo__out">
              <ExternalLink href={row.url}>
                <ExternalLinkIcon />
                <span className="visually-hidden">Open {row.fullName} where it is kept</span>
              </ExternalLink>
            </span>
          </span>
          <span className="caption">{[row.language, row.branch].filter((part) => part !== null).join(" · ")}</span>
          {/* On a narrow screen the columns that no longer fit are said here. */}
          <span className="sec-row__more">
            <LastScan repo={row} now={now} />
          </span>
          <CountsLine repo={row} />
          <Images repo={row} />
        </span>
      ),
    },
    { key: "scan", header: "Last scan", cell: (row) => <LastScan repo={row} now={now} /> },
    ...FINDING_KINDS.map(
      (kind): Column<SecurityRepo> => ({
        key: kind,
        header: kindPlural(kind),
        cell: (row) => {
          const count = openOf(row, kind);
          if (count === null) return <None what={row.open === null ? "Not scanned yet" : "None to scan"} />;
          return <span className={count === 0 ? "sec-zero" : "sec-strong"}>{count}</span>;
        },
      }),
    ),
    {
      key: "next",
      header: "Next scan",
      cell: (row) => (row.nextScanAt === null ? <span className="sec-zero">On demand</span> : inWords(row.nextScanAt, now)),
    },
    {
      key: "act",
      header: "",
      cell: (row) => {
        const going = row.scanning !== null || starting === row.fullName;
        return (
          <Button
            variant="tertiary"
            size="compact"
            disabled={going || !canScan || starting !== null}
            aria-label={going ? `Scanning ${nameOf(row.fullName)}` : `Scan ${nameOf(row.fullName)} now`}
            onClick={() => onScan(row.fullName)}
          >
            {going ? "Scanning" : "Scan now"}
          </Button>
        );
      },
    },
  ];
  return (
    <DataTable
      caption="Repositories and their scans"
      columns={columns}
      rows={rows}
      rowKey={(row) => row.fullName}
      emptyLine="Autopilot can see no repository."
      skeletonRows={loading ? 4 : 0}
    />
  );
}

/** The Repositories tab while its first answer is on the way. */
export function RepositoriesSkeleton({ now }: { now: number }) {
  return (
    <Card title="Repositories">
      <div className="sec-table sec-repos">
        <RepositoriesTable rows={[]} now={now} canScan={false} starting={null} onScan={() => {}} onFindings={() => {}} loading />
      </div>
    </Card>
  );
}

/**
 * The Repositories tab: every repository Autopilot's App can see, when each was last scanned
 * and what is open in it by kind, whether a scan is going, and Scan now. A kind a repository
 * has nothing of (no image, no workflow) shows a dash, not a zero.
 */
export function Repositories({
  data,
  now,
  onFindings,
}: {
  data: SecurityReposData;
  now: number;
  onFindings(repo: string): void;
}) {
  const [starting, setStarting] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const scan = (repo: string) => {
    setStarting(repo);
    setFailed(null);
    startScan(repo).then(
      // Taken or refused, the answered POST has every region on screen read again (api/client.ts).
      () => setStarting(null),
      (cause: unknown) => {
        setStarting(null);
        setFailed(`The scan did not start. ${failureWords(cause)}`);
      },
    );
  };

  if (data.repos.length === 0) {
    return (
      <div className="card">
        <div className="card__body">
          <EmptyState
            icon={<SecurityIcon />}
            line="No repository to scan"
            detail="Autopilot scans the repositories its GitHub App is installed on. It can see none."
          />
        </div>
      </div>
    );
  }

  const going = data.repos.filter((repo) => repo.scanning !== null).length;
  return (
    <Card
      title="Repositories"
      end={
        <p className="caption">
          {plural(data.repos.length, "repository", "repositories")}
          {going > 0 && ` · ${plural(going, "scan")} going`}
        </p>
      }
    >
      {failed !== null && (
        <Notice
          action={
            <Button variant="ghost" size="compact" onClick={() => setFailed(null)}>
              Dismiss
            </Button>
          }
        >
          {failed}
        </Notice>
      )}
      {!data.canScan && <p className="caption">Scans cannot be started here yet. {data.whyNot ?? ""}</p>}
      <div className="sec-table sec-repos">
        <RepositoriesTable rows={data.repos} now={now} canScan={data.canScan} starting={starting} onScan={scan} onFindings={onFindings} />
        {data.more && <p className="caption sec-note">Autopilot can see more repositories than are listed.</p>}
      </div>
      <p className="caption sec-repos__dash">
        A dash: the repository has nothing of that kind, such as no container image, or no scan of it has finished yet.
      </p>
    </Card>
  );
}
