import { useEffect, useState } from "react";
import { FIGMA_URL } from "@autopilot/core/screens";
import { ApiError, SignedOutError } from "../../api/client";
import { useResourceCache } from "../../api/resource";
import type { CreatedTickets, DraftRequest, DraftState } from "../../api/types";
import type { Params } from "../../lib/router";
import { PATHS } from "../../routes";
import { NotYours, isNotYours } from "../mine";
import { ticketKeyOf } from "../send/ticket";
import { DraftTaken, draftAddress, newDraftId, startDraft } from "./api";
import { BLANK_ASK, Composer, type Ask } from "./Composer";
import { DraftPanel } from "./DraftPanel";
import { useDraft, useDraftProgress } from "./useDraft";
import "./new-task.css";

/** What a draft's id looks like in the address: 12 lowercase hex digits. The server checks it again. */
const DRAFT_ID = /^[0-9a-f]{12}$/;

/** What the address asks for: a ticket to fix (`?fix=ENG-310`), or a draft to show again. */
function readAddress(): { fix: string | null; draft: string | null } {
  const query = new URLSearchParams(window.location.search);
  const draft = query.get("draft");
  return {
    fix: ticketKeyOf(query.get("fix")),
    draft: draft !== null && DRAFT_ID.test(draft) ? draft : null,
  };
}

/** Keeps the draft in the address, so that the page opened again, or reloaded, shows it. */
function keepInAddress(draftId: string | null): void {
  const path = draftId === null ? PATHS.newTask : `${PATHS.newTask}?draft=${encodeURIComponent(draftId)}`;
  window.history.replaceState(window.history.state, "", path);
}

/** The composer as it was when the draft was asked for. */
function askFrom(state: DraftState): Ask {
  const { asked } = state;
  const only = asked.picked && asked.repos.length === 1 ? asked.repos[0] : undefined;
  return {
    text: asked.text,
    ticketKey: state.ticket?.key ?? null,
    figmaOpen: asked.figmaUrl !== null,
    figmaUrl: asked.figmaUrl ?? "",
    repo: only ?? "auto",
  };
}

/** Why the composer cannot be drafted from, in the person's words. Null when it can. */
function askProblem(ask: Ask): string | null {
  if (ask.text.trim() === "" && ask.ticketKey === null) {
    return "Say what you want done, or start from a Linear ticket.";
  }
  const figma = ask.figmaUrl.trim();
  if (figma !== "" && !FIGMA_URL.test(figma)) {
    return "A Figma link is an address on figma.com. Copy it from Share in Figma.";
  }
  return null;
}

function requestOf(ask: Ask): Omit<DraftRequest, "draftId"> {
  const figma = ask.figmaUrl.trim();
  return {
    text: ask.text.trim(),
    repos: ask.repo === "auto" ? [] : [ask.repo],
    ...(ask.ticketKey === null ? {} : { ticketKey: ask.ticketKey }),
    ...(figma === "" ? {} : { figmaUrl: figma }),
  };
}

/**
 * New task: say what you want in plain words, let Autopilot draft the ticket from the code,
 * check the draft, then Create and start, or Save to Linear only. `?fix=<key>` starts from a
 * ticket of the backlog that needs input, and saving changes that ticket.
 */
export function NewTaskPage(_props: { params: Params }) {
  const [opened] = useState(readAddress);
  const [ask, setAsk] = useState<Ask>(() => ({ ...BLANK_ASK, ticketKey: opened.fix }));
  const [draftId, setDraftId] = useState<string | null>(opened.draft);
  // A draft the address named fills the composer with what was asked, once it is read.
  const [restoring, setRestoring] = useState(opened.draft !== null);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<CreatedTickets | null>(null);
  // A draft asked for that has not started on this page: no answer came, or every agent slot
  // was in use. Asked again with the same words, it goes under the same id, so that a task
  // that did start is followed rather than started twice.
  const [unanswered, setUnanswered] = useState<{ draftId: string; request: string } | null>(null);
  const cache = useResourceCache();
  const draft = useDraft(draftId);
  const data = draft.data !== null && draft.data.draftId === draftId ? draft.data : null;
  const writing = data === null ? draftId !== null && draft.error === null : data.state === "drafting";
  // Its events are asked for once the draft itself is read: they say how it is going.
  const progress = useDraftProgress(
    draftId,
    data?.state === "drafting" ? "writing" : data?.state === "failed" ? "failed" : null,
  );

  useEffect(() => {
    if (!restoring || data === null) return;
    setAsk(askFrom(data));
    setRestoring(false);
  }, [restoring, data]);

  const begin = () => {
    const wrong = askProblem(ask);
    setProblem(wrong);
    if (wrong !== null) return;
    const request = requestOf(ask);
    const words = JSON.stringify(request);
    const id = unanswered !== null && unanswered.request === words ? unanswered.draftId : newDraftId();
    setUnanswered({ draftId: id, request: words });
    setStarting(true);
    startDraft({ ...request, draftId: id }).then(
      ({ draftId: started }) => {
        setUnanswered(null);
        setStarting(false);
        setCreated(null);
        setRestoring(false);
        setDraftId(started);
        keepInAddress(started);
      },
      (cause: unknown) => {
        // The session ended: the sign-in screen is already on its way.
        if (cause instanceof SignedOutError) return;
        // The id is somebody else's: the next draft gets one of its own.
        if (cause instanceof DraftTaken) setUnanswered(null);
        setStarting(false);
        setProblem(cause instanceof ApiError ? cause.message : "The request did not finish.");
      },
    );
  };

  const saved = (made: CreatedTickets) => {
    setCreated(made);
    // What the draft made is the draft's now: the page shown again says so at once.
    if (data !== null) cache?.put(draftAddress(data.draftId), { ...data, created: made });
  };

  const startOver = () => {
    setDraftId(null);
    setCreated(null);
    setUnanswered(null);
    setProblem(null);
    setRestoring(false);
    setAsk(BLANK_ASK);
    keepInAddress(null);
  };

  // Another person's draft, named in the address: the plain page, and nothing of the draft.
  if (data === null && isNotYours(draft.error)) {
    return (
      <div className="new-task">
        <NotYours line={draft.error} />
      </div>
    );
  }

  return (
    <div className="new-task">
      <header className="new-task__head">
        <h1 className="page-title">New task</h1>
        <p className="new-task__intro">
          Say what you want in plain words. Autopilot drafts the ticket, you check it, and the run starts.
        </p>
      </header>
      <div className="new-task__steps">
        <Composer
          ask={ask}
          onChange={setAsk}
          onDraft={begin}
          busy={starting || writing}
          error={problem}
        />
        {draftId !== null && (
          <DraftPanel
            draft={draft}
            progress={progress}
            created={created}
            onSaved={saved}
            onStartOver={startOver}
          />
        )}
      </div>
    </div>
  );
}
