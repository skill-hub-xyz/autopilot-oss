import { useId } from "react";
import type { ReviewAsk } from "../../api/types";
import { ButtonLink } from "../../components/Button";
import { ExternalLinkIcon } from "../../components/icons";
import { formatAge, plural } from "../../lib/format";
import { repoLabel } from "../../lib/labels";
import { isSafeHref } from "../../lib/links";
import { pathTo, routeTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";

/**
 * Home's "Needs your review" (docs/how-it-works.md, "Reviewers"): each pull request of a ticket
 * that GitHub asks the person to review, by name or as a member of an asked team, and that they
 * have not reviewed at the commit it is at now; the longest waiting first. Each opens the
 * ticket's page, where they read what its person reads and review it. With none, the region is
 * not there at all. They count in the top bar's Needs you.
 */

const repoOf = (fullName: string) => repoLabel(fullName.split("/").pop() ?? fullName);

function ReviewCard({ ask, now }: { ask: ReviewAsk; now: number }) {
  const titleId = useId();
  const age = formatAge(ask.since, now);
  const path = isReady(PATHS.feature) ? pathTo(PATHS.feature, { key: ask.ticketKey }) : null;
  return (
    <li className="need-card" data-kind="review">
      <p className="need-card__meta caption">
        <span className="need-card__key">{ask.ticketKey}</span>
        {" · "}
        {repoOf(ask.repo)} #{ask.number}
      </p>
      <h3 className="need-card__title" id={titleId}>
        {ask.ticketTitle}
      </h3>
      <p className="need-card__asks">{ask.again ? "A new commit since your review" : "Review asked"}</p>
      <p className="need-card__line">
        {ask.team !== null ? `Asked of the ${ask.team} team, you among them.` : "Asked of you by name."}
        {ask.from !== null && ` Opened by ${ask.from}.`}
      </p>
      {age !== "" && (
        <p className="caption">
          <time dateTime={ask.since}>{age === "just now" ? "Changed just now" : `Changed ${age}`}</time>
        </p>
      )}
      <div className="need-card__action">
        {path !== null ? (
          <ButtonLink variant="primary" {...routeTo(path)} aria-describedby={titleId}>
            Review
          </ButtonLink>
        ) : (
          isSafeHref(ask.url) && (
            <ButtonLink variant="primary" href={ask.url} target="_blank" rel="noopener noreferrer" aria-describedby={titleId}>
              Review
              <ExternalLinkIcon />
              <span className="visually-hidden"> (opens in a new tab)</span>
            </ButtonLink>
          )
        )}
      </div>
    </li>
  );
}

export function NeedsReview({ reviews, now }: { reviews: readonly ReviewAsk[] | undefined; now: number }) {
  const titleId = useId();
  if (!reviews || reviews.length === 0) return null;
  return (
    <section className="needs-you" id="needs-review" aria-labelledby={titleId}>
      <div className="needs-you__head">
        <h2 id={titleId} className="section-title">
          Needs your review
        </h2>
        <p className="caption">
          <span aria-hidden="true">· </span>
          {plural(reviews.length, "pull request")} waiting, longest first
        </p>
      </div>
      <ul className="needs-you__grid" role="list">
        {reviews.map((ask) => (
          <ReviewCard key={ask.id} ask={ask} now={now} />
        ))}
      </ul>
    </section>
  );
}
