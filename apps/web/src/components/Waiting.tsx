import type { ReactNode } from "react";
import { useActions, useWait, useWaits, type Wait } from "../api/actions";
import { Button } from "./Button";
import { Notice } from "./Notice";
import { StatusMark } from "./StatusPill";

/** A wait as a state: its label, with a dot that pulses. A screen reader hears it come. */
export function WaitMark({ wait, variant = "dot" }: { wait: Wait; variant?: "pill" | "dot" }) {
  return (
    <span role="status">
      <StatusMark tone={wait.tone} label={wait.label} variant={variant} pulse />
    </span>
  );
}

/**
 * How a ticket reads while an action on it waits for its change to show (api/actions.tsx):
 * the wait's label with a dot that pulses, in the place of `children`, the state it had. Once
 * the change shows, or is late, the children are back: by then they are read again.
 */
export function Waiting({
  about,
  variant = "dot",
  children = null,
}: {
  /** The ticket's key. */
  about: string;
  variant?: "pill" | "dot";
  children?: ReactNode;
}) {
  const wait = useWait(about);
  if (wait === null || wait.late) return <>{children}</>;
  return <WaitMark wait={wait} variant={variant} />;
}

/**
 * The changes that have not shown in time, each said plainly where its ticket is shown. The
 * screen offers the action again by then; Dismiss ends the wait, which otherwise goes on
 * looking. `about` keeps it to one ticket's, as on that ticket's own pages; on a list each
 * line names its ticket. `kinds` keeps it to some kinds of wait.
 */
export function LateWaits({ about, kinds }: { about?: string; kinds?: readonly string[] }) {
  const waits = useWaits();
  const actions = useActions();
  const late = waits.filter(
    (wait) =>
      wait.late && (about === undefined || wait.about === about) && (kinds === undefined || kinds.includes(wait.kind)),
  );
  return (
    <>
      {late.map((wait) => (
        <Notice
          key={`${wait.kind} ${wait.about}`}
          action={
            <Button variant="ghost" size="compact" onClick={() => actions.end(wait.about, wait.kind)}>
              Dismiss
            </Button>
          }
        >
          {about === undefined ? `${wait.about}: ${wait.lateWords}` : wait.lateWords}
        </Notice>
      ))}
    </>
  );
}
