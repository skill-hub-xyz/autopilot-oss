import {
  useCallback,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import type { LogJob, LogStep, RunLog } from "../../api/types";
import { Button } from "../../components/Button";
import { ExternalLink } from "../../components/ExternalLink";
import { ChevronDownIcon, RefreshIcon, SearchIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import {
  firstOpen,
  hitsOf,
  jobAddress,
  lineAnchor,
  lineKey,
  linesIn,
  marksOf,
  rowsOf,
  targetIn,
  tookText,
  type LineTarget,
  type StepRows,
} from "./derive";
import { StatusIcon } from "./StatusIcon";
import { StepLines, type LineActions } from "./StepLines";

/** How close to the end of the steps counts as reading the newest line: the log then follows. */
const NEAR_BOTTOM = 48;

const atBottom = (box: HTMLElement) => box.scrollHeight - box.scrollTop - box.clientHeight < NEAR_BOTTOM;

/**
 * Scrolls `box` so that `element` is in it: in its middle, or at its end. Only the box moves:
 * it is never taller than the window, so once the page shows it, it shows the element.
 */
function scrollWithin(box: HTMLElement, element: HTMLElement, place: "center" | "end"): void {
  const rect = element.getBoundingClientRect();
  const offset = rect.top - box.getBoundingClientRect().top + box.scrollTop;
  const top = place === "center" ? offset - (box.clientHeight - rect.height) / 2 : offset + rect.height - box.clientHeight;
  box.scrollTop = Math.max(0, top);
}

/** Why a job's steps hold no lines, in words for the person at the screen. Null when they do. */
function stateWords(log: RunLog, job: LogJob): string | null {
  const agent = log.kind === "agent";
  switch (job.log) {
    case "read":
      return null;
    case "running":
      return agent
        ? "The worker's lines show here as it writes them."
        : "The log comes when the job ends: GitHub gives a job's log only once it is over. Until then, its steps show how they stand.";
    case "gone":
      if (job.startedAt === null) return "This job did not run, so it has no log.";
      return agent
        ? "The worker's log is no longer kept. Autopilot keeps it for 30 days."
        : "GitHub no longer keeps this log. It keeps a run's logs for a limited time.";
    case "failed":
      return "The log could not be read just now.";
    case "elsewhere":
      return "Fetching this job's log.";
  }
}

/** The fold a line is in, by its first line, when it is in one. */
function foldHolding(job: LogJob, rowsByStep: ReadonlyMap<number, StepRows>, want: LineTarget): string | null {
  const step = job.steps.find((one) => one.number === want.step);
  const index = step?.lines.findIndex((line) => line.n === want.n) ?? -1;
  const fold = index === -1 ? null : (rowsByStep.get(want.step)?.foldOf[index] ?? null);
  return fold === null ? null : lineKey(want.step, fold);
}

/** How long a step took, or has taken so far while it runs. */
const stepTook = (step: LogStep, now: number) =>
  tookText(step.startedAt, step.completedAt, step.status === "running" ? now : null);

export interface JobLogProps {
  runId: string;
  log: RunLog;
  job: LogJob;
  /** The job's lines are on their way: what is shown is from the answer before. */
  waiting: boolean;
  /** Why the job's lines could not be fetched, when they could not. */
  failure: string | null;
  /** The line the address named when the page opened, if it is in this job. */
  initialTarget: LineTarget | null;
  times: boolean;
  onTimes: (times: boolean) => void;
  now: number;
  onRetry: () => void;
}

/**
 * One job of a run, as GitHub shows it: its steps as rows that open to their lines, the
 * failed step open. A search finds words in all the job's lines and opens the steps it finds
 * them in. While the run goes, new lines are followed as long as the person is at the end.
 */
export function JobLog({ runId, log, job, waiting, failure, initialTarget, times, onTimes, now, onRetry }: JobLogProps) {
  const read = job.log === "read" && !waiting && failure === null;
  const idBase = useId();
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const rowsByStep = useMemo(() => new Map<number, StepRows>(job.steps.map((step) => [step.number, rowsOf(step.lines)])), [job]);

  const [open, setOpen] = useState<ReadonlySet<number>>(() => {
    const first = read ? firstOpen(job) : new Set<number>();
    if (initialTarget !== null) first.add(initialTarget.step);
    return first;
  });
  /**
   * Folds a person opened or closed, by their first line. The others are open when they hold an
   * error or a search's hit. The line a link names is shown, even in a fold.
   */
  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(() => {
    const fold = initialTarget === null ? null : foldHolding(job, rowsByStep, initialTarget);
    return fold === null ? new Map() : new Map([[fold, true]]);
  });
  const [target, setTarget] = useState<LineTarget | null>(initialTarget);
  /** A line to bring into view once it is drawn: the one a link names. */
  const pendingLine = useRef<LineTarget | null>(initialTarget);
  const [, setJumps] = useState(0);

  // A link to a line of this job, followed on this page, opens its step and shows it.
  useEffect(() => {
    if (!read) return;
    const onHash = () => {
      const next = targetIn(window.location.hash);
      if (next === null || !job.steps.some((step) => step.number === next.step)) return;
      const fold = foldHolding(job, rowsByStep, next);
      setOpen((now) => (now.has(next.step) ? now : new Set([...now, next.step])));
      if (fold !== null) setFolds((now) => new Map(now).set(fold, true));
      setTarget(next);
      pendingLine.current = next;
      setJumps((count) => count + 1);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [read, job, rowsByStep]);

  // Search: every place the words are, the one it is on, and the marks that show them.
  const [query, setQuery] = useState("");
  const searched = useDeferredValue(query);
  const [current, setCurrent] = useState(0);
  const [lastSearched, setLastSearched] = useState(searched);
  if (lastSearched !== searched) {
    setLastSearched(searched);
    setCurrent(0);
  }
  const hits = useMemo(() => (read ? hitsOf(job.steps, searched) : []), [job, searched, read]);
  const at = hits.length === 0 ? -1 : Math.min(current, hits.length - 1);
  const hit = at === -1 ? null : (hits[at] ?? null);
  const marks = useMemo(() => marksOf(hits, at), [hits, at]);
  /** The folds that hold a hit: open while the search finds words in them, unless closed by hand. */
  const hitFolds = useMemo(() => {
    const keys = new Set<string>();
    for (const one of hits) {
      const fold = rowsByStep.get(one.step)?.foldOf[one.index] ?? null;
      if (fold !== null) keys.add(lineKey(one.step, fold));
    }
    return keys;
  }, [hits, rowsByStep]);

  const isFoldOpen = useCallback(
    (step: number, index: number) => {
      const key = lineKey(step, index);
      return folds.get(key) ?? (hitFolds.has(key) || rowsByStep.get(step)?.folds.get(index)?.error === true);
    },
    [folds, hitFolds, rowsByStep],
  );
  const openByStep = useMemo(
    () => new Map(job.steps.map((step) => [step.number, (index: number) => isFoldOpen(step.number, index)])),
    [job, isFoldOpen],
  );
  const latestFold = useRef(isFoldOpen);
  useLayoutEffect(() => {
    latestFold.current = isFoldOpen;
  });

  // The steps a search finds words in open, and so does the fold of the hit it is on.
  useEffect(() => {
    if (hits.length === 0) return;
    setOpen((now) => {
      const missing = hits.filter((one) => !now.has(one.step));
      return missing.length === 0 ? now : new Set([...now, ...missing.map((one) => one.step)]);
    });
  }, [hits]);
  const hitStep = hit?.step ?? null;
  const hitIndex = hit?.index ?? null;
  const hitStart = hit?.start ?? null;
  useEffect(() => {
    if (hitStep === null || hitIndex === null) return;
    const fold = rowsByStep.get(hitStep)?.foldOf[hitIndex] ?? null;
    if (fold === null || latestFold.current(hitStep, fold)) return;
    setFolds((now) => new Map(now).set(lineKey(hitStep, fold), true));
  }, [hitStep, hitIndex, rowsByStep]);

  // The log follows new lines while the person is at its end, as a terminal does.
  const following = useRef(log.live);
  const lineCount = linesIn(job);
  const stepCount = job.steps.length;
  useLayoutEffect(() => {
    if (scroller !== null && following.current) scroller.scrollTop = scroller.scrollHeight;
  }, [scroller, lineCount, stepCount]);

  // A step that starts, or fails, while the person follows the log opens by itself.
  const seen = useRef(new Map(job.steps.map((step) => [step.number, step.status])));
  useEffect(() => {
    const changed = job.steps.filter(
      (step) => (step.status === "running" || step.status === "failed") && seen.current.get(step.number) !== step.status,
    );
    for (const step of job.steps) seen.current.set(step.number, step.status);
    if (changed.length === 0 || !following.current || !read) return;
    setOpen((now) => new Set([...now, ...changed.map((step) => step.number)]));
  }, [job, read]);

  // Where the steps are scrolled to: the line a link names, once it is drawn; and when they
  // first show, else the newest line of a run that goes, else the end of the failed step,
  // where its error is.
  const placed = useRef(false);
  useLayoutEffect(() => {
    if (scroller === null || !read) return;
    const want = pendingLine.current;
    if (want !== null) {
      pendingLine.current = null;
      const line = document.getElementById(lineAnchor(want.step, want.n));
      if (line !== null) {
        placed.current = true;
        following.current = false;
        // The page brings the steps into view first, then the steps bring the line.
        scroller.scrollIntoView?.({ block: "nearest" });
        scrollWithin(scroller, line, "center");
        return;
      }
    }
    if (placed.current) return;
    placed.current = true;
    if (following.current) {
      scroller.scrollTop = scroller.scrollHeight;
      return;
    }
    const failed = job.steps.find((step) => step.status === "failed" && step.lines.length > 0);
    const last = failed?.lines[failed.lines.length - 1];
    const line = failed === undefined || last === undefined ? null : document.getElementById(lineAnchor(failed.number, last.n));
    if (line !== null) scrollWithin(scroller, line, "end");
  });

  // The hit the search is on is scrolled to the middle.
  useLayoutEffect(() => {
    if (scroller === null || hitStep === null || hitIndex === null) return;
    const n = job.steps.find((step) => step.number === hitStep)?.lines[hitIndex]?.n;
    const line = n === undefined ? null : document.getElementById(lineAnchor(hitStep, n));
    if (line !== null) scrollWithin(scroller, line, "center");
    // Only a move to another hit scrolls: new lines in a live log do not, so `job` is left out.
  }, [scroller, hitStep, hitIndex, hitStart, at]);

  const jobId = job.id;
  const actions = useMemo<LineActions>(
    () => ({
      toggleFold(step, index) {
        const next = !latestFold.current(step, index);
        setFolds((now) => new Map(now).set(lineKey(step, index), next));
      },
      pickLine(step, n) {
        setTarget({ step, n });
        window.history.replaceState(window.history.state, "", jobAddress(runId, jobId, `#${lineAnchor(step, n)}`));
      },
      hrefOf: (step, n) => jobAddress(runId, jobId, `#${lineAnchor(step, n)}`),
    }),
    [runId, jobId],
  );

  const toggleStep = (number: number) =>
    setOpen((now) => {
      const next = new Set(now);
      if (next.has(number)) next.delete(number);
      else next.add(number);
      return next;
    });

  const move = (by: 1 | -1) => {
    if (hits.length === 0) return;
    setCurrent((at + by + hits.length) % hits.length);
  };
  const onSearchKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      move(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape" && query !== "") {
      event.preventDefault();
      setQuery("");
    }
  };

  const words = failure ?? (waiting ? "Fetching this job's log." : stateWords(log, job));
  const retry = failure !== null || (job.log === "failed" && !waiting);
  const took = tookText(job.startedAt, job.completedAt, job.status === "running" ? now : null);
  const count =
    searched.trim() === "" ? "" : hits.length === 0 ? "No matches" : `${at + 1} of ${hits.length.toLocaleString("en")}`;

  return (
    <section className="log-pane" aria-labelledby={`${idBase}-title`}>
      <div className="log-pane__head">
        <div className="log-pane__name">
          <StatusIcon status={job.status} />
          <h2 className="log-pane__title" id={`${idBase}-title`}>
            {job.name}
          </h2>
          {took !== null && <span className="log-pane__took">{took}</span>}
          {job.url !== null && (
            <span className="log-pane__link">
              <ExternalLink href={job.url}>Job on GitHub</ExternalLink>
            </span>
          )}
        </div>
        {read && (
          <div className="log-tools">
            <label className="log-search">
              <SearchIcon />
              <span className="visually-hidden">Search this job's lines</span>
              <input
                type="search"
                className="log-search__field"
                placeholder="Search the log"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={onSearchKey}
              />
            </label>
            <span className="log-search__count" role="status">
              {count}
            </span>
            <span className="log-search__moves">
              <Button
                variant="ghost"
                size="compact"
                aria-label="Previous match"
                disabled={hits.length === 0}
                onClick={() => move(-1)}
                icon={<ChevronDownIcon />}
              />
              <Button
                variant="ghost"
                size="compact"
                aria-label="Next match"
                disabled={hits.length === 0}
                onClick={() => move(1)}
                icon={<ChevronDownIcon />}
              />
            </span>
            <Button variant="tertiary" size="compact" aria-pressed={times} onClick={() => onTimes(!times)}>
              Show times
            </Button>
          </div>
        )}
      </div>
      {words !== null &&
        (retry ? (
          <div className="log-pane__notice">
            <Notice
              action={
                <Button variant="tertiary" size="compact" icon={<RefreshIcon />} onClick={onRetry}>
                  Try again
                </Button>
              }
            >
              {words}
            </Notice>
          </div>
        ) : (
          <p className="log-pane__state" role="status">
            {words}
          </p>
        ))}
      {job.steps.length === 0 ? (
        <p className="log-pane__state">{log.live ? "This job has no steps yet." : "This job has no steps."}</p>
      ) : (
        <div
          ref={setScroller}
          className="log-steps"
          tabIndex={0}
          aria-label={`Steps of ${job.name}`}
          onScroll={() => {
            if (scroller !== null) following.current = atBottom(scroller);
          }}
        >
          {job.steps.map((step) => {
            const rows = rowsByStep.get(step.number);
            const canOpen = read && step.lines.length > 0 && rows !== undefined;
            const isOpen = canOpen && open.has(step.number);
            const linesId = `${idBase}-step-${step.number}`;
            const stepTime = stepTook(step, now);
            const inside = (
              <>
                <StatusIcon status={step.status} />
                <span className="log-step__name">{step.name}</span>
                {stepTime !== null && <span className="log-step__took">{stepTime}</span>}
              </>
            );
            return (
              <section key={step.number} className="log-step" data-status={step.status}>
                <h3 className="log-step__head">
                  {canOpen ? (
                    <button
                      type="button"
                      className="log-step__row"
                      aria-expanded={isOpen}
                      aria-controls={linesId}
                      onClick={() => toggleStep(step.number)}
                    >
                      <ChevronDownIcon />
                      {inside}
                    </button>
                  ) : (
                    <span className="log-step__row" data-still="">
                      <span className="log-step__gap" />
                      {inside}
                    </span>
                  )}
                </h3>
                {canOpen && (
                  <div id={linesId} className="log-step__lines" hidden={!isOpen}>
                    {isOpen && (
                      <>
                        {step.cut > 0 && (
                          <p className="log-step__cut">
                            {`${step.cut.toLocaleString("en")} earlier ${step.cut === 1 ? "line is" : "lines are"} not shown.`}
                            {job.url !== null && (
                              <>
                                {" "}
                                <ExternalLink href={job.url}>The whole log is on GitHub</ExternalLink>
                              </>
                            )}
                          </p>
                        )}
                        <StepLines
                          step={step.number}
                          rows={rows}
                          isOpen={openByStep.get(step.number) ?? (() => false)}
                          marks={marks}
                          hitIndex={hitStep === step.number ? hitIndex : null}
                          target={target !== null && target.step === step.number ? target.n : null}
                          times={times}
                          actions={actions}
                          root={scroller}
                        />
                      </>
                    )}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}
    </section>
  );
}
