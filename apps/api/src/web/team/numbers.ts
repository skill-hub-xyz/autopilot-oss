import {
  INSIGHTS_TICKETS_KEY,
  isOwner,
  planWindows,
  ticketOwners,
  readInsightsRows,
  type MoneyNumber,
  type PersonNumbers,
  type PlanId,
  type TeamPerson,
  type UsageRollup,
} from "@autopilot/core";
import { safeReason } from "../../errors";
import { readOpen } from "../../home";
import { limitOfPlan } from "../../plan-limit";
import type { Deps } from "../../ports";
import { shownPlanOf } from "../../usage-plans";
import { readRollup } from "../../usage-rollup";
import { usageSignIns } from "../../usage-status";
import { readPeople, teamLinksOf } from "./people";

/**
 * An admin's combined view in Settings, Team (Team, step 4): for each person, the plan their runs
 * use this week, what their own plan cost this calendar month, their open tickets and the runs of
 * their tickets this week (whose a ticket is by the one rule, core's whose.ts). Admins only, as the tab is: per-person cost is an admin's alone.
 *
 * Each figure comes from where its own page has it, so the pages agree: the plan and its month
 * from the plan's sums and readings (Usage), the open tickets from Linear's list (Home), the runs
 * from Insights' rows. A person on the shared token has no money of their own: the shared plan's
 * runs are everyone's on it.
 */

const DAY_MS = 86_400_000;

/** A plan's sums in the calendar month (UTC) of `nowMs`: Claude Code's and Codex's cost. */
export function monthOf(doc: UsageRollup | null, nowMs: number): { claude: MoneyNumber; codex: MoneyNumber } {
  const month = new Date(nowMs).toISOString().slice(0, 7);
  const sum = (company: "anthropic" | "openai"): MoneyNumber => {
    const models = (doc?.days ?? []).filter((day) => day.day.startsWith(month)).flatMap((day) => day.models.filter((one) => one.company === company));
    const known = models.filter((one) => one.costUsd !== null);
    return {
      costUsd: known.length === 0 ? null : Math.round(known.reduce((total, one) => total + one.costUsd!, 0) * 1e6) / 1e6,
      missing: models.reduce((total, one) => total + one.costMissing, 0),
    };
  };
  return { claude: sum("anthropic"), codex: sum("openai") };
}

/** Each person's numbers, by GitHub id. Null when what they need could not be read: the tab shows its rows without them. */
export async function teamNumbers(deps: Deps, team: readonly TeamPerson[]): Promise<Record<string, PersonNumbers> | null> {
  try {
    const now = deps.now();
    const [{ signIn }, people, rowsThere, open] = await Promise.all([
      usageSignIns(deps),
      readPeople(deps),
      deps.ui.development.writes?.getJsonTagged(INSIGHTS_TICKETS_KEY) ?? null,
      deps.linear().then((linear) => readOpen(deps, linear)).catch(() => undefined),
    ]);
    const sharedKind = signIn.find((one) => one.company === "anthropic")?.kind ?? null;
    const rows = readInsightsRows(rowsThere?.value ?? null)?.rows ?? [];
    const owners = ticketOwners(rows, teamLinksOf(people));
    const weekAgo = now - 7 * DAY_MS;
    const out: Record<string, PersonNumbers> = {};
    for (const person of team) {
      const { plan, kind } = await shownPlanOf(deps, { id: person.id, login: person.login }, people, sharedKind);
      const id: PlanId = plan.whose === "shared" ? "shared" : plan.person;
      const limit = plan.whose === "none" ? null : await limitOfPlan(deps, id, kind);
      // Money of their own only on a plan of their own; the shared plan's is everyone's on it.
      const month = plan.whose === "shared" ? null : monthOf(await readRollup(deps, id), now);
      const linked = person.linear?.account.id ?? null;
      out[String(person.id)] = {
        plan: plan.whose,
        kind,
        week: limit === null ? null : planWindows(limit.reading, now).week,
        month: { claude: month === null || kind !== "api_key" ? null : month.claude, codex: month?.codex ?? null },
        openTickets: linked === null || open === undefined ? null : open.issues.filter((issue) => issue.assignedTo?.id === linked).length,
        runsWeek: rows
          .filter((row) => isOwner(owners.get(row.key) ?? null, { id: person.id, login: person.login }))
          .flatMap((row) => row.runs)
          .filter((run) => (run.startedAt ?? 0) >= weekAgo).length,
      };
    }
    return out;
  } catch (error) {
    deps.recent.note("team", `each person's numbers could not be read: ${safeReason(error)}`);
    return null;
  }
}
