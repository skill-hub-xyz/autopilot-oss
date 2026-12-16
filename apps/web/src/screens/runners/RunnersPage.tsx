import { useState } from "react";
import type { FailedRunDetail, RepoKey, RunnerRow, RunnersData } from "../../api/types";
import { useResource, type Resource } from "../../api/resource";
import { Button, ButtonLink } from "../../components/Button";
import { Card } from "../../components/Card";
import { Chip } from "../../components/Chip";
import { CodeBlock } from "../../components/CodeBlock";
import { DataAge } from "../../components/DataAge";
import { DataTable, type Column } from "../../components/DataTable";
import { EmptyState } from "../../components/EmptyState";
import { ExternalLink } from "../../components/ExternalLink";
import { AlertIcon, CheckIcon, RefreshIcon, SparkIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { PageHeader } from "../../components/PageHeader";
import { StatusMark } from "../../components/StatusPill";
import { plural } from "../../lib/format";
import { useNow } from "../../lib/hooks";
import { isSafeHref } from "../../lib/links";
import { Link, pathTo, type Params } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import { RUNNERS_PATH, createCheckTickets, getFailedRun, getRunners, runPath } from "./api";
import { FailedActions } from "./FailedActions";
import { PlanLimitCard } from "./PlanLimitCard";
import { RunnerTestCard } from "./RunnerTestCard";
import { UsedCard } from "./UsedCard";
import { formatDuration, joinWords, nameOf, regionAge } from "./sources";
import { ciOf } from "./status";
import "./runners.css";
import { NoLinkLine, ViewSwitch, useTicketsView, withView, type Shown } from "../mine";

/** Runners asks again this often while it is looked at: runs start and end by the minute. */
export const RUNNERS_REFRESH_MS = 30_000;
const SKELETON_ROWS = 6;

/** The page of a run's log, and of one of its jobs. */
const logOf = (id: string, job?: number) =>
  `${pathTo(PATHS.runLog, { id })}${job === undefined ? "" : `?job=${encodeURIComponent(String(job))}`}`;

/** Runners, as the router shows it. */
export function RunnersPage(_props: { params: Params }) {
  // Whose runs: the person's own tickets' and the unassigned ones', or everyone's for an admin who asks.
  const view = useTicketsView();
  const everyone = view.shown;
  const runners = useResource(withView(RUNNERS_PATH, everyone), (signal) => getRunners(signal, everyone), { refreshMs: RUNNERS_REFRESH_MS });
  return <Runners runners={runners} view={view} />;
}

export function Runners({
  runners,
  view,
}: {
  runners: Resource<RunnersData>;
  /** Whose runs the page asks for, and an admin's switch. Left out: no switch. */
  view?: { shown: Shown; set: (shown: Shown) => void };
}) {
  const now = useNow();
  const data = runners.data;
  return (
    <div className="runners">
      <PageHeader title="Runners" meta={<p className="caption">GitHub Actions and agent workers · last 30 days</p>}>
        {view && <ViewSwitch word={data?.view} shown={view.shown} onChange={view.set} />}
      </PageHeader>
      <NoLinkLine word={data?.view} />
      {data === null ? (
        runners.error !== null ? (
          <Notice
            action={
              <Button variant="tertiary" size="compact" icon={<RefreshIcon />} onClick={runners.reload}>
                Try again
              </Button>
            }
          >
            {runners.error}
          </Notice>
        ) : (
          <RunnersSkeleton />
        )
      ) : (
        <>
          <Tiles data={data} age={regionAge([data.sources.actions], runners)} />
          <ChecksCallout data={data} onMade={runners.reload} />
          <div className="runners__main">
            <RunsCard runners={runners} data={data} now={now} />
          </div>
          <div className="runners__side">
            <PlanLimitCard />
            <RunnerTestCard />
            <FailedRun id={data.failedId} names={data.names} onChanged={runners.reload} />
            {data.used !== undefined && <UsedCard used={data.used} />}
          </div>
        </>
      )}
    </div>
  );
}

function RunnersSkeleton() {
  return (
    <div className="runners__main" aria-busy="true">
      <p className="visually-hidden" role="status">
        Loading Runners
      </p>
      <Card title="Runs">
        <DataTable caption="Runs" columns={runColumns({}, 0)} rows={[]} rowKey={() => ""} skeletonRows={SKELETON_ROWS} />
      </Card>
    </div>
  );
}

/** A count as shown and as said: a dash is "not known". */
function shown(value: number | null, unit = "") {
  return value === null ? { value: "–", spoken: "not known" } : { value: `${value}${unit}`, spoken: `${value}${unit}` };
}

/**
 * The four numbers at the top. One that could not be read is a dash, never a zero. The three
 * from the Actions runs count all of every repository's runs or none: when a repository could
 * not be read, or has more runs than were read, they are dashes, and why is said under them
 * with the age of what was read.
 */
function Tiles({ data, age }: { data: RunnersData; age: { at: string | number | null; failed: boolean } }) {
  const cut = data.sources.actions.partial === true;
  const rate = data.passRate30d === null ? null : Math.round(data.passRate30d);
  const tiles: { label: string; value: string; spoken: string; after: string | null; notes?: string[] }[] = [
    {
      label: "Agent workers active",
      ...shown(data.agentsActive?.used ?? null),
      // A total of null: Settings sets no limit on how many go at once.
      after: data.agentsActive
        ? data.agentsActive.total === null
          ? "· no limit"
          : `of ${data.agentsActive.total}`
        : null,
    },
    { label: "CI running", ...shown(data.ciRunning), after: null },
    { label: "Failed, 24 h", ...shown(data.failed24h), after: null },
    {
      label: "PR pass rate, 30 days",
      ...shown(rate, "%"),
      after: data.passRateRuns > 0 ? `of ${plural(data.passRateRuns, "run")}` : null,
      // The repositories behind the rate, so that a low one reads as a finding. With no rate,
      // they are some runs, not all: none are named.
      notes:
        rate === null
          ? []
          : (data.passRateRepos ?? []).map(
              ({ repo, passed, failed }) => `${nameOf(data.names, repo)}: ${passed} of ${passed + failed} passed`,
            ),
    },
  ];
  return (
    <section className="runners__counts" aria-label="Counts">
      <dl className="runners__tiles">
        {tiles.map((tile) => (
          <div key={tile.label} className="runners__tile">
            <dt className="caption">{tile.label}</dt>
            <dd className="runners__tile-value">
              {tile.spoken === tile.value ? (
                tile.value
              ) : (
                <>
                  <span aria-hidden="true">{tile.value}</span>
                  <span className="visually-hidden">{tile.spoken}</span>
                </>
              )}
              {tile.after !== null && <span className="caption"> {tile.after}</span>}
              {tile.notes?.map((note) => (
                <span key={note} className="runners__tile-note">
                  {note}
                </span>
              ))}
            </dd>
          </div>
        ))}
      </dl>
      {(age.failed || cut) && (
        <p className="runners__counts-age">
          {data.ciRunning === null && (
            <span>
              {cut
                ? "A repository has more runs in 30 days than Autopilot reads, so they are not counted."
                : "Not every repository's runs could be read, so they are not counted."}
            </span>
          )}
          <DataAge at={age.at} failed={age.failed} />
        </p>
      )}
    </section>
  );
}

/**
 * The repositories whose pull requests run no checks, and a ticket for each to add them. A
 * repository that has its ticket already shows it instead.
 */
function ChecksCallout({ data, onMade }: { data: RunnersData; onMade: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const missing = data.withoutChecks;
  if (missing.length === 0) return null;
  const known = new Map(data.checkTickets.map((ticket) => [ticket.repo, ticket]));
  const toMake = missing.filter((repo) => !known.has(repo));
  const names = joinWords(missing.map((repo) => nameOf(data.names, repo)));
  const make = async () => {
    setBusy(true);
    setError(null);
    try {
      await createCheckTickets(toMake);
      onMade();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The tickets could not be made.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="runners__callout" aria-label="Pull requests without checks">
      <span className="runners__callout-icon">
        <AlertIcon />
      </span>
      <div className="runners__callout-words">
        <p className="runners__callout-line">
          {names} {missing.length === 1 ? "runs" : "run"} no checks on pull requests.
        </p>
        <p className="caption">
          Autopilot can't catch a broken change there before you merge; only Codex review stands between.
        </p>
        {known.size > 0 && (
          <p className="caption">
            {[...known.values()].map((ticket, index) => (
              <span key={ticket.repo}>
                {index > 0 && ", "}
                <ExternalLink href={ticket.url}>{ticket.key}</ExternalLink> for {nameOf(data.names, ticket.repo)}
              </span>
            ))}
          </p>
        )}
        {error !== null && (
          <p className="runners__error" role="alert">
            {error}
          </p>
        )}
      </div>
      {toMake.length > 0 && (
        <Button variant="secondary" disabled={busy} onClick={make}>
          {busy ? "Creating…" : `Create ${plural(toMake.length, "ticket")}`}
        </Button>
      )}
    </section>
  );
}

/** A run's title opens its log. An agent worker's carries the agent's spark. */
function RunTitle({ row }: { row: RunnerRow }) {
  return (
    <span className="runners__run-title" title={row.title}>
      {row.kind === "agent" && (
        <span className="runners__spark">
          <SparkIcon />
          <span className="visually-hidden">Agent worker: </span>
        </span>
      )}
      {isReady(PATHS.runLog) ? (
        <Link className="runners__run-link" href={logOf(row.id)}>
          {row.title}
        </Link>
      ) : (
        <span className="runners__run-link">{row.title}</span>
      )}
    </span>
  );
}

/** How long a run took, or has been running. Null when that is not known. */
function durationOf(row: RunnerRow, now: number): string | null {
  if (row.durationSeconds !== null) return formatDuration(row.durationSeconds);
  if (row.status === "running") return formatDuration((now - Date.parse(row.startedAt)) / 1000);
  return null;
}

/** A run's status, with a chip when it is marked flaky. */
function RunStatus({ row }: { row: RunnerRow }) {
  const status = ciOf(row.status);
  return (
    <span className="runners__status">
      <StatusMark tone={status.tone} label={status.label} pulse={status.pulse === true} />
      {row.flaky && <Chip>Flaky</Chip>}
    </span>
  );
}

/**
 * On a narrow screen the Branch, Status and Duration columns do not fit, so what they say goes
 * under a run's title: runners.css shows these lines only then.
 */
function RunMore({ row, now }: { row: RunnerRow; now: number }) {
  const took = durationOf(row, now);
  return (
    <>
      <span className="runners__run-more">
        <RunStatus row={row} />
        {took !== null && <span className="caption">· {took}</span>}
      </span>
      {row.branch !== null && (
        <code className="runners__branch runners__run-branch" title={row.branch}>
          {row.branch}
        </code>
      )}
    </>
  );
}

function runColumns(names: Partial<Record<RepoKey, string>>, now: number): Column<RunnerRow>[] {
  return [
    {
      key: "run",
      header: "Run",
      width: "fill",
      cell: (row) => (
        <div className="runners__run">
          <RunTitle row={row} />
          <span className="caption runners__run-where">
            {row.repo === null ? "Autopilot" : nameOf(names, row.repo)} · {row.trigger}
          </span>
          <RunMore row={row} now={now} />
        </div>
      ),
    },
    {
      key: "branch",
      header: "Branch",
      cell: (row) =>
        row.branch === null ? (
          <span className="caption">–</span>
        ) : (
          <code className="runners__branch" title={row.branch}>
            {row.branch}
          </code>
        ),
    },
    {
      key: "status",
      header: "Status",
      cell: (row) => <RunStatus row={row} />,
    },
    {
      key: "duration",
      header: "Duration",
      cell: (row) => durationOf(row, now) ?? <span className="caption">–</span>,
    },
  ];
}

function RunsCard({ runners, data, now }: { runners: Resource<RunnersData>; data: RunnersData; now: number }) {
  const age = regionAge([data.sources.actions, data.sources.agents], runners);
  return (
    <Card title="Runs" end={<DataAge at={age.at} failed={age.failed} />}>
      <div className="runners__runs">
        <DataTable
          caption="Runs"
          columns={runColumns(data.names, now)}
          rows={data.runs}
          rowKey={(row) => row.id}
          rowLink={isReady(PATHS.runLog) ? (row) => logOf(row.id) : undefined}
          emptyLine="No runs in the last 30 days."
        />
      </div>
      {data.more && <p className="caption">The newest {plural(data.runs.length, "run")} are listed.</p>}
      {data.sources.agents.off && (
        <p className="caption">Agent workers are listed once the worker's log group is set up.</p>
      )}
      {data.sources.agents.partial === true && (
        <p className="caption">Older days of the worker's log are still being read, so some agent workers may be missing.</p>
      )}
    </Card>
  );
}

/** The failed run beside the list: its jobs, the end of the log, and what can be done. */
function FailedRun({
  id,
  names,
  onChanged,
}: {
  id: string | null;
  names: Partial<Record<RepoKey, string>>;
  onChanged: () => void;
}) {
  const detail = useResource(id === null ? null : runPath(id), (signal) => getFailedRun(id ?? "", signal), {
    refreshMs: 60_000,
  });
  if (id === null) {
    return (
      <Card title="Failed run">
        <EmptyState icon={<CheckIcon />} line="Nothing is failing right now." />
      </Card>
    );
  }
  const run = detail.data;
  return (
    <Card
      title="Failed run"
      end={
        run?.attempt ? (
          <span className="caption">
            Attempt {run.attempt.number} of {run.attempt.of}
          </span>
        ) : undefined
      }
    >
      {run === null ? (
        detail.error !== null ? (
          <Notice
            action={
              <Button variant="tertiary" size="compact" onClick={detail.reload}>
                Try again
              </Button>
            }
          >
            {detail.error}
          </Notice>
        ) : (
          <div className="runners__panel-loading" aria-busy="true">
            <span className="skeleton" />
            <span className="skeleton" />
          </div>
        )
      ) : (
        <RunDetail
          key={run.runnerId}
          run={run}
          names={names}
          at={detail.at}
          failed={detail.error !== null}
          onChanged={() => {
            detail.reload();
            onChanged();
          }}
        />
      )}
    </Card>
  );
}

function RunDetail({
  run,
  names,
  at,
  failed,
  onChanged,
}: {
  run: FailedRunDetail;
  names: Partial<Record<RepoKey, string>>;
  at: number | null;
  failed: boolean;
  onChanged: () => void;
}) {
  const failedJob = run.failedJob;
  return (
    <div className="runners__detail">
      <p className="runners__detail-head">
        <span>{run.title}</span> in {nameOf(names, run.repo)}
        {run.branch !== null && (
          <>
            {" "}
            on <code className="runners__branch">{run.branch}</code>
          </>
        )}
      </p>
      {run.jobs.length > 0 && (
        <ul className="runners__jobs" aria-label="Jobs">
          {run.jobs.map((job) => {
            const status = ciOf(job.status);
            return (
              <li key={job.id} className="runners__job">
                <StatusMark tone={status.tone} label={job.name} pulse={status.pulse === true} />
                <span className="visually-hidden">: {status.label}</span>
              </li>
            );
          })}
        </ul>
      )}
      {failedJob !== null &&
        (run.log !== null ? (
          <CodeBlock code={run.log} bad label={`The end of the log of ${failedJob.name}`} />
        ) : (
          <p className="caption">The log of {failedJob.name} could not be read, or it is no longer kept.</p>
        ))}
      {failedJob?.step && <p className="caption">Failed at the step “{failedJob.step}”.</p>}
      {isReady(PATHS.runLog) && (
        <Link className="runners__whole-log" href={logOf(run.runnerId, failedJob?.id)}>
          {failedJob === null ? "Open the run's log" : `Open the whole log of ${failedJob.name}`}
        </Link>
      )}
      {run.diagnosis !== null && (
        <div className="runners__diagnosis">
          <h3 className="runners__diagnosis-title">Claude's diagnosis</h3>
          <p>{run.diagnosis}</p>
        </div>
      )}
      <FailedActions run={run} onChanged={onChanged}>
        {isSafeHref(run.url) && (
          <ButtonLink variant="ghost" size="compact" href={run.url} target="_blank" rel="noopener noreferrer">
            Open on GitHub<span className="visually-hidden"> (opens in a new tab)</span>
          </ButtonLink>
        )}
      </FailedActions>
      <DataAge at={at} failed={failed} />
    </div>
  );
}
