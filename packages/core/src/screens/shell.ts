/**
 * The frame around every screen: the sidebar's badges, the agent-slot meter and the pause
 * switch. Browser-safe: types only.
 */

import type { Role } from "../web";
import type { ModelsFrame } from "./models";

/** The places the sidebar links to, in its order. "new" is the New task button above them. */
export type DestinationKey =
  | "home"
  | "development"
  | "runners"
  | "releases"
  | "environments"
  | "insights"
  | "usage"
  | "security"
  | "settings";

export interface ShellData {
  /** ISO 8601 */
  generatedAt: string;
  /** True while a person has paused Autopilot: no new run starts. Null when it could not be read. */
  paused: boolean | null;
  /** Decisions that wait for a person. Null when they could not be counted. */
  needsYou: number | null;
  /**
   * Worker tasks running now, of how many may run at once: Settings' runs at once, where a
   * `total` of null is no limit. Null when ECS did not answer.
   */
  slots: { used: number; total: number | null } | null;
  /**
   * A count beside a sidebar entry. Left out: no badge. Security's is its critical and high
   * findings that wait on a person (not sent to Autopilot), left out when there are none.
   */
  counts: Partial<Record<DestinationKey, number>>;
  /** Entries that need a person's attention: an amber dot. */
  attention: DestinationKey[];
  /**
   * What Claude asks that waits for a person, oldest first: the browser's alerts are made from
   * these. Null when it could not be read. Left out by an older API.
   */
  asks?: ShellAsk[] | null;
  /**
   * The person's role as it is now: a change in GitHub shows within a refresh, without signing in
   * again. Left out by an older API.
   */
  role?: Role;
  /**
   * The repositories Autopilot works on, as Settings has them: what the pages name a short name
   * by, and what New task offers. Left out by an older API.
   */
  repos?: ShellRepo[];
  /**
   * The Claude models a person may pick, the default, and every known model's name (./models.ts):
   * what comes with Autopilot plus what an admin added in Settings, Models. Left out by an older
   * API: the page then goes by SHIPPED_MODELS.
   */
  models?: ModelsFrame;
  /**
   * Settings, Runs' switches (ask.ts's RunAuto, and "Merge automatically"), for what the Send sheet
   * and the run page say happens next. All false when they could not be read: what a run then does
   * too. Left out by an older API; `autoMerge` left out by one from before that switch.
   */
  runAuto?: { approvePlans: boolean; takeRecommended: boolean; autoMerge?: boolean };
}

/** A repository as every page may name it. */
export interface ShellRepo {
  key: string;
  /** owner/name */
  repo: string;
  /** The repository's own name, without its owner. */
  name: string;
  kind: "backend" | "mobile" | "web" | "other";
  /** Its title prefix. Null: none. */
  prefix: string | null;
}

/** One thing Claude asks that waits for a person: a live run's question or plan, or a run that stopped to ask. */
export interface ShellAsk {
  /** The gate's id: one ask, one alert. */
  id: string;
  ticketKey: string;
  ticketTitle: string;
  /** Questions, or a plan waiting for an OK. */
  kind: "questions" | "plan";
  /** The first question, or the plan's summary. Null when there is none to show. */
  line: string | null;
  /**
   * Where it is answered: the ticket's page, always. An API from before 2026-12-11 said "run"
   * for a live run's ask, and a page from before then goes where this says.
   */
  page: "run" | "feature";
}

/**
 * An alert's words for what Claude asks: who asks, about which ticket, and the first question
 * or the plan. The page's own alerts and the pushed ones say the same. `ticketTitle` stands in
 * for a line there is none of; null when it is not known.
 */
export function alertWords(ask: {
  kind: "questions" | "plan";
  ticketKey: string;
  line: string | null;
  ticketTitle: string | null;
}): { title: string; body: string } {
  const title = ask.kind === "plan" ? `Claude has a plan for your OK on ${ask.ticketKey}` : `Claude asks on ${ask.ticketKey}`;
  return { title, body: ask.line ?? ask.ticketTitle ?? "Open Autopilot to answer." };
}

/** GET /api/alerts/push: Autopilot's public key, which a browser subscribes to its alerts with. */
export interface PushKeyAnswer {
  key: string;
}

/** POST /api/alerts/push: a browser's push subscription, as PushSubscription.toJSON() gives it. */
export interface PushOnRequest {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** POST /api/alerts/push/off: the browser that no longer takes alerts. */
export interface PushOffRequest {
  endpoint: string;
}

/** What a browser's push service said to an alert Autopilot sent it. */
export interface PushSent {
  /** Which alert: the id of the ask it was for (ShellAsk.id), or a test alert's own. */
  id: string;
  /** ISO 8601 */
  at: string;
  /** Whether the push service took it, to hand to the browser. */
  ok: boolean;
  /** The push service's HTTP status. 0: it could not be reached in time. */
  status: number;
}

/**
 * The answer to POST /api/alerts/push. `first` is there when the browser was new to Autopilot,
 * which then sent it one alert at once: what its push service said to that one. An older API
 * leaves it out.
 */
export interface PushOnAnswer {
  ok: true;
  first?: PushSent;
}

/** POST /api/alerts/push/state and POST /api/alerts/push/test: the browser asked about. */
export interface PushStateRequest {
  endpoint: string;
  /**
   * The asks an open page saw appear (ShellAsk.id), at most PUSH_STATE_IDS: the answer says
   * what became of the alert for each (`results`). Only for state.
   */
  ids?: string[];
}

/** The most asks one state call asks about. */
export const PUSH_STATE_IDS = 20;

/**
 * Where a browser's pushed alerts stand. The answer to POST /api/alerts/push/state, and to
 * POST /api/alerts/push/test, which sends the browser a test alert first.
 */
export interface PushStateAnswer {
  /** False: Autopilot does not push to this browser. It never did, or its push service said it is gone. */
  listed: boolean;
  /** The last alert sent to it. Null before the first, and for a browser that is not listed. */
  last: PushSent | null;
  /**
   * What became of the alert for each ask asked about (`ids`), of those Autopilot still knows:
   * one missing was not sent to this browser, or not yet. There only when `ids` were given; an
   * older API leaves it out.
   */
  results?: PushSent[];
}

/** What a pushed alert carries, for the browser's service worker to show. */
export interface PushAlert {
  v: 1;
  /** The ask's id, as a ShellAsk's: the alert's tag, so that one ask is one alert. */
  id: string;
  title: string;
  body: string;
  /** Where it is answered in Autopilot: the ticket's page, such as /features/ENG-1. */
  path: string;
}

/** POST /api/pause */
export interface PauseRequest {
  paused: boolean;
}
