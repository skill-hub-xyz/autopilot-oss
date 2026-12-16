import { useEffect, useRef, useState } from "react";
import { useActions, useWait } from "../../api/actions";
import { failureWords } from "../../api/resource";
import type { InFlightRun } from "../../api/types";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { RepoChip } from "../../components/Chip";
import { SparkIcon } from "../../components/icons";
import { PhaseBar } from "../../components/PhaseBar";
import { StatusMark } from "../../components/StatusPill";
import { LateWaits } from "../../components/Waiting";
import { formatAge, plural } from "../../lib/format";
import { Link, pathTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import { runStops } from "../waits";
import { stopRun } from "./api";
import { FixRow, type FixingTicket } from "./FixRow";
import { News } from "./News";

type StopStep = { step: "idle" } | { step: "confirm" } | { step: "stopping" } | { step: "failed"; why: string };

/**
 * Stop, then Stop run with Cancel beside it: a run is not stopped by one slip of the hand.
 * Once the stop is taken, here or on the run's page, the row reads Stopping until the run has
 * ended (runStops); a stop that has not ended it in time is said above, and Stop is back.
 */
function StopControl({ run, onStopped }: { run: InFlightRun; onStopped: (alreadyOver: boolean) => void }) {
  const [now, setNow] = useState<StopStep>({ step: "idle" });
  const actions = useActions();
  const stopping = useWait(run.ticketKey, "stop");
  // Stop run takes the focus, so it is read out; Cancel gives it back to Stop.
  const box = useRef<HTMLSpanElement>(null);
  const before = useRef(now.step);
  useEffect(() => {
    if (now.step === "confirm" || (before.current === "confirm" && now.step === "idle")) {
      box.current?.querySelector("button")?.focus();
    }
    before.current = now.step;
  }, [now.step]);

  const stop = () => {
    setNow({ step: "stopping" });
    stopRun(run.runId).then(
      (result) => {
        setNow({ step: "idle" });
        actions.wait(runStops(run.ticketKey, run.runId));
        onStopped(result.alreadyOver === true);
      },
      (cause: unknown) => setNow({ step: "failed", why: failureWords(cause) }),
    );
  };

  if (now.step === "confirm" || now.step === "stopping") {
    return (
      <span className="in-flight__stop" ref={box}>
        <Button
          variant="destructive"
          size="compact"
          disabled={now.step === "stopping"}
          onClick={stop}
          aria-label={`Stop the run on ${run.ticketKey}`}
        >
          {now.step === "stopping" ? "Stopping" : "Stop run"}
        </Button>
        <Button variant="ghost" size="compact" disabled={now.step === "stopping"} onClick={() => setNow({ step: "idle" })}>
          Cancel
        </Button>
      </span>
    );
  }
  if (stopping !== null && !stopping.late) {
    return (
      <span className="in-flight__stop" role="status">
        <StatusMark tone={stopping.tone} label={stopping.label} pulse />
      </span>
    );
  }
  return (
    <span className="in-flight__stop" ref={box}>
      {now.step === "failed" && <span className="caption" role="alert">Not stopped. {now.why}</span>}
      <Button
        variant="tertiary"
        size="compact"
        onClick={() => setNow({ step: "confirm" })}
        aria-label={`Stop, ${run.ticketKey}`}
      >
        Stop
      </Button>
    </span>
  );
}

function WatchLive({ run }: { run: InFlightRun }) {
  if (!isReady(PATHS.run)) return null;
  return (
    <Link className="text-link" href={pathTo(PATHS.run, { ticket: run.ticketKey })}>
      Watch live<span className="visually-hidden">, {run.ticketKey}</span>
    </Link>
  );
}

function RunRow({
  run,
  many,
  canStop,
  now,
  onStopped,
}: {
  run: InFlightRun;
  many: boolean;
  canStop: boolean;
  now: number;
  onStopped: (alreadyOver: boolean) => void;
}) {
  const age = formatAge(run.startedAt, now);
  const step = run.command ?? run.doing;
  return (
    <article className="in-flight__run" aria-label={`${run.ticketKey}: ${run.ticketTitle}`}>
      <div className="in-flight__head">
        <span className="in-flight__mark">
          <SparkIcon />
          <span className="visually-hidden">Agent</span>
        </span>
        <p className="in-flight__title">
          <span className="in-flight__key">{run.ticketKey}</span> · {run.ticketTitle}
        </p>
        {run.repo !== null && <RepoChip repo={run.repo} />}
        {run.part !== null && (
          <span className="caption">
            Part {run.part.part} of {run.part.of}
          </span>
        )}
        <span className="caption">
          {run.kind === "plan" ? "Finding the repository" : "Coding"}
          {age !== "" && (
            <>
              {" · "}
              <time dateTime={run.startedAt}>{age === "just now" ? "just started" : age}</time>
            </>
          )}
        </span>
        <span className="in-flight__end">
          {many && <WatchLive run={run} />}
          {canStop && <StopControl run={run} onStopped={onStopped} />}
        </span>
      </div>
      {run.phase !== null ? (
        <PhaseBar phase={run.phase} />
      ) : (
        <p className="caption">The run has not said which phase it is in yet.</p>
      )}
      {step !== null && step !== "" && (
        <div className="now-bar">
          <span className="now-bar__label">now</span>
          <code className="now-bar__step">{step}</code>
          {run.filesChanged !== null && (
            <span className="now-bar__files">{plural(run.filesChanged, "file")} changed</span>
          )}
        </div>
      )}
    </article>
  );
}

/**
 * The runs going now: which ticket, where in its seven phases, and what it is doing this
 * moment. Watch live opens the run; Stop ends it. After them, the tickets whose merge conflicts
 * Claude fixes. None going: the region is not there.
 */
export function InFlight({
  runs,
  canStop,
  now,
  onChanged,
  fixes = [],
}: {
  runs: InFlightRun[];
  canStop: boolean;
  now: number;
  /** A run was stopped: Home asks again. */
  onChanged: () => void;
  /** Tickets whose pull request has its merge conflicts fixed by Claude, or waits to merge after: after the runs. */
  fixes?: FixingTicket[];
}) {
  const [told, setTold] = useState<string | null>(null);
  if (runs.length === 0 && fixes.length === 0 && told === null) return null;
  const many = runs.length > 1;
  const only = runs.length === 1 ? runs[0] : undefined;
  const stopped = (run: InFlightRun) => (alreadyOver: boolean) => {
    // The stop is taken; the worker ends the run a little later, and the row says so until then.
    setTold(alreadyOver ? `The run on ${run.ticketKey} had ended already.` : `Stop sent. The run on ${run.ticketKey} is ending.`);
    onChanged();
  };
  return (
    <Card title="In flight" end={only && <WatchLive run={only} />}>
      {told !== null && <News onDismiss={() => setTold(null)}>{told}</News>}
      <LateWaits kinds={["stop"]} />
      {runs.map((run) => (
        <RunRow key={run.runId} run={run} many={many} canStop={canStop} now={now} onStopped={stopped(run)} />
      ))}
      {fixes.map((row) => (
        <FixRow key={`fix:${row.key}`} row={row} now={now} />
      ))}
    </Card>
  );
}
