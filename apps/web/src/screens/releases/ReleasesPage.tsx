import { useState } from "react";
import { apiGet } from "../../api/client";
import { useResource, type Resource } from "../../api/resource";
import type { Release, ReleaseVia, ReleasesData, RepoKey, ShipsBy, ShipsNext } from "../../api/types";
import { Button, ButtonLink } from "../../components/Button";
import { Card } from "../../components/Card";
import { Chip } from "../../components/Chip";
import { DataAge } from "../../components/DataAge";
import { EmptyState } from "../../components/EmptyState";
import { ExternalLink } from "../../components/ExternalLink";
import { InboxIcon, RefreshIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { PageHeader } from "../../components/PageHeader";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo, plural } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { repoLabel, type Tone } from "../../lib/labels";
import { isSafeHref } from "../../lib/links";
import { pathTo, routeTo, type Params } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import { nameOf, regionAge } from "../runners/sources";
import "./releases.css";

/** Releases asks again this often while it is looked at. */
export const RELEASES_REFRESH_MS = 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function isReleases(body: unknown): body is ReleasesData {
  return (
    isRecord(body) &&
    Array.isArray(body.next) &&
    Array.isArray(body.releases) &&
    Array.isArray(body.ships) &&
    isRecord(body.sources) &&
    isRecord(body.names) &&
    typeof body.generatedAt === "string"
  );
}

export const RELEASES_PATH = "/api/releases";
const getReleases = (signal?: AbortSignal) => apiGet(RELEASES_PATH, isReleases, signal);


/** How a deploy went out, in a few words: "to ECS", "by OTA". */
const VIA: Record<ReleaseVia, string> = {
  ecs: "to ECS",
  amplify: "on Amplify",
  ota: "by OTA",
  testflight: "to TestFlight",
};

const STATE: Record<Release["state"], { label: string; tone: Tone; pulse?: boolean }> = {
  live: { label: "Live", tone: "success" },
  replaced: { label: "Replaced", tone: "archived" },
  failed: { label: "Failed", tone: "error" },
  running: { label: "Deploying", tone: "primary", pulse: true },
};

/** Releases, as the router shows it. */
export function ReleasesPage(_props: { params: Params }) {
  const releases = useResource(RELEASES_PATH, getReleases, { refreshMs: RELEASES_REFRESH_MS });
  return <Releases releases={releases} />;
}

export function Releases({ releases }: { releases: Resource<ReleasesData> }) {
  const now = useNow();
  const [repo, setRepo] = useState<RepoKey | null>(null);
  const data = releases.data;
  return (
    <div className="releases">
      <PageHeader
        title="Releases"
        meta={<p className="caption">Merging deploys to production, so this is a log of what shipped and when.</p>}
      />
      {data === null ? (
        releases.error !== null ? (
          <Notice
            action={
              <Button variant="tertiary" size="compact" icon={<RefreshIcon />} onClick={releases.reload}>
                Try again
              </Button>
            }
          >
            {releases.error}
          </Notice>
        ) : (
          <div className="releases__loading" aria-busy="true">
            <p className="visually-hidden" role="status">
              Loading Releases
            </p>
            <span className="skeleton" />
            <span className="skeleton" />
            <span className="skeleton" />
          </div>
        )
      ) : (
        <>
          <ShipsOnMerge data={data} fetched={releases} />
          <Log data={data} fetched={releases} repo={repo} onRepo={setRepo} now={now} />
        </>
      )}
    </div>
  );
}

/** "Backend to ECS, then mobile by OTA. Backend goes first." */
function mergeOrder(item: ShipsNext, ships: readonly ShipsBy[]): string {
  const ways = item.repos.map((repo, index) => {
    const via = ships.find((ship) => ship.repo === repo)?.via;
    const name = index === 0 ? repoLabel(repo) : repoLabel(repo).toLowerCase();
    return via ? `${name} ${VIA[via]}` : name;
  });
  if (ways.length === 0) return "";
  if (ways.length === 1) return `${ways[0]}.`;
  return `${ways.join(", then ")}. ${repoLabel(item.repos[0]!)} goes first.`;
}

