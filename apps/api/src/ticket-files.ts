import { TICKET_FILE_LIMITS, TICKET_KEY, isRecord, type CodeClaims, type TicketFilesAnswer } from "@autopilot/core";
import { safeReason } from "./errors";
import { json, type HttpResponse } from "./http";
import type { Deps } from "./ports";
import { NOT_NOW, whyNotOpen } from "./run-context";
import { isTeamTicketKey } from "./send";

/**
 * POST /runs/files, `{ ticket? }`: a ticket's pictures and files, with addresses Linear signed for a
 * few minutes, for the run's runner to download (core's ticket-files.ts; docs/how-it-works.md, "A
 * ticket's pictures and files"). Without `ticket`, the run's own; with one, another ticket of the
 * team that the run's person could open in the web app, by the lookup's own rule (whyNotOpen).
 *
 * Linear's key stays here: only the signed addresses go to the worker, and only in this answer.
 * Nothing of it is kept, noted or logged. At most TICKET_FILE_LIMITS.perTicket files; the rest are
 * named as left out. A refusal is a 200 with `refused`, in words Claude can act on, as the lookup's.
 */
export async function ticketFilesRoute(claims: CodeClaims, body: unknown, deps: Deps): Promise<HttpResponse> {
  const refused = (words: string): HttpResponse => json(200, { refused: words } satisfies TicketFilesAnswer);
  const given = isRecord(body) ? body.ticket : undefined;
  if (given !== undefined && given !== null && typeof given !== "string") return refused(`Give a ticket's key, such as ${deps.env.teamKey}-12.`);
  const asked = typeof given === "string" && given.trim() !== "" ? given.trim().toUpperCase() : null;
  const own = asked === null || asked === claims.issueKey;
  const key = own ? claims.issueKey : asked;
  const team = deps.env.teamKey;
  if (!own) {
    if (!TICKET_KEY.test(key)) return refused(`Give a ticket's key, such as ${team}-12.`);
    if (!isTeamTicketKey(key, team)) return refused(`Only tickets of the team ${team} can be looked up: ${key} is not one.`);
  }
  const which = own ? "the ticket's" : `${key}'s`;
  try {
    if (!own) {
      const why = await whyNotOpen(deps, claims, key);
      if (why !== null) {
        deps.recent.note("POST /runs/files", `run ${claims.runId} may not have ${key}'s files: its person cannot open it`);
        return refused(why);
      }
    }
    const linear = await deps.linear();
    if (!linear.ticketFiles) return refused(`Autopilot cannot fetch ${which} pictures and files here: go on without them, or ask the person.`);
    const read = await linear.ticketFiles(own ? claims.issueId : key, TICKET_FILE_LIMITS.expiresInSeconds);
    if (read === null) return refused(`Linear has no ticket ${key} in the team ${team}.`);
    const most = TICKET_FILE_LIMITS.perTicket;
    const files = read.files.slice(0, most);
    const left = read.files.slice(most).map((file) => file.name);
    // The count only: an address is never written down.
    deps.recent.note("POST /runs/files", `run ${claims.runId} was given ${files.length} of ${read.identifier}'s files to fetch${left.length > 0 ? `, ${left.length} left out` : ""}`);
    return json(200, { key: read.identifier || key, files, left } satisfies TicketFilesAnswer);
  } catch (error) {
    deps.recent.note("POST /runs/files", `run ${claims.runId}'s read of ${key}'s files failed: ${safeReason(error)}`);
    return refused(`${own ? "The ticket's pictures and files" : `${key}'s pictures and files`} ${NOT_NOW}`);
  }
}
