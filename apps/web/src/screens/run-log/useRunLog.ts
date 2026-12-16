import { useEffect, useRef, useState } from "react";
import { useResource, useResourceCache } from "../../api/resource";
import type { RunLog } from "../../api/types";
import { getRunLog, logPath } from "./api";

/** While a run can change, its log is asked for again this long after each answer. */
export const LIVE_MS = 3_000;
/** After an ask that failed, the next waits this long. */
const LIVE_RETRY_MS = 10_000;
/** After a re-run, the log is asked for until it shows the new attempt, for at most this long. */
export const RERUN_WAIT_MS = 3 * 60_000;

export interface RunLogState {
  /**
   * The answer shown. While another job's lines are on their way, the last answer for this run
   * stays: its header and jobs are still right, and `stale` says its steps are not the job's.
   */
  log: RunLog | null;
  /** The job whose lines are asked for. Null until the first answer says which it picked. */
  job: string | null;
  /** The job asked for has not come yet: what is shown is from the answer before. */
  stale: boolean;
  /** When the answer shown came, in ms. */
  at: number | null;
  /** Why the last ask failed, in words for the person at the screen. */
  error: string | null;
  reload: () => void;
  /**
   * A job of the run was re-run: the job shown is let go, and the log is asked for every few
   * seconds until it shows an attempt after the one shown now, whose job the server picks.
   */
  rerun: () => void;
}

/**
 * A run's log, with the lines of `wanted` (null: the job the server picks). The job of the first
 * answer stays the one shown, as on GitHub, even when the server would pick another later.
 * While the run can change, the log is asked for again every few seconds, the next ask only once
 * the last has answered, and not while the tab is in the background; once it cannot, it is not.
 */
export function useRunLog(id: string, wanted: string | null): RunLogState {
  const cache = useResourceCache();
  const [picked, setPicked] = useState<{ run: string; job: string } | null>(null);
  // A re-run asked for: the attempt shown then, and when, until a later attempt shows.
  const [rerunFrom, setRerunFrom] = useState<{ run: string; attempt: number; at: number } | null>(null);
  const job = wanted ?? (picked?.run === id ? picked.job : null);
  const resource = useResource(logPath(id, job), (signal) => getRunLog(id, job, signal), { refreshMs: 0 });

  // The job the server picked is kept: under its own key too, so asking for it costs nothing.
  const data = resource.data;
  const waiting = rerunFrom !== null && rerunFrom.run === id ? rerunFrom : null;
  // The new attempt is there: the wait is over. Not before, so its job is the one kept below.
  const newer = waiting !== null && data !== null && data.runnerId === id && (data.runAttempt ?? 0) > waiting.attempt;
  if (newer) setRerunFrom(null);
  useEffect(() => {
    if (job !== null || data === null || data.job === null || data.runnerId !== id || waiting !== null) return;
    cache?.put(logPath(id, data.job), data, resource.at ?? Date.now());
    setPicked({ run: id, job: data.job });
  }, [cache, id, job, data, resource.at, waiting]);

  const [last, setLast] = useState<RunLog | null>(data);
  if (data !== null && data !== last) setLast(data);
  // An answer from another run is never shown, not even while this one's comes.
  const log = data ?? (last?.runnerId === id ? last : null);
  const { loading, reload, error } = resource;
  // Until the re-run's attempt shows, the log is asked for as a live one is: GitHub may still give the one before.
  const live = log?.live === true || (waiting !== null && Date.now() - waiting.at < RERUN_WAIT_MS);

  const reloadRef = useRef(reload);
  useEffect(() => {
    reloadRef.current = reload;
  });
  useEffect(() => {
    if (!live || loading) return;
    const onShow = () => {
      if (document.visibilityState !== "visible") return;
      document.removeEventListener("visibilitychange", onShow);
      reloadRef.current();
    };
    const timer = window.setTimeout(
      () => {
        if (document.visibilityState === "visible") reloadRef.current();
        else document.addEventListener("visibilitychange", onShow);
      },
      error === null ? LIVE_MS : LIVE_RETRY_MS,
    );
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onShow);
    };
  }, [live, loading, resource.at, error]);

  return {
    log,
    job,
    // The answer before is for this job too when the job was only now named: it is not stale.
    stale: data === null && log !== null && log.job !== job,
    at: data === null ? null : resource.at,
    error,
    reload,
    rerun: () => {
      setRerunFrom({ run: id, attempt: log?.runAttempt ?? 0, at: Date.now() });
      setPicked(null);
    },
  };
}

/** The time, a tick a second while `running`: a clock that counts up. Otherwise it stands. */
export function useClock(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}