/** The features that are ready to merge: merging them ships them. */
function ShipsOnMerge({ data, fetched }: { data: ReleasesData; fetched: Resource<ReleasesData> }) {
  const age = regionAge([data.sources.next], fetched);
  return (
    <Card title="Ships on merge" tone="tint" end={<DataAge at={age.at} failed={age.failed} />}>
      {data.next.length === 0 ? (
        <p className="caption">Nothing is ready to merge right now.</p>
      ) : (
        <ul className="releases__next" role="list">
          {data.next.map((item) => (
            <li key={item.ticketKey} className="releases__next-item">
              <div className="releases__next-words">
                <p className="releases__next-title">
                  <span className="releases__key">{item.ticketKey}</span> {item.title}
                </p>
                <p className="caption">{mergeOrder(item, data.ships)}</p>
              </div>
              {isReady(PATHS.feature) ? (
                <ButtonLink variant="secondary" size="compact" {...routeTo(pathTo(PATHS.feature, { key: item.ticketKey }))}>
                  Review and merge
                </ButtonLink>
              ) : (
                isSafeHref(item.href) && (
                  <ButtonLink variant="secondary" size="compact" href={item.href} target="_blank" rel="noopener noreferrer">
                    Review and merge<span className="visually-hidden"> (opens in a new tab)</span>
                  </ButtonLink>
                )
              )}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** "api ships to ECS on merge." */
function shipsLine(ship: ShipsBy, names: Partial<Record<RepoKey, string>>): string {
  const when = ship.when === "merge" ? " on merge" : ship.when === "hand" ? ", started by hand" : "";
  return `${nameOf(names, ship.repo)} ships ${VIA[ship.via]}${when}.`;
}

function Log({
  data,
  fetched,
  repo,
  onRepo,
  now,
}: {
  data: ReleasesData;
  fetched: Resource<ReleasesData>;
  repo: RepoKey | null;
  onRepo: (repo: RepoKey | null) => void;
  now: number;
}) {
  const shown = repo === null ? data.releases : data.releases.filter((release) => release.repo === repo);
  // Every repository Autopilot works on, in Settings' order: the server names each one.
  const repos = Object.keys(data.names);
  const age = regionAge(
    (repo === null ? repos : [repo]).flatMap((key) => (data.sources[key] ? [data.sources[key]] : [])),
    fetched,
  );
  const choices: { key: RepoKey | null; label: string }[] = [
    { key: null, label: "All repos" },
    ...repos.map((key) => ({ key, label: nameOf(data.names, key) })),
  ];
  return (
    <Card title="Deploys" end={<DataAge at={age.at} failed={age.failed} />}>
      <div className="releases__filter" role="group" aria-label="Repository">
        {choices.map((choice) => (
          <button
            key={choice.label}
            type="button"
            className="releases__choice"
            aria-pressed={repo === choice.key}
            onClick={() => onRepo(choice.key)}
          >
            {choice.label}
          </button>
        ))}
      </div>
      <ul className="releases__ships caption" aria-label="How each repository ships">
        {data.ships
          .filter((ship) => repo === null || ship.repo === repo)
          .map((ship) => (
            <li key={ship.repo}>{shipsLine(ship, data.names)}</li>
          ))}
      </ul>
      {shown.length === 0 ? (
        <EmptyState icon={<InboxIcon />} line="No deploys in the last 30 days." />
      ) : (
        <ol className="releases__list">
          {shown.map((release) => (
            <ReleaseItem key={release.id} release={release} names={data.names} now={now} />
          ))}
        </ol>
      )}
    </Card>
  );
}

function ReleaseItem({
  release,
  names,
  now,
}: {
  release: Release;
  names: Partial<Record<RepoKey, string>>;
  now: number;
}) {
  const state = STATE[release.state] ?? STATE.replaced;
  const tickets = [...new Set(release.pulls.flatMap((pull) => pull.tickets))];
  const newest = release.pulls[0];
  return (
    <li className="releases__item">
      <div className="releases__item-head">
        <span className="releases__repo">{nameOf(names, release.repo)}</span>
        {release.commit !== null && (
          <code className="releases__sha">
            <ExternalLink href={release.commitUrl}>{release.commit}</ExternalLink>
          </code>
        )}
        <StatusMark tone={state.tone} label={state.label} variant="pill" pulse={state.pulse === true} />
        {tickets.map((key) => (
          <Chip key={key}>{key}</Chip>
        ))}
      </div>
      <p className="caption">
        <time dateTime={release.at}>{formatAgo(release.at, now)}</time> · {VIA[release.via]}
        {release.pulls.length > 0 && ` · ${plural(release.pulls.length, "pull request")}`}
        {newest?.mergedBy && (newest.autoMerged ? ` · merged by Autopilot, in ${newest.mergedBy}'s name` : ` · merged by ${newest.mergedBy}`)}
        {release.branch !== null && ` · from ${release.branch}`}
      </p>
      <p className="releases__outcome">
        {release.url !== null ? <ExternalLink href={release.url}>{release.outcome}</ExternalLink> : release.outcome}
        {release.detail !== null && ` · ${release.detail}`}
      </p>
      {release.pulls.length > 0 && (
        <ul className="releases__pulls" aria-label="Pull requests">
          {release.pulls.map((pull) => (
            <li key={pull.number} className="releases__pull">
              <p>
                <ExternalLink href={pull.url}>
                  #{pull.number} {pull.title}
                </ExternalLink>
              </p>
              {pull.notes !== null && (
                <p className="releases__notes">
                  <span className="caption">Notes, from the pull request's own summary: </span>
                  {pull.notes}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      {release.pullsMore && release.state !== "failed" && (
        <p className="caption">Pull requests merged before this period may have gone out with it too.</p>
      )}
    </li>
  );
}
