import { PHASES } from "@autopilot/core/screens";
import "./phase-bar.css";

/**
 * Where a run stands among its seven phases: the ones behind it done, its own open, the rest
 * to come. The phase is said in words too, never by colour alone.
 */
export function PhaseBar({
  phase,
  end,
  waiting = false,
}: {
  /** An index into PHASES. */
  phase: number;
  /**
   * How a run that is over left its last phase: `done` when it finished it, `stopped` when it
   * ended there without finishing it (it failed, it needs a person, it was stopped). Left out
   * while the run goes: the phase is under way.
   */
  end?: "done" | "stopped";
  /** A session waits on the person in its phase: the amber of needs input, and the words. */
  waiting?: boolean;
}) {
  const at = Math.min(Math.max(0, Math.trunc(phase)), PHASES.length - 1);
  const held = waiting && end === undefined;
  const where = end === "stopped" ? `, ended there` : end === "done" ? ", done" : held ? ", needs you" : "";
  return (
    <ol className="phase-bar" aria-label={`Run phases: ${PHASES[at]}, ${at + 1} of ${PHASES.length}${where}`}>
      {PHASES.map((name, index) => {
        const state = index < at ? "done" : index === at ? (end ?? (held ? "waiting" : "active")) : "todo";
        const current = state === "active" || state === "waiting";
        return (
          <li key={name} className="phase-bar__phase" data-state={state} aria-current={current ? "step" : undefined}>
            <span className="phase-bar__bar" aria-hidden="true" />
            <span className="phase-bar__name">
              {name}
              {state === "waiting" && <span className="phase-bar__note"> · needs you</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
