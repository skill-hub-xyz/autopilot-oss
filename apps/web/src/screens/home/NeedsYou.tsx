import { useId } from "react";
import { isRepoAsk, readAsk } from "@autopilot/core/screens";
import { needsYouCount } from "@autopilot/core/web";
import type { Ask, CardFacts, Gate } from "../../api/types";
import { Button, ButtonLink } from "../../components/Button";
import { ExternalLinkIcon } from "../../components/icons";
import { StatusMark } from "../../components/StatusPill";
import { Waiting } from "../../components/Waiting";
import { formatAge, plural } from "../../lib/format";
import { repoLabel } from "../../lib/labels";
import { isSafeHref } from "../../lib/links";
import { pathTo, routeTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";
import { SecurityNeedCard, type HomeSecurityCount } from "../security/HomeCard";

function waitingText(since: string, now: number): string {
  const age = formatAge(since, now);
  if (age === "") return "";
  return age === "just now" ? "Waiting since just now" : `Waiting ${age}`;
}

/** The words on a card's button: what the person does there. */
function actionLabel(gate: Gate, inApp: boolean, ask: Ask | null): string {
  if (!inApp) return gate.action.label;
  if (gate.kind === "session") return ask === null ? "Open the session" : ask.kind === "plan" ? "Review the plan" : "Answer";
  if (gate.kind === "blocked") return "See why it stopped";
  return gate.kind === "ready_to_merge" ? "Review and merge" : gate.kind === "questions" ? "Answer" : gate.action.label;
}

/**
 * Where a card's button goes in the app: the ticket's page, which takes every answer and action
 * (a session's question or plan, a merge, an answer on the ticket, a ticket that stopped, to
 * try again or take off Autopilot). Only a session whose ask does not read here has nothing to
 * answer there: its card opens the session itself, on the run page.
 */
function pathIn(gate: Gate, ask: Ask | null): string | null {
  if (gate.kind === "session" && ask === null) return isReady(PATHS.run) ? pathTo(PATHS.run, { ticket: gate.ticketKey }) : null;
  return isReady(PATHS.feature) ? pathTo(PATHS.feature, { key: gate.ticketKey }) : null;
}

/** Whether the ask is the repository check's one question: which repository the ticket needs. */
const repoCheck = (ask: Ask | null): boolean => ask !== null && isRepoAsk(ask);

/** What a session waits on, as the gate carries it; null when it carries nothing that reads. */
const askOf = (gate: Gate): Ask | null => (gate.kind === "session" ? readAsk(gate.ask) : null);

/**
 * One decision that waits on a person: the ticket, what waits, one line of what is known, and
 * the one button. Every one is dealt with on the ticket's page: what a session asks, a merge,
 * an answer and a ticket that stopped. Where that page is not built yet, the button opens where
 * the server says, in a new tab.
 */
function NeedCard({ gate, facts, now }: { gate: Gate; facts: CardFacts | undefined; now: number }) {
  const titleId = useId();
  const waiting = waitingText(gate.waitingSince, now);
  const ask = askOf(gate);
  const path = pathIn(gate, ask);
  const inApp = path !== null;
  const session = gate.kind === "session";
  const line =
    ask !== null
      ? ask.kind === "plan"
        ? ask.plan.summary
        : (ask.questions[0]?.question ?? null)
      : gate.kind === "questions"
        ? (facts?.questions[0] ?? null)
        : (facts?.line ?? null);
  const more =
    ask?.kind === "questions"
      ? ask.questions.length - 1
      : gate.kind === "questions" && facts !== undefined
        ? facts.questions.length - 1
        : 0;
  const label = actionLabel(gate, inApp, ask);
  return (
    <li className="need-card" data-kind={gate.kind}>
      <p className="need-card__meta caption">
        <span className="need-card__key">{gate.ticketKey}</span>
        {" · "}
        {session ? (gate.repo !== null ? repoLabel(gate.repo) : repoCheck(ask) ? "Repository check" : "Live session") : gate.detail}
      </p>
      <h3 className="need-card__title" id={titleId}>
        {gate.ticketTitle}
      </h3>
      {/* Acted on already, on its own page: the card says what is on its way until Home's next answer drops it. */}
      <Waiting about={gate.ticketKey}>{gate.kind === "blocked" && <StatusMark tone="error" label="Stopped" />}</Waiting>
      {session && (
        <p className="need-card__asks">
          {ask === null ? "Claude needs you" : ask.kind === "plan" ? "Plan ready for your OK" : "Claude asks"}
        </p>
      )}
      {line !== null && <p className="need-card__line">{line}</p>}
      {more > 0 && <p className="caption">and {plural(more, "more question")}</p>}
      {waiting !== "" && (
        <p className="caption">
          <time dateTime={gate.waitingSince}>{waiting}</time>
        </p>
      )}
      <div className="need-card__action">
        {path !== null ? (
          <ButtonLink variant="primary" {...routeTo(path)} aria-describedby={titleId}>
            {label}
          </ButtonLink>
        ) : isSafeHref(gate.action.href) ? (
          <ButtonLink
            variant="primary"
            href={gate.action.href}
            target="_blank"
            rel="noopener noreferrer"
            aria-describedby={titleId}
          >
            {label}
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
            {label}
          </Button>
        )}
      </div>
    </li>
  );
}

/**
 * Every decision that waits on a person, oldest first, on the violet tint. With nothing
 * waiting, the region is not there at all.
 */
export function NeedsYou({
  gates,
  cards,
  now,
  security,
}: {
  gates: Gate[];
  cards?: Record<string, CardFacts>;
  now: number;
  /** Security's card, last: left out when nothing there needs anyone. */
  security?: HomeSecurityCount;
}) {
  const titleId = useId();
  if (gates.length === 0 && security === undefined) return null;
  return (
    <section className="needs-you" id="needs-you" aria-labelledby={titleId}>
      <div className="needs-you__head">
        <h2 id={titleId} className="section-title">
          Needs you
        </h2>
        <p className="caption">
          <span aria-hidden="true">· </span>
          {plural(needsYouCount({ gates, security }), "decision")} waiting, oldest first
        </p>
      </div>
      <ul className="needs-you__grid" role="list">
        {gates.map((gate) => (
          <NeedCard key={gate.id} gate={gate} facts={cards?.[gate.id]} now={now} />
        ))}
        {security !== undefined && <SecurityNeedCard security={security} />}
      </ul>
    </section>
  );
}
