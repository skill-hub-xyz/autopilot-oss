import { json, publicBaseUrl } from "../../http";
import { actOnBatch, makeBatch } from "../../batches";
import { isTeamTicketKey } from "../../send";
import type { WebRoute } from "../route";
import { changeTicketWaits } from "./change";
import { candidatesPage, queuePage } from "./page";

/**
 * The Queue and the waits a person sets in Autopilot: the endpoints. Anyone signed in reads the
 * Queue and the picker's list: a stack of tickets crosses people. A ticket's waits are changed by
 * whoever may send it and start it anyway: a member, their own tickets and nobody's (`ticket`).
 * A batch ("Let Autopilot decide", batches.ts) is made by whoever sends its tickets, and its
 * order worked out (again) by them or an admin; Start them together, by each ticket's rule.
 */
export const QUEUE_ROUTES: readonly WebRoute[] = [
  { method: "GET", path: "/api/queue", handle: async ({ deps, who }) => json(200, await queuePage(deps, { login: who.login, admin: who.role === "admin" })) },
  {
    method: "POST",
    path: "/api/queue/batches",
    handle: ({ request, body, who, deps }) => makeBatch(body, who, publicBaseUrl(request, deps.publicBaseUrl), deps),
  },
  {
    method: "POST",
    path: "/api/queue/batches/:id",
    handle: ({ params, body, who, deps }) => actOnBatch(params.id ?? "", body, who, deps),
  },
  {
    method: "GET",
    path: "/api/queue/candidates",
    handle: async ({ deps, query }) => {
      const asked = query.get("for");
      return json(200, await candidatesPage(deps, isTeamTicketKey(asked, deps.env.teamKey) ? asked : null));
    },
  },
  {
    method: "POST",
    path: "/api/features/:key/waits",
    ticket: "key",
    handle: ({ params, body, who, deps }) => changeTicketWaits(params.key ?? "", body, who.login, deps),
  },
];
