import { useId } from "react";
import type { Gate } from "../api/types";
import { formatAge } from "../lib/format";
import { gateLabel, gateTone } from "../lib/labels";
import { isSafeHref } from "../lib/links";
import { Button, ButtonLink } from "./Button";
import { RepoChip } from "./Chip";
import { ExternalLink } from "./ExternalLink";
import { ExternalLinkIcon } from "./icons";
import { PartList, usableParts } from "./PartList";
import { StatusMark } from "./StatusPill";
import "./gate-card.css";

function waitingText(since: string, now: number): string {
  const age = formatAge(since, now);
  if (age === "") return "";
  return age === "just now" ? "Waiting since just now" : `Waiting ${age}`;
}

/**
 * One decision that waits on a person: what it is, which ticket, and the one button.
 * The button is the card's only primary action. It opens the place where the decision is made.
 * A ticket that is done in several repositories lists them, with every pull request.
 */
export function GateCard({ gate, now }: { gate: Gate; now: number }) {
  const waiting = waitingText(gate.waitingSince, now);
  // Cards often share an action label, so each action is described by its ticket's title.
  const titleId = useId();
  return (
    <li className="gate-card">
      <div className="gate-card__top">
        <h3 className="gate-card__kind">
          <StatusMark variant="pill" tone={gateTone(gate.kind)} label={gateLabel(gate.kind)} />
        </h3>
        {gate.repo !== null && <RepoChip repo={gate.repo} />}
      </div>
      <p className="gate-card__ticket">
        <span className="gate-card__key">
          <ExternalLink href={gate.ticketUrl}>{gate.ticketKey}</ExternalLink>
        </span>{" "}
        <span id={titleId}>{gate.ticketTitle}</span>
      </p>
      <p className="caption">
        {gate.detail}
        {waiting !== "" && (
          <>
            {" · "}
            <time dateTime={gate.waitingSince}>{waiting}</time>
          </>
        )}
      </p>
      {usableParts(gate.parts).length > 1 && (
        <PartList parts={gate.parts} repo={gate.repo} showState />
      )}
      <div className="gate-card__action">
        {isSafeHref(gate.action.href) ? (
          <ButtonLink
            variant="primary"
            href={gate.action.href}
            target="_blank"
            rel="noopener noreferrer"
            aria-describedby={titleId}
          >
            {gate.action.label}
            <ExternalLinkIcon />
            <span className="visually-hidden"> (opens in a new tab)</span>
          </ButtonLink>
        ) : (
          <Button
            variant="primary"
            disabled
            title="The server sent no usable link for this."
            aria-describedby={titleId}
          >
            {gate.action.label}
          </Button>
        )}
      </div>
    </li>
  );
}
