import type { EventKind, PlanItemStatus } from "../../api/types";

/**
 * The live run's own small drawings: one per kind of step in the activity stream, as the
 * design draws them, and the marks of the plan's checklist. Outlines on Lucide's 24-unit
 * grid. Colours come from run.css.
 */

const KIND_PATHS: Record<EventKind, string> = {
  read: "M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6M8 13h8M8 17h5",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-3.5-3.5",
  edit: "M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4",
  run: "M4 5h16v14H4zM8 10l2.5 2L8 14M13 14h3",
  // The spark: what the agent says in its own words.
  note: "M12 3l1.8 6.2L20 11l-6.2 1.8L12 19l-1.8-6.2L4 11l6.2-1.8z",
  gate: "M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12zM9.5 9.5a2.5 2.5 0 0 1 4.8 1c0 1.5-2.3 2-2.3 3M12 16.5h.01",
  review: "M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6zM9 12l2 2 4-4",
  plan: "M10 6h10M10 12h10M10 18h10M4 6l1.5 1.5L8 5M4 12l1.5 1.5L8 11M4 18l1.5 1.5L8 17",
  end: "M5 21V4M5 4h11l-2 4 2 4H5",
  // A session's question or plan for the person: the gate's speech bubble.
  ask: "M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12zM9.5 9.5a2.5 2.5 0 0 1 4.8 1c0 1.5-2.3 2-2.3 3M12 16.5h.01",
  // What a person said: their answer, or a message to Claude.
  answer: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21c1.5-4 4.5-6 8-6s6.5 2 8 6",
  message: "M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21c1.5-4 4.5-6 8-6s6.5 2 8 6",
};

/** A step's kind as a drawing. A kind this screen does not know is drawn as a command. */
export function KindIcon({ kind }: { kind: EventKind }) {
  return (
    <svg className="run-event__svg" viewBox="0 0 24 24" aria-hidden="true">
      <path d={KIND_PATHS[kind] ?? KIND_PATHS.run} />
    </svg>
  );
}

/** How a checklist item shows. `stopped`: it was under way when the run ended. */
export type PlanMarkStatus = PlanItemStatus | "stopped";

const PLAN_WORDS: Record<PlanMarkStatus, string> = {
  done: "Done",
  active: "In progress",
  todo: "Not started",
  stopped: "Not finished",
};

/** A checklist item's mark, with its state in words for a screen reader. */
export function PlanMark({ status }: { status: PlanMarkStatus }) {
  return (
    <>
      <svg className="run-plan__mark" data-status={status} viewBox="0 0 24 24" aria-hidden="true">
        {status === "done" && (
          <>
            <circle className="run-plan__fill" cx="12" cy="12" r="10" />
            <path className="run-plan__tick" d="m8 12.5 2.5 2.5L16 9.5" />
          </>
        )}
        {status === "active" && (
          <>
            <circle className="run-plan__ring" cx="12" cy="12" r="9" />
            <circle className="run-plan__dot" cx="12" cy="12" r="4" />
          </>
        )}
        {status === "stopped" && (
          <>
            <circle className="run-plan__ring" data-stopped="" cx="12" cy="12" r="9" />
            <path className="run-plan__dash" d="M8 12h8" />
          </>
        )}
        {status !== "done" && status !== "active" && status !== "stopped" && (
          <circle className="run-plan__ring" data-todo="" cx="12" cy="12" r="9" />
        )}
      </svg>
      <span className="visually-hidden">{`${PLAN_WORDS[status] ?? PLAN_WORDS.todo}: `}</span>
    </>
  );
}
