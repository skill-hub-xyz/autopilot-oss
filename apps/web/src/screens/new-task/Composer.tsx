import { useId, useState } from "react";
import { DRAFT_LIMITS } from "@autopilot/core/screens";
import { useResource } from "../../api/resource";
import type { RepoKey } from "../../api/types";
import { CountedText, tooLong } from "../../components/CountedText";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { DataAge } from "../../components/DataAge";
import { ExternalLink } from "../../components/ExternalLink";
import { Notice } from "../../components/Notice";
import { StatusMark } from "../../components/StatusPill";
import { SparkIcon } from "../../components/icons";
import { readinessLabel, readinessTone } from "../../lib/labels";
import { useRepos } from "../../lib/repos";
import { getTicket, ticketAddress, ticketKeyOf } from "../send/ticket";

/** What the person asks for, as the composer holds it. */
export interface Ask {
  text: string;
  /** The Linear ticket the draft starts from: saving changes that ticket. */
  ticketKey: string | null;
  /** The Figma field is shown: asked for, or holding a link. */
  figmaOpen: boolean;
  figmaUrl: string;
  /** "auto": Autopilot picks among the repositories it works on. */
  repo: "auto" | RepoKey;
}

export const BLANK_ASK: Ask = { text: "", ticketKey: null, figmaOpen: false, figmaUrl: "", repo: "auto" };

/**
 * Step 1: what the person wants, in plain words. They may start from a Linear ticket instead,
 * add a Figma link, and pick the repository. Nothing is asked of Claude until Draft is pressed.
 */
export function Composer({
  ask,
  onChange,
  onDraft,
  busy,
  error,
}: {
  ask: Ask;
  onChange: (ask: Ask) => void;
  onDraft: () => void;
  /** A draft is being started or written: one at a time. */
  busy: boolean;
  error: string | null;
}) {
  const textId = useId();
  const figmaId = useId();
  const [picking, setPicking] = useState(false);
  const repos = useRepos();
  const change = (part: Partial<Ask>) => onChange({ ...ask, ...part });
  const fixing = ask.ticketKey !== null;
  const offerTicket = !fixing && !picking;
  const offerFigma = !ask.figmaOpen;

  return (
    <Card title="1 · What do you want done?">
      {ask.ticketKey !== null && (
        <StartingTicket ticketKey={ask.ticketKey} onRemove={() => change({ ticketKey: null })} />
      )}
      <div className="new-task__field">
        <label className="new-task__label" htmlFor={textId}>
          {fixing ? "Anything to add? (optional)" : "Describe the task"}
        </label>
        <CountedText
          id={textId}
          className="new-task__input new-task__words"
          rows={6}
          max={DRAFT_LIMITS.text}
          files
          value={ask.text}
          placeholder={
            fixing
              ? "Say what the ticket should also cover, or leave this empty."
              : "When a user opens an order that no longer exists, the API answers 500. It should answer 404, and the app should show its not-found state."
          }
          onText={(text) => change({ text })}
        />
      </div>

      {(offerTicket || offerFigma) && (
        <div className="new-task__more">
          {offerTicket && (
            <button type="button" className="new-task__link" onClick={() => setPicking(true)}>
              Start from a Linear ticket
            </button>
          )}
          {offerFigma && (
            <button type="button" className="new-task__link" onClick={() => change({ figmaOpen: true })}>
              Add a Figma link
            </button>
          )}
        </div>
      )}
      {!fixing && picking && (
        <TicketPicker
          onPick={(ticketKey) => {
            setPicking(false);
            change({ ticketKey });
          }}
          onCancel={() => setPicking(false)}
        />
      )}
      {ask.figmaOpen && (
        <div className="new-task__field">
          <label className="new-task__label" htmlFor={figmaId}>
            Figma link
          </label>
          <CountedText
            line
            id={figmaId}
            className="new-task__input"
            type="url"
            inputMode="url"
            max={DRAFT_LIMITS.figmaUrl}
            value={ask.figmaUrl}
            placeholder="figma.com/design/…"
            onText={(figmaUrl) => change({ figmaUrl })}
          />
          <span className="new-task__hint">Kept as text in the ticket, for the coding agent to read.</span>
        </div>
      )}

      <fieldset className="new-task__repos">
        <legend className="new-task__label">Repositories</legend>
        <div className="new-task__repo-choices">
          {[{ key: "auto" as const, name: "Autopilot picks" }, ...repos].map((choice) => (
            <label key={choice.key} className="new-task__repo-choice">
              <input
                type="radio"
                name="new-task-repo"
                value={choice.key}
                checked={ask.repo === choice.key}
                onChange={() => change({ repo: choice.key })}
              />
              {choice.name}
            </label>
          ))}
        </div>
      </fieldset>

      {error !== null && <Notice>{error}</Notice>}
      <div className="new-task__draft-action">
        <Button
          variant="secondary"
          icon={<SparkIcon />}
          disabled={busy || tooLong(ask.text, DRAFT_LIMITS.text) || tooLong(ask.figmaUrl, DRAFT_LIMITS.figmaUrl)}
          onClick={onDraft}
        >
          {busy ? "Drafting" : "Draft the ticket"}
        </Button>
        <p className="caption">
          Drafting is one short Claude call. It reads the repos, it doesn't change anything.
        </p>
      </div>
    </Card>
  );
}

