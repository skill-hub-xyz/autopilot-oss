import { useState, type ReactNode } from "react";
import { ApiError, SignedOutError, dismissedOrders, keepDismissedOrder } from "../../api/client";
import type { QueueOrdering, WaitFrom } from "../../api/types";
import { Button } from "../../components/Button";
import { SparkIcon } from "../../components/icons";
import { Notice } from "../../components/Notice";
import { actOnBatch } from "./api";
import "./ordering.css";

/**
 * Tickets sent with "Let Autopilot decide": the line above the Queue's drawing that says how their
 * order goes, and the few words a wait Autopilot set carries.
 */

const count = (n: number) => (n === 1 ? "1 ticket" : `${n} tickets`);

/** "the 5 tickets sent together". */
const theBatch = (ordering: QueueOrdering) => `the ${count(ordering.keys.length)} sent together`;

const listed = (keys: readonly string[]) => (keys.length <= 1 ? (keys[0] ?? "") : `${keys.slice(0, -1).join(", ")} and ${keys[keys.length - 1]}`);

/** Why a wait Autopilot set holds a ticket, with the agent's spark: the same line on a box, in a menu and on a page. */
export function WhyLine({ from }: { from: WaitFrom }) {
  if (from.where !== "ordered") return null;
  return (
    <p className="caption queue-why">
      <SparkIcon />
      <span>{from.why}</span>
    </p>
  );
}

/** The batches whose "ordered" line this browser was told to take off the Queue (kept by the client module), and the way to add one. */
export function useDismissed(): [ReadonlySet<string>, (id: string) => void] {
  const [ids, setIds] = useState<readonly string[]>(dismissedOrders);
  return [new Set(ids), (id: string) => setIds(keepDismissedOrder(id))];
}

/**
 * The line above the drawing, one for each send whose order Autopilot works out: what is happening
 * and the way out while it works; what came of it once it is done; why it failed, Try again and the
 * way out when it could not. Nothing starts by itself after a failure. Try again is the sender's or
 * an admin's; Start them together is anyone's for the tickets they may start anyway.
 */
export function OrderingLine({ ordering, onDismiss }: { ordering: QueueOrdering; onDismiss(): void }) {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const act = (what: "together" | "again") => {
    setBusy(true);
    setSaid(null);
    actOnBatch(ordering.id, what).then(
      (answer) => {
        setBusy(false);
        const left = answer.left ?? [];
        if (left.length > 0) setSaid(`The others started. ${listed(left)} ${left.length === 1 ? "is" : "are"} not yours to start, and ${left.length === 1 ? "stays" : "stay"} as before.`);
      },
      (cause: unknown) => {
        if (cause instanceof SignedOutError) return;
        setBusy(false);
        setSaid(cause instanceof ApiError ? cause.message : "The request did not finish.");
      },
    );
  };
  const together = (variant: "secondary" | "ghost") => (
    <Button variant={variant} size="compact" disabled={busy} onClick={() => act("together")}>
      Start them together
    </Button>
  );
  const n = ordering.keys.length;
  let line: ReactNode;
  if (ordering.state === "failed") {
    line = (
      <Notice
        action={
          <span className="queue-order__actions">
            {ordering.canAct && (
              <Button variant="secondary" size="compact" disabled={busy} onClick={() => act("again")}>
                Try again
              </Button>
            )}
            {together(ordering.canAct ? "ghost" : "secondary")}
          </span>
        }
      >
        {`Autopilot could not work out the order of ${theBatch(ordering)}: ${ordering.why || "the task that reads them stopped."} None has started.`}
      </Notice>
    );
  } else if (ordering.state === "working") {
    line = (
      <div className="queue-order" role="status">
        <SparkIcon />
        <p className="queue-order__text">
          {`Autopilot is working out the order of ${theBatch(ordering)}. `}
          <span className="queue-order__soft">{n === 1 ? "It starts in a couple of minutes." : "The ones nothing holds start in a couple of minutes."}</span>
        </p>
        {together("secondary")}
      </div>
    );
  } else {
    const started = ordering.started ?? 0;
    const waiting = ordering.waiting ?? 0;
    line = (
      <div className="queue-order" role="status">
        <SparkIcon />
        <p className="queue-order__text">
          {`Autopilot worked out the order of ${theBatch(ordering)}: ${started} started, ${waiting} ${waiting === 1 ? "waits" : "wait"} for a merge. `}
          <span className="queue-order__soft">{waiting === 0 ? "None needs another first." : "Each wait it set says why."}</span>
        </p>
        <Button variant="ghost" size="compact" onClick={onDismiss}>
          Dismiss
        </Button>
      </div>
    );
  }
  return (
    <div className="queue-order__wrap">
      {line}
      {said !== null && (
        <p className="caption" role="status">
          {said}
        </p>
      )}
    </div>
  );
}

/** What a group of tickets whose order is not known yet is called, over them. */
export function orderingGroupName(ordering: QueueOrdering): string {
  return ordering.state === "failed" ? `Sent together · ${count(ordering.keys.length)}, not started` : `Sent together · ${count(ordering.keys.length)}, no order yet`;
}
