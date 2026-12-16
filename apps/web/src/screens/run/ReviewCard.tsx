import { memo } from "react";
import {
  DIMENSION_NAMES,
  SEVERITY_NAMES,
  outcomeText,
  reviewCardTitle,
  type FindingSeverity,
  type ReviewCard as ReviewCardData,
  type ShownFinding,
} from "@autopilot/core/screens";
import type { RunEvent } from "../../api/types";
import { StatusMark } from "../../components/StatusPill";
import type { Tone } from "../../lib/labels";
import { sinceText } from "./derive";
import { KindIcon } from "./marks";
import "./review-card.css";

/** Critical and high in red, medium in amber, low in grey: the app's own tones. */
export const SEVERITY_TONE: Record<FindingSeverity, Tone> = {
  critical: "error",
  high: "error",
  medium: "attention",
  low: "neutral",
};

/**
 * A review's findings, one row each: its severity, its area, its title and where, and once the
 * run has settled them, what became of each. The run page's review cards and the ticket page's
 * Code review card draw them alike.
 */
export function FindingRows({ findings, more }: { findings: readonly ShownFinding[]; more: number }) {
  if (findings.length === 0 && more === 0) return <p className="review-findings__none">The review found nothing to report.</p>;
  return (
    <ul className="review-findings">
      {findings.map((finding) => (
        <li key={finding.id} className="review-finding">
          <span className="review-finding__head">
            <StatusMark tone={SEVERITY_TONE[finding.severity]} label={SEVERITY_NAMES[finding.severity]} variant="pill" />
            <span className="review-finding__area">{DIMENSION_NAMES[finding.dimension]}</span>
          </span>
          <span className="review-finding__title">{finding.title}</span>
          {finding.place !== "" && <code className="review-finding__place">{finding.place}</code>}
          {finding.outcome !== undefined && (
            <span className="review-finding__outcome" data-outcome={finding.outcome}>
              {outcomeText({ ...finding, outcome: finding.outcome })}
            </span>
          )}
        </li>
      ))}
      {more > 0 && <li className="review-findings__more">and {more} more</li>}
    </ul>
  );
}

/** Codex's word on the review, as a pill: the event's own title. The settled card has none. */
function verdictTone(event: RunEvent): Tone | null {
  if (event.verdict === "approved") return "success";
  if (event.verdict === "changes") return "attention";
  return null;
}

/**
 * A review on the run page: an event that carries its card (a plan or code review, or the note
 * that says what became of the code review's findings). Text only: nothing in it is markup.
 */
export const ReviewCardRow = memo(function ReviewCardRow({ event, card, from }: { event: RunEvent; card: ReviewCardData; from: string }) {
  const tone = card.settled ? null : verdictTone(event);
  return (
    <li className="run-event review-card" data-kind={event.kind} data-bad={event.bad === true ? "" : undefined}>
      <span className="run-event__icon">
        <KindIcon kind={event.kind} />
      </span>
      <div className="run-event__body">
        <p className="run-event__line">
          {/* The title says the round; an event's meta is not shown beside it, so it is said once. */}
          <span className="run-event__title">{reviewCardTitle(card)}</span>
        </p>
        {tone !== null && (
          <span className="review-card__verdict">
            <StatusMark tone={tone} label={event.title} variant="pill" />
          </span>
        )}
        <FindingRows findings={card.findings} more={card.more} />
        {event.note !== undefined && event.note !== "" && <p className="run-event__note review-card__note">{event.note}</p>}
      </div>
      <time className="run-event__time" dateTime={event.ts}>
        {sinceText(from, event.ts)}
      </time>
    </li>
  );
});
