import {
  LINEAR_FREE_TICKETS,
  judge,
  mapTitleToRepo,
  type LinearUsage,
  type TicketView,
} from "@autopilot/core";
import { safeReason } from "../../errors";
import { json, type HttpResponse } from "../../http";
import { CLOSED, hasTriggerLabel, isTeamTicketKey } from "../../send";
import type { WebCall } from "../route";
import { figmaConnected } from "../settings/tools";
import { assigneeOfTicket, linkedLinear } from "../team/mine";
import type { LinearAssignee } from "@autopilot/connectors/linear";

/**
 * One ticket as the Send sheet and the Fix flow show it, read from Linear now. It is judged as
 * Home's backlog judges it, with Figma's state.
 */
export async function showTicket({ params, who, deps }: WebCall): Promise<HttpResponse> {
  const team = deps.env.teamKey;
  const key = params.key ?? "";
  if (!isTeamTicketKey(key, team)) return json(404, { error: "no such ticket" });
  let ticket;
  let figma: boolean | null;
  let assignee: LinearAssignee | null;
  let linked: string | null;
  try {
    [ticket, figma, assignee, linked] = await Promise.all([
      (await deps.ui.tickets.linear()).ticket(key),
      figmaConnected(deps),
      // Whose it is: sending an unassigned ticket makes it the sender's (Team, step 2).
      assigneeOfTicket(deps, key),
      linkedLinear(deps, who.id),
    ]);
  } catch (error) {
    deps.recent.note("GET /api/tickets/:key", `Linear failed: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "Linear" });
  }
  if (!ticket || ticket.teamKey !== team) return json(404, { error: "no such ticket" });
  const judged = judge({
    title: ticket.title,
    description: ticket.description,
    stateType: ticket.stateType,
    children: ticket.children,
    figma,
  });
  const view: TicketView = {
    key: ticket.identifier,
    title: ticket.title,
    description: ticket.description,
    url: ticket.url,
    repo: mapTitleToRepo(ticket.title)?.target.key ?? null,
    readiness: judged.readiness,
    reason: judged.reason,
    closed: CLOSED.includes(ticket.stateType),
    labelled: hasTriggerLabel(ticket.labels),
    assignee: assignee?.name ?? null,
    assignsYou: assignee === null && linked !== null,
    generatedAt: new Date(deps.now()).toISOString(),
  };
  return json(200, view);
}

/**
 * How many tickets count against Linear's Free plan, counted now, and whose key makes them.
 * A count that cannot be had is a failure, so the screen keeps the last one it had.
 */
export async function showUsage({ deps }: WebCall): Promise<HttpResponse> {
  try {
    const count = await (await deps.ui.tickets.linear()).ticketCount();
    const usage: LinearUsage = {
      used: count.used,
      more: count.more,
      limit: LINEAR_FREE_TICKETS,
      creator: count.viewer,
      generatedAt: new Date(deps.now()).toISOString(),
    };
    return json(200, usage);
  } catch (error) {
    deps.recent.note("GET /api/linear/usage", `Linear failed: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "Linear" });
  }
}
