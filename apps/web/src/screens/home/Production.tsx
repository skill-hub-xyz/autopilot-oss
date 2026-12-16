import type { Health, ProductionSummary } from "../../api/types";
import { Card } from "../../components/Card";
import { StatusMark } from "../../components/StatusPill";
import { formatAgo } from "../../lib/format";
import type { Tone } from "../../lib/labels";
import { Link } from "../../lib/router";
import { PATHS, isReady } from "../../routes";

const HEALTH: Record<Health, { tone: Tone; label: string }> = {
  healthy: { tone: "success", label: "Healthy" },
  degraded: { tone: "attention", label: "Degraded" },
  down: { tone: "error", label: "Down" },
  unknown: { tone: "neutral", label: "Not known" },
};

const healthOf = (health: Health) => HEALTH[health] ?? HEALTH.unknown;

/**
 * How production is: each service with its health, read through the read-only role. Until
 * that is there, the card says it is not known rather than guess.
 */
export function Production({ production, now }: { production: ProductionSummary | null | undefined; now: number }) {
  const ago = production ? formatAgo(production.generatedAt, now) : "";
  const details = isReady(PATHS.environments) ? (
    <Link className="text-link" href={PATHS.environments}>
      Details
    </Link>
  ) : null;
  return (
    <Card
      title="Production"
      end={
        (ago !== "" || details) && (
          <>
            {ago !== "" && (
              <p className="caption">
                <time dateTime={production?.generatedAt}>{ago}</time>
              </p>
            )}
            {details}
          </>
        )
      }
    >
      {!production || production.services.length === 0 ? (
        <p className="caption">Not known yet: Autopilot cannot read production's state yet.</p>
      ) : (
        <ul className="side-list" role="list">
          {production.services.map((service) => {
            const health = healthOf(service.health);
            return (
              <li key={service.key} className="side-list__item">
                <p className="side-list__head">
                  <span className="side-list__name">{service.host ?? service.name}</span>
                  {service.host === null && service.health === "unknown" ? (
                    <span className="caption">{service.state}</span>
                  ) : (
                    <StatusMark tone={health.tone} label={health.label} />
                  )}
                </p>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
