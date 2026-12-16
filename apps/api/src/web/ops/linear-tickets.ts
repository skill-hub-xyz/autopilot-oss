import type { FetchLike } from "@autopilot/connectors/http";
import { LinearWriter, createOnce, fixedTicketId } from "@autopilot/connectors/linear-write";
import type { TicketMaker } from "./port";

/**
 * The one ticket Runners makes: "run checks on pull requests" in a repository that has none.
 * It is made as every ticket Autopilot makes is, through linear-write.
 *
 * It can never make the same ticket twice. Each ticket's id is made from what it is for, so a
 * double click or a retry names the ticket that is already there, and Linear refuses to make
 * a second with that id. Nothing here puts a label on it: no run starts.
 */

/** A ticket's id, made from what it is for: the same purpose gives the same id every time. */
export function ticketIdFor(purpose: string): string {
  return fixedTicketId(`autopilot:${purpose}`);
}

export function linearTickets(apiKey: () => Promise<string>, fetchImpl?: FetchLike): TicketMaker {
  return {
    async create({ id, teamKey, title, description }) {
      const linear = new LinearWriter(await apiKey(), fetchImpl);
      // Asked again: the ticket made the first time is the answer, and nothing is sent to make it.
      const there = await linear.ticket(id);
      if (there) return { key: there.identifier, url: there.url, made: false };
      const teamId = await linear.teamId(teamKey);
      if (teamId === null) throw new Error(`Linear has no team ${teamKey}`);
      // Two calls at once: Linear makes one ticket, and the other call answers with it.
      const result = await createOnce(linear, { id, teamId, title, description });
      return { key: result.ticket.identifier, url: result.ticket.url, made: result.made };
    },
  };
}
