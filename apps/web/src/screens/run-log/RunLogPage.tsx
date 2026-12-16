import { useState, type MouseEvent, type ReactNode } from "react";
import { useResource, useResourceCache } from "../../api/resource";
import type { LogJob, RepoKey, RunLog } from "../../api/types";
import { Button } from "../../components/Button";
import { DataAge } from "../../components/DataAge";
import { ExternalLink } from "../../components/ExternalLink";
import { ChevronLeftIcon, RefreshIcon, SparkIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { StatusMark } from "../../components/StatusPill";
import { repoLabel } from "../../lib/labels";
import { Link, pathTo, type Params } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import { RUNNERS_PATH, getFailedRun, isRunners, runPath } from "../runners/api";
import { FailedActions } from "../runners/FailedActions";
import { formatDuration } from "../runners/sources";
import { ciOf, isGoing } from "../runners/status";
import { NOT_A_JOB } from "./api";
import { jobAddress, jobOf, targetIn, tookText, type LineTarget } from "./derive";
import { JobLog } from "./JobLog";
import { StatusIcon } from "./StatusIcon";
import { useClock, useRunLog } from "./useRunLog";
import "./run-log.css";
import { NotYours, isNotYours } from "../mine";

/** Run log, as the router shows it at /runners/:id: any run of Runners, opened as GitHub shows its logs. */
export function RunLogPage({ params }: { params: Params }) {
  const id = params.id ?? "";
  // What the address asks for, read once: the job, and a line of it.
  const [opened] = useState(() => ({
    job: new URLSearchParams(window.location.search).get("job"),
    target: targetIn(window.location.hash),
  }));
  const [wanted, setWanted] = useState<string | null>(opened.job);
  const [times, setTimes] = useState(false);
  const state = useRunLog(id, wanted);
  const { log, stale, error, reload } = state;
  const now = useClock(log?.live === true);

  // The address named a job the run does not have: the run opens on the job the server picks.
  const openRun = () => {
    const query = new URLSearchParams(window.location.search);
    query.delete("job");
    const rest = query.toString();
    window.history.replaceState(window.history.state, "", `${pathTo(PATHS.runLog, { id })}${rest === "" ? "" : `?${rest}`}`);
    setWanted(null);
  };

  const pick = (job: LogJob, event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    setWanted(job.id);
    window.history.replaceState(window.history.state, "", jobAddress(id, job.id));
  };

  // A run of another person's ticket, for a member (Team, step 2): whose it is, and nothing of it.
  if (isNotYours(error)) {
    return (
      <div className="run-log">
        <BackLink />
        <NotYours line={error} />
      </div>
    );
  }
  if (log === null) {
    return (
      <div className="run-log">
        <BackLink />
        {error !== null ? (
          <Notice
            action={
              error === NOT_A_JOB && wanted !== null ? (
                <Button variant="tertiary" size="compact" onClick={openRun}>
                  Open the run
                </Button>
              ) : (
                <Button variant="tertiary" size="compact" icon={<RefreshIcon />} onClick={reload}>
                  Try again
                </Button>
              )
            }
          >
            {error}
          </Notice>
        ) : (
          <div className="run-log__loading" aria-busy="true">
            <p className="visually-hidden" role="status">
              Loading the run's log
            </p>
            <span className="skeleton" />
            <span className="skeleton" />
            <span className="skeleton" />
          </div>
        )}
      </div>
    );
  }

  const job = jobOf(log, state.job);
  // The line the address named belongs to the job the page opened on.
  const target: LineTarget | null = job !== null && (opened.job ?? log.job) === job.id ? opened.target : null;
  const read = job !== null && job.log === "read" && !stale;
  const failed = log.kind === "actions" && (log.status === "failed" || log.status === "fixed");
  return (
    <div className="run-log">
      <BackLink />
      <RunHeader log={log} at={state.at} failed={error !== null && !stale} now={now} />
      <div className="run-log__body">
        <div className="run-log__side">
          <nav className="run-log__jobs" aria-label="Jobs">
            <h2 className="run-log__jobs-title">{log.kind === "agent" ? "Worker" : "Jobs"}</h2>
            {log.jobs.length === 0 ? (
              <p className="caption">{log.live ? "No jobs have started yet." : "This run has no jobs."}</p>
            ) : (
              <ul className="run-log__job-list">
                {log.jobs.map((one) => {
                  const took = tookText(one.startedAt, one.completedAt, one.status === "running" ? now : null);
                  return (
                    <li key={one.id}>
                      <a
                        className="run-log__job"
                        href={jobAddress(id, one.id)}
                        aria-current={job?.id === one.id ? "page" : undefined}
                        onClick={(event) => pick(one, event)}
                      >
                        <StatusIcon status={one.status} />
                        <span className="run-log__job-name">{one.name}</span>
                        {took !== null && <span className="run-log__job-took">{took}</span>}
                      </a>
                    </li>
                  );
                })}
              </ul>
            )}
          </nav>
          {failed && (
            <FailedBand
              id={id}
              onChanged={(what) => {
                if (what !== "rerun") return reload();
                // The re-run's attempt has jobs of its own: the one shown now is let go.
                openRun();
                state.rerun();
              }}
            />
          )}
        </div>
        {job !== null && (
          <JobLog
            key={`${job.id}:${read ? "read" : "waiting"}`}
            runId={id}
            log={log}
            job={job}
            waiting={stale && error === null}
            failure={stale ? error : null}
            initialTarget={target}
            times={times}
            onTimes={setTimes}
            now={now}
            onRetry={reload}
          />
        )}
      </div>
    </div>
  );
}

function BackLink() {
  return (
    <Link className="run-log__back" href={PATHS.runners}>
      <ChevronLeftIcon />
      Runners
    </Link>
  );
}

/**
 * The repository's own name: as the run's log says it, else as Runners read it, else what
 * Autopilot calls it.
 */
function useRepoName(log: RunLog): string | null {
  const cache = useResourceCache();
  if (log.repo === null) return null;
  if (log.repoName) return log.repoName;
  const runners = cache?.get(RUNNERS_PATH)?.data;
  return (isRunners(runners) ? runners.names[log.repo] : undefined) ?? repoLabel(log.repo);
}

/** How long the run took, or has taken so far while it goes. */
function runTook(log: RunLog, now: number): string | null {
  if (log.durationSeconds !== null) return formatDuration(log.durationSeconds);
  if (!isGoing(log.status)) return null;
  const start = Date.parse(log.startedAt);
  return Number.isNaN(start) ? null : formatDuration((now - start) / 1000);
}

/** The run's name and how it went; what it ran, where and for how long; and where else to see it. */
function RunHeader({ log, at, failed, now }: { log: RunLog; at: number | null; failed: boolean; now: number }) {
  const repo = useRepoName(log);
  const status = ciOf(log.status);
  const took = runTook(log, now);
  const facts: { term: string; value: ReactNode }[] = [];
  facts.push({ term: "Repository", value: repo ?? "Autopilot" });
  if (log.branch !== null) {
    facts.push({
      term: "Branch",
      value: (
        <code className="run-log__code run-log__branch" title={log.branch}>
          {log.branch}
        </code>
      ),
    });
  }
  if (log.commit !== null) facts.push({ term: "Commit", value: <code className="run-log__code">{log.commit}</code> });
  facts.push({ term: "Trigger", value: log.trigger });
  if (took !== null) facts.push({ term: isGoing(log.status) ? "Running for" : "Took", value: took });
  if (log.runAttempt !== null) facts.push({ term: "Attempt", value: String(log.runAttempt) });
  const live = log.kind === "agent" && log.ticketKey !== null && isReady(PATHS.run) ? log.ticketKey : null;
  return (
    <header className="run-log__head">
      <div className="run-log__title-row">
        {log.kind === "agent" && (
          <span className="run-log__spark" title="Agent worker">
            <SparkIcon />
            <span className="visually-hidden">Agent worker:</span>
          </span>
        )}
        <h1 className="page-title run-log__title">{log.title}</h1>
        <StatusMark tone={status.tone} label={status.label} variant="pill" pulse={status.pulse === true} />
      </div>
      <dl className="run-log__facts">
        {facts.map((fact) => (
          <div key={fact.term} className="run-log__fact">
            <dt className="caption">{fact.term}</dt>
            <dd>{fact.value}</dd>
          </div>
        ))}
      </dl>
      <div className="run-log__links">
        {log.url !== null && <ExternalLink href={log.url}>Run on GitHub</ExternalLink>}
        {log.pr !== null && <ExternalLink href={log.pr.url}>{`Pull request #${log.pr.number}`}</ExternalLink>}
        {live !== null && <Link href={pathTo(PATHS.run, { ticket: live })}>Live run of {live}</Link>}
        <DataAge at={at} failed={failed} />
      </div>
    </header>
  );
}

/**
 * What went wrong in a failed Actions run, as Runners' panel shows it: Claude's diagnosis when
 * an agent worked on it, and Re-run job and Mark as flaky.
 */
function FailedBand({ id, onChanged }: { id: string; onChanged: (what: "rerun" | "flaky") => void }) {
  const detail = useResource(runPath(id), (signal) => getFailedRun(id, signal), { refreshMs: 60_000 });
  const run = detail.data;
  if (run === null) {
    if (detail.error === null) {
      // It stands as tall as it will be, so that the log under it on a narrow page stays put.
      return (
        <section className="run-log__failed" aria-label="Failed run" aria-busy="true">
          <div className="run-log__failed-loading">
            <span className="skeleton" />
            <span className="skeleton" />
            <span className="skeleton" />
          </div>
        </section>
      );
    }
    return (
      <section className="run-log__failed" aria-label="Failed run">
        <Notice
          action={
            <Button variant="tertiary" size="compact" icon={<RefreshIcon />} onClick={detail.reload}>
              Try again
            </Button>
          }
        >
          {detail.error}
        </Notice>
      </section>
    );
  }
  return (
    <section className="run-log__failed" aria-label="Failed run">
      {run.diagnosis !== null && (
        <div className="run-log__diagnosis">
          <h2 className="run-log__diagnosis-title">
            <SparkIcon />
            Claude's diagnosis
          </h2>
          <p>{run.diagnosis}</p>
          {run.attempt && (
            <p className="caption">
              Fix {run.attempt.number} of {run.attempt.of}
            </p>
          )}
        </div>
      )}
      <div className="run-log__failed-actions">
        <FailedActions
          key={run.runnerId}
          run={run}
          onChanged={(what) => {
            detail.reload();
            onChanged(what);
          }}
        />
        <DataAge at={detail.at} failed={detail.error !== null} />
      </div>
    </section>
  );
}
