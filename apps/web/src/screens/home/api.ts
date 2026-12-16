import { apiGet, apiPost } from "../../api/client";
import type { HomeScreen, SearchResults, StopRunResult } from "../../api/types";
import { withView, type Shown } from "../mine";

/** Home's calls: its data, its search and the in-flight card's Stop. */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

/**
 * Only the outline is checked, as for every screen: Home copes with a status it does not know.
 * What Home shows besides the board is optional, so a server from before it still passes.
 */
export function isHomeScreen(body: unknown): body is HomeScreen {
  return (
    isRecord(body) &&
    typeof body.running === "boolean" &&
    typeof body.generatedAt === "string" &&
    Array.isArray(body.gates) &&
    Array.isArray(body.pipeline) &&
    Array.isArray(body.tickets) &&
    Array.isArray(body.activity) &&
    (body.inFlight === undefined || Array.isArray(body.inFlight)) &&
    (body.cards === undefined || isRecord(body.cards)) &&
    (body.production === undefined || body.production === null || isRecord(body.production)) &&
    (body.shippedWeek === undefined || body.shippedWeek === null || typeof body.shippedWeek === "number")
  );
}

/** Home's address: the person's own tickets, or everyone's for an admin who asks (screens/mine.tsx). */
export const homePath = (everyone: Shown | boolean = null) => withView("/api/home", everyone);

export function getHomeScreen(signal?: AbortSignal, everyone: Shown | boolean = null): Promise<HomeScreen> {
  return apiGet(homePath(everyone), isHomeScreen, signal);
}

function isResults(body: unknown): body is SearchResults {
  return isRecord(body) && Array.isArray(body.hits);
}

const SEARCH_REFUSED: Readonly<Record<string, string>> = {
  "try again shortly": "Too many commits were looked up in the last minute. Try again shortly.",
};

/** Tickets, pull requests and commits whose key, number, sha or title has the words. */
export function search(words: string, signal?: AbortSignal): Promise<SearchResults> {
  return apiGet(`/api/search?q=${encodeURIComponent(words)}`, isResults, signal, SEARCH_REFUSED);
}

const STOP_REFUSED: Readonly<Record<string, string>> = {
  "no such run": "Autopilot has no such run.",
};

/** Stops a run: its worker task ends, and the run counts as stopped. */
export function stopRun(runId: string): Promise<StopRunResult> {
  return apiPost(
    `/api/runs/${encodeURIComponent(runId)}/stop`,
    {},
    (body): body is StopRunResult => isRecord(body) && typeof body.ok === "boolean",
    STOP_REFUSED,
  );
}
