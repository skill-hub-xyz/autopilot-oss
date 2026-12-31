import {
  USAGE_COMPANIES,
  companyCostWords,
  companyCosts,
  costExact,
  costMissingHelp,
  minutesExact,
  minutesWords,
  paidHelp,
  paidWords,
  pricesWords,
  tokenExact,
  tokenKinds,
  tokenTotal,
  tokenWords,
  type CompanyCost,
  type UsageCompany,
  type UsageGroup,
  type UsageTotal,
} from "@autopilot/core/screens";
import { usageGroupNameIn, useModels } from "../../lib/models";
import "./used.css";

/**
 * What a run used (core's usage.ts), by company and model, rounded for people, each figure exact
 * on hover. Claude Code's cost is what the same work would cost at API prices: the Claude plan
 * is a subscription, and it is never called a charge. Codex's is paid by the token, an estimate
 * at list prices. The two are shown side by side, never added into one number.
 */

/** A cost's hover: the exact figure, why it may be "at least", and how it is paid. */
function costTitle(company: UsageCompany, cost: { costUsd: number | null; costMissing: number }): string {
  const exact = cost.costUsd === null ? "" : `${costExact(cost.costUsd)} ${pricesWords(company)}. `;
  const missing = cost.costMissing > 0 && cost.costUsd !== null ? `${costMissingHelp(company)} ` : "";
  return `${exact}${missing}${paidHelp(company)}`;
}

/** One company's cost on the line. Null for a subscription that said none. */
function costPart(cost: CompanyCost, named: boolean, short: boolean) {
  const words = companyCostWords(cost.company, cost);
  if (words === null) return null;
  const name = USAGE_COMPANIES[cost.company].name;
  const text =
    cost.costUsd === null
      ? `${name} price not known`
      : `${named ? `${name} ` : ""}${short ? words.replace(/ at (API|list) prices$/, "") : words}`;
  return (
    <span key={cost.company} title={costTitle(cost.company, cost)}>
      {text}
    </span>
  );
}

/**
 * The cost, the tokens and the time, as spans for a line: "$0.42 at API prices · 1.3M tokens ·
 * Claude worked 14 min"; with Codex too, each company's cost named: "Anthropic $0.42 at API
 * prices · OpenAI $0.26 at list prices · 1.4M tokens · Claude worked 14 min". `short`, for a
 * run's row beside its own duration: "$0.42 · 1.3M tokens".
 */
export function UsedParts({ total, short = false }: { total: UsageTotal; short?: boolean }) {
  const tokens = tokenTotal(total.tokens);
  const costs = companyCosts(total);
  // A total read from before its groups were kept: Claude Code's alone.
  const shown = costs.length > 0 ? costs : [{ company: "anthropic" as const, costUsd: total.costUsd, costMissing: total.costMissing, tokens }];
  const named = shown.length > 1 || shown.some((one) => one.company !== "anthropic");
  const claude = shown.some((one) => one.company === "anthropic");
  const parts = [
    ...shown.map((cost) => costPart(cost, named, short)),
    <span key="tokens" title={`${tokenExact(tokens)}: ${tokenKinds(total.tokens)}`}>
      {tokenWords(tokens)}
    </span>,
    short || !claude ? null : (
      <span key="time" title={minutesExact(total.ms)}>
        {`Claude worked ${minutesWords(total.ms)}`}
      </span>
    ),
  ].filter((part) => part !== null);
  return (
    <>
      {parts.map((part, index) => (
        <span key={index}>
          {index > 0 && " · "}
          {part}
        </span>
      ))}
    </>
  );
}

/** One row: the company and model with its effort, its tokens, its cost and how it is paid. */
function UsedRow({ group }: { group: UsageGroup }) {
  const models = useModels();
  const company = USAGE_COMPANIES[group.company].name;
  const tokens = tokenTotal(group.tokens);
  const cost = companyCostWords(group.company, group);
  return (
    <li className="used-table__row">
      <span className="used-table__name">{`${company} · ${usageGroupNameIn(models, group)}`}</span>
      <span className="used-table__figures">
        <span title={`${tokenExact(tokens)}: ${tokenKinds(group.tokens)}`}>{tokenWords(tokens)}</span>
        {" · "}
        <span title={costTitle(group.company, group)}>{cost ?? "cost not said"}</span>
        {" · "}
        <span>{paidWords(group.company)}</span>
      </span>
    </li>
  );
}

/** One row per company and model, Anthropic's first. Nothing when the total has no groups. */
export function UsedTable({ total }: { total: Pick<UsageTotal, "by"> }) {
  if (total.by.length === 0) return null;
  return (
    <ul className="used-table" role="list" aria-label="By company and model">
      {total.by.map((group) => (
        <UsedRow key={`${group.company} ${group.model ?? ""} ${group.effort ?? ""}`} group={group} />
      ))}
    </ul>
  );
}

/** The Working from card's line: the figures, each company and model, the tokens by kind, and how each is paid. */
export function UsedFacts({ total }: { total: UsageTotal }) {
  // How each is paid, for each company that shows a cost: a subscription's with none says nothing.
  const companies = companyCosts(total)
    .filter((one) => one.company !== "anthropic" || one.costUsd !== null)
    .map((one) => one.company);
  if (total.by.length === 0 && total.costUsd !== null) companies.push("anthropic");
  return (
    <>
      <span>
        <UsedParts total={total} />
      </span>
      <UsedTable total={total} />
      <span className="run-facts__aside">{`Tokens: ${tokenKinds(total.tokens)}.`}</span>
      {companies.map((company) => (
        <span key={company} className="run-facts__aside">
          {paidHelp(company)}
        </span>
      ))}
    </>
  );
}
