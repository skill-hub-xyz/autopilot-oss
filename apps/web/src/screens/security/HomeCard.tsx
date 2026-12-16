import { useId } from "react";
import type { HomeData } from "../../api/types";
import { ButtonLink } from "../../components/Button";
import { StatusMark } from "../../components/StatusPill";
import { plural } from "../../lib/format";
import { routeTo } from "../../lib/router";
import { PATHS, isReady } from "../../routes";

export { needsDecision } from "./labels";

/** What Home's Security card counts (HomeSecurity in the contract). */
export type HomeSecurityCount = NonNullable<HomeData["security"]>;

/** Security's list cut to what the card counts. A function: the routes import this file's screens. */
export const decisionPath = (): string => `${PATHS.security}?need=decision`;

/** The card's heading: "4 critical findings need a decision". */
export const securityCardTitle = ({ count }: HomeSecurityCount): string =>
  `${plural(count, "critical finding")} ${count === 1 ? "needs" : "need"} a decision`;

/** The line under it: "2 known to be exploited · in 3 repositories". */
export function securityCardLine({ exploited, repos }: HomeSecurityCount): string {
  const where = `in ${plural(repos, "repository", "repositories")}`;
  return exploited > 0 ? `${exploited} known to be exploited · ${where}` : `${where.charAt(0).toUpperCase()}${where.slice(1)}`;
}

/**
 * Home's card for what Security found that waits on a person: the findings no one has decided
 * on yet, leading to Security cut to them. One card among the others; none when there are none.
 * A finding with a ticket is in hand, and its ticket has a card of its own.
 */
export function SecurityNeedCard({ security }: { security: HomeSecurityCount }) {
  const titleId = useId();
  return (
    <li className="need-card" data-kind="security">
      <p className="need-card__meta caption">Security</p>
      <h3 className="need-card__title" id={titleId}>
        {securityCardTitle(security)}
      </h3>
      <StatusMark tone="error" label="Critical" />
      <p className="need-card__line">{securityCardLine(security)}</p>
      {isReady(PATHS.security) && (
        <div className="need-card__action">
          <ButtonLink variant="primary" {...routeTo(decisionPath())} aria-describedby={titleId}>
            See the findings
          </ButtonLink>
        </div>
      )}
    </li>
  );
}
