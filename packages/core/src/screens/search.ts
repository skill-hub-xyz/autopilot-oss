/**
 * Home: its search, and what its screen shows beyond the shared HomeData (web.ts). Browser-safe:
 * types only.
 */
import type { TokenWelcome } from "../claude-plan";
import type { HomeData, RepoKey } from "../web";
import type { ViewWord } from "./team";
import type { ProductionSummary } from "./ops";

export interface SearchHit {
  kind: "ticket" | "pull" | "commit";
  title: string;
  /** ENG-310, #42, a short sha. */
  label: string;
  repo: RepoKey | null;
  /** Where it opens in the app, such as /features/ENG-310. Null: it opens `url`. */
  path: string | null;
  url: string;
}

/** GET /api/search?q=<text> */
export interface SearchResults {
  hits: SearchHit[];
}

/** The shortest search that is asked. */
export const SEARCH_MIN = 2;
/** The longest. */
export const SEARCH_MAX = 80;

/** A run going on now, as Home's in-flight card shows it. */
export interface InFlightRun {
  runId: string;
  ticketKey: string;
  ticketTitle: string;
  ticketUrl: string;
  repo: RepoKey | null;
  kind: "plan" | "code";
  /** Which part of a plan, counted from 1, and of how many. Null without a plan. */
  part: { part: number; of: number } | null;
  /** ISO 8601 */
  startedAt: string;
  /** From the run's live events, once they can be read: an index into PHASES. */
  phase: number | null;
  /** The now bar's words. */
  doing: string | null;
  command: string | null;
  filesChanged: number | null;
}

/** What a Needs you card says beyond its gate. */
export interface CardFacts {
  /** "Checks passed · Codex approved both". Null when GitHub could not be asked. */
  line: string | null;
  /** Claude's questions, for a gate that asks. */
  questions: string[];
}

/** GET /api/home. A server from before these parts leaves them out. */
export interface HomeScreen extends HomeData {
  /** The runs going on now, the oldest first. */
  inFlight?: InFlightRun[];
  /** Production's services. Null when it cannot be told. */
  production?: ProductionSummary | null;
  /** Pull requests merged in the last 7 days. Null when GitHub has not answered. */
  shippedWeek?: number | null;
  /** By gate id. */
  cards?: Record<string, CardFacts>;
  /** Whether a run can be stopped from Home yet. */
  canStop?: boolean;
  /**
   * The four numbers as they were seven days ago, from Insights' daily sums: Home says the change
   * on each. Left out until a week of days is kept; one not kept that day is null.
   */
  weekAgo?: { openTickets: number | null; ready: number | null; openPulls: number | null; shippedWeek: number | null };
  /** What the open pull requests are: how many are drafts, and when the oldest was opened (ISO 8601). Null or left out: not known. */
  openPullsDetail?: { drafts: number; oldestAt: string | null } | null;
  /** Whose tickets it holds (Team, step 2). Left out by a server from before. */
  view?: ViewWord;
  /**
   * For an admin: how many people who have signed in have no Linear account linked. Home says so
   * in one line, leading to Settings, Team. Left out for a member, and by a server from before.
   */
  unlinked?: number;
  /**
   * The signed-in person's welcome for their own Claude token, while their runs wait for one
   * (Team, step 3): see TokenWelcome. Left out for anyone else, and by a server from before.
   */
  token?: TokenWelcome;
}
