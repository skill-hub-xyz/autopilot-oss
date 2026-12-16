import { useEffect, useState } from "react";
import { SignedOutError } from "../../api/client";
import { useResource, type Resource } from "../../api/resource";
import type { DraftState } from "../../api/types";
import { draftAddress, getDraft, getEvents } from "./api";

/** How often a draft that is being written is read again. */
export const DRAFT_POLL_MS = 2_000;

/** How often the draft task's events are asked for, from the start. */
export const EVENTS_POLL_MS = 5_000;

/** Failures in a row after which the task's events are no longer asked for. */
const EVENT_TRIES = 3;

/** A draft, read again every two seconds while its task writes it. */
export function useDraft(draftId: string | null): Resource<DraftState> {
  const [writing, setWriting] = useState(true);
  const draft = useResource(
    draftId === null ? null : draftAddress(draftId),
    (signal) => getDraft(draftId ?? "", signal),
    { refreshMs: writing ? DRAFT_POLL_MS : 0, freshMs: 0 },
  );
  const state = draft.data?.draftId === draftId ? draft.data?.state : undefined;
  // A draft that could not be read at all is not asked for again on its own: it may be gone.
  const unread = state === undefined && draft.error !== null;
  useEffect(() => {
    setWriting(state === "drafting" || (state === undefined && !unread));
  }, [state, unread]);
  return draft;
}

/**
 * What the draft task's events say:
 * - `starting`: nothing yet. A task just asked for may not be listed, or have printed
 *   anything, so a page that finds no record of its steps says no more than this while the
 *   draft is being written.
 * - `doing`: its latest step.
 * - `unrecorded`: the draft is over, and there is no record of its steps.
 */
export type DraftProgress =
  | { kind: "starting" }
  | { kind: "doing"; text: string }
  | { kind: "unrecorded" };

/**
 * The draft task's progress, from its events, as the live run screen shows a run's. They are
 * asked for every five seconds while the draft is being written. When it failed, they are
 * asked for once more if none had come, to say whether its steps are on record. A draft that
 * is ready needs them no more. Null when they cannot be had: the draft still comes without them.
 */
export function useDraftProgress(
  draftId: string | null,
  phase: "writing" | "failed" | null,
): DraftProgress | null {
  const [now, setNow] = useState<{ draftId: string; progress: DraftProgress } | null>(null);
  const known = now !== null && now.draftId === draftId ? now.progress : null;
  const askAfterEnd = phase === "failed" && (known === null || known.kind === "starting");

  useEffect(() => {
    if (draftId === null || phase === null) return;
    if (phase === "failed" && !askAfterEnd) return;
    const stop = new AbortController();
    let after: string | null = null;
    let seen = false;
    let failures = 0;
    let timer: number | undefined;
    const show = (progress: DraftProgress) => setNow({ draftId, progress });
    const ask = () => {
      getEvents(draftId, after, stop.signal).then(
        (page) => {
          if (stop.signal.aborted) return;
          failures = 0;
          const last = page.events.at(-1);
          if (last !== undefined) {
            seen = true;
            show({ kind: "doing", text: last.doing || last.title });
          }
          if (page.next !== null) after = page.next;
          const noRecord = page.missing === "no_log";
          if (phase === "failed") {
            // The draft is over: no record now means none will come.
            if (!seen && noRecord) show({ kind: "unrecorded" });
            return;
          }
          if (!seen) show({ kind: "starting" });
          // Its end was given: nothing more will come. A page with no record of the task is
          // not the end while the draft is being written: the task may not be listed yet.
          if (page.done && !noRecord) return;
          timer = window.setTimeout(ask, EVENTS_POLL_MS);
        },
        (cause: unknown) => {
          if (stop.signal.aborted || cause instanceof SignedOutError) return;
          failures += 1;
          if (phase === "writing" && failures < EVENT_TRIES) timer = window.setTimeout(ask, EVENTS_POLL_MS);
        },
      );
    };
    ask();
    return () => {
      stop.abort();
      window.clearTimeout(timer);
    };
    // `askAfterEnd` is read when the phase changes, not on each answer.
  }, [draftId, phase]);

  return known;
}