/** The ticket a Fix starts from, read from Linear, with why it is not ready. */
function StartingTicket({ ticketKey, onRemove }: { ticketKey: string; onRemove: () => void }) {
  const ticket = useResource(ticketAddress(ticketKey), (signal) => getTicket(ticketKey, signal), {
    refreshMs: 0,
  });
  const view = ticket.data;
  return (
    <div className="new-task__ticket">
      <div className="new-task__ticket-head">
        <span className="new-task__ticket-key">{ticketKey}</span>
        {view !== null && <ExternalLink href={view.url}>{view.title}</ExternalLink>}
        <Button variant="ghost" size="compact" onClick={onRemove} aria-label={`Do not start from ${ticketKey}`}>
          Remove
        </Button>
      </div>
      <div className="new-task__ticket-state">
        {view !== null && (
          <StatusMark
            tone={readinessTone(view.readiness)}
            label={`${readinessLabel(view.readiness)} · ${view.reason}`}
          />
        )}
        {view === null && ticket.error !== null && <span>{ticket.error}</span>}
        <DataAge at={ticket.at} failed={ticket.error !== null} />
      </div>
      <p className="caption">
        Autopilot drafts a better version of this ticket. Saving changes it in Linear.
      </p>
    </div>
  );
}

/** An example key for the picker: neutral, since the page knows no team's key without asking Linear. */
const EXAMPLE_KEY = "ENG-123";

function TicketPicker({ onPick, onCancel }: { onPick: (key: string) => void; onCancel: () => void }) {
  const id = useId();
  const [typed, setTyped] = useState("");
  const [wrong, setWrong] = useState(false);
  const pick = () => {
    const key = ticketKeyOf(typed);
    if (key === null) setWrong(true);
    else onPick(key);
  };
  return (
    <div className="new-task__field">
      <label className="new-task__label" htmlFor={id}>
        Linear ticket
      </label>
      <div className="new-task__picker">
        <input
          id={id}
          className="new-task__input"
          value={typed}
          placeholder={EXAMPLE_KEY}
          autoComplete="off"
          aria-invalid={wrong || undefined}
          onChange={(event) => {
            setTyped(event.target.value);
            setWrong(false);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") pick();
            if (event.key === "Escape") onCancel();
          }}
        />
        <Button variant="tertiary" onClick={pick}>
          Start from it
        </Button>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
      {wrong && (
        <span className="new-task__error" role="alert">
          Type the ticket's key, such as {EXAMPLE_KEY}.
        </span>
      )}
    </div>
  );
}
