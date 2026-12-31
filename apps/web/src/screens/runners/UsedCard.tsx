import {
  USAGE_COMPANIES,
  companyCostWords,
  costExact,
  costWords,
  costMissingHelp,
  paidHelp,
  paidOf,
  pricesWords,
  tokenExact,
  tokenWords,
  type UsageCompany,
  type UsageWindow,
  type WindowCompany,
} from "@autopilot/core/screens";
import { Card } from "../../components/Card";
import { plural } from "../../lib/format";
import { usageModelNameIn, useModels } from "../../lib/models";

/**
 * Runners' "Used in the last 30 days": for each company, each model with its tokens, its cost and
 * how many runs used it, and how the company is paid (core's usage-rollup.ts). Anthropic's line
 * says the Claude plan is a subscription, and what the same work would cost at API prices;
 * OpenAI's that Codex is paid by the token, an estimate at list prices. The two costs are never
 * added into one number. No budget, no limit: what was used, nothing more.
 */

const sinceWords = (iso: string): string =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/** How a company is paid, with its cost: one plain line. */
function paidLine(company: WindowCompany): string {
  const cost = companyCostWords(company.company, company);
  if (paidOf(company.company) === "subscription") {
    return cost === null ? "On a subscription." : `On a subscription. The same work would cost ${cost}.`;
  }
  return cost === null || company.costUsd === null ? "Paid by the token. The price is not known for these models." : `Paid by the token: ${cost}, an estimate.`;
}

/** A model's cost in its row: the company's line says how it is paid. */
function modelCost(company: UsageCompany, cost: { costUsd: number | null; costMissing: number }): string {
  if (cost.costUsd === null) return paidOf(company) === "subscription" ? "cost not said" : "price not known";
  return `${cost.costMissing > 0 ? "at least " : ""}${costWords(cost.costUsd)}`;
}

function costTitle(company: UsageCompany, cost: { costUsd: number | null; costMissing: number }): string {
  const exact = cost.costUsd === null ? "" : `${costExact(cost.costUsd)} ${pricesWords(company)}. `;
  return `${exact}${cost.costMissing > 0 && cost.costUsd !== null ? `${costMissingHelp(company)} ` : ""}${paidHelp(company)}`;
}

function Company({ company }: { company: WindowCompany }) {
  const models = useModels();
  const { name } = USAGE_COMPANIES[company.company];
  return (
    <section className="runners-used__company" aria-label={name}>
      <h3 className="runners-used__name">
        {name}
        <span className="caption">{` · ${plural(company.runs, "run")}`}</span>
      </h3>
      <p className="caption runners-used__paid" title={costTitle(company.company, company)}>
        {paidLine(company)}
      </p>
      <ul className="runners-used__models" role="list">
        {company.models.map((model) => (
          <li key={model.model ?? ""} className="runners-used__model">
            <span className="runners-used__model-name">{usageModelNameIn(models, company.company, model.model)}</span>
            <span className="runners-used__figures">
              <span title={tokenExact(model.tokens)}>{tokenWords(model.tokens)}</span>
              <span title={costTitle(company.company, model)}>{modelCost(company.company, model)}</span>
              <span className="caption runners-used__runs">{plural(model.runs, "run")}</span>
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The card. `used` null: it could not be read. */
export function UsedCard({ used }: { used: UsageWindow | null }) {
  const title = used?.since ? `Used since ${sinceWords(used.since)}` : "Used in the last 30 days";
  return (
    <Card title={title}>
      {used === null ? (
        <p className="caption">What runs used could not be read. It shows again with the page's next read.</p>
      ) : used.companies.length === 0 ? (
        <p className="caption">No run has recorded what it used yet. Each run's use shows here once it ends.</p>
      ) : (
        <div className="runners-used">
          {used.companies.map((company) => (
            <Company key={company.company} company={company} />
          ))}
        </div>
      )}
    </Card>
  );
}
