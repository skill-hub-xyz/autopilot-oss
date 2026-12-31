/**
 * The sample's waits, kept as the control function keeps them (waits.ts on the server): which
 * ticket starts after which, set in Autopilot with who and when; the sample's blocks in Linear;
 * and blocks in Linear a person said not to wait for. Every ticket and person here is made up.
 *
 * The stack the Queue draws: ENG-940 merged, and ENG-941 started after it; ENG-942 starts after
 * ENG-941 (set in Autopilot) and ENG-943 too (a block in Linear, and one by ENG-905 not waited
 * for); ENG-944 starts after both. Beside it, ENG-930 starts after ENG-902 (a block in Linear) and
 * ENG-904 (set in Autopilot).
 */
import type { HeldBlocker, SetAsideWait, WaitFrom } from "../api/types";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export interface KeptWait {
  on: string;
  title: string;
  /** Set in Autopilot, or a block the sample's Linear has. */
  where: "autopilot" | "linear";
  by?: string;
  /** When it was set, in ms. */
  at?: number;
}

interface Aside {
  on: string;
  title: string;
  by: string;
  at: number;
}

/** The stack's tickets, as the sample's lists name them (home.ts). */
export const STACK = {
  merged: { key: "ENG-940", title: "Store saved views for each person" },
  working: { key: "ENG-941", title: "Add an API to list, save and share views" },
  web: { key: "ENG-942", title: "Save and share a view on the web" },
  mobile: { key: "ENG-943", title: "Open a shared view in the mobile app" },
  last: { key: "ENG-944", title: "Turn saved views on for every workspace" },
} as const;

/** Tickets whose pull requests merged: a wait on one of them is finished. */
const MERGED = new Set(["ENG-940", "ENG-893", "ENG-896"]);
export const sampleFinished = (key: string) => MERGED.has(key);

const waits = new Map<string, KeptWait[]>([
  // ENG-930 waits for ENG-902 in Linear (home.ts), and for ENG-904 too, set here.
  ["ENG-930", [{ on: "ENG-904", title: "Move CSV exports to a queue", where: "autopilot", by: "sample-approver", at: Date.now() - 2 * HOUR }]],
  [STACK.working.key, [{ on: STACK.merged.key, title: STACK.merged.title, where: "autopilot", by: "sample-dev", at: Date.now() - 5 * HOUR }]],
  [STACK.web.key, [{ on: STACK.working.key, title: STACK.working.title, where: "autopilot", by: "sample-dev", at: Date.now() - 3 * HOUR }]],
  [
    STACK.mobile.key,
    [
      { on: STACK.working.key, title: STACK.working.title, where: "linear" },
      { on: "ENG-905", title: "Stop the keyboard covering the message box on small Android phones", where: "linear" },
    ],
  ],
  [
    STACK.last.key,
    [
      { on: STACK.web.key, title: STACK.web.title, where: "autopilot", by: "sample-approver", at: Date.now() - 40 * MINUTE },
      { on: STACK.mobile.key, title: STACK.mobile.title, where: "linear" },
    ],
  ],
]);

/** Blocks in Linear not waited for: ENG-943 does not wait for the keyboard fix. */
const asides = new Map<string, Aside[]>([
  [STACK.mobile.key, [{ on: "ENG-905", title: "Stop the keyboard covering the message box on small Android phones", by: "sample-dev", at: Date.now() - 90 * MINUTE }]],
]);

export const sampleWaitsOf = (key: string): readonly KeptWait[] => waits.get(key) ?? [];

export function sampleKeepWaits(key: string, kept: readonly KeptWait[]): void {
  waits.set(key, [...kept]);
}

export const sampleAsidesOf = (key: string): readonly Aside[] => asides.get(key) ?? [];

export function sampleKeepAsides(key: string, kept: readonly Aside[]): void {
  asides.set(key, [...kept]);
}

export const fromOf = (wait: KeptWait): WaitFrom =>
  wait.where === "linear" ? { where: "linear" } : { where: "autopilot", by: wait.by ?? "someone", at: new Date(wait.at ?? Date.now()).toISOString() };

/** A ticket's blocks not waited for, as its held word lists them. */
export const setAsideOf = (key: string, url: (key: string) => string): SetAsideWait[] =>
  sampleAsidesOf(key).map((aside) => ({ key: aside.on, title: aside.title, url: url(aside.on), by: aside.by, at: new Date(aside.at).toISOString() }));

/**
 * What a ticket waits for, as one list: Linear's blocks less those not waited for, and Autopilot's
 * own waits; a ticket in both counted once, as set in Autopilot. `linear` is the blocks Home's
 * sample has for it. Only those not finished hold it.
 */
export function withKeptWaits(key: string, linear: readonly HeldBlocker[], url: (key: string) => string): HeldBlocker[] {
  const kept = sampleWaitsOf(key);
  const aside = new Set(sampleAsidesOf(key).map((one) => one.on));
  const own = kept.filter((wait) => wait.where === "autopilot");
  const fromLinear: HeldBlocker[] = [
    ...linear.map((blocker) => ({ key: blocker.key, title: blocker.title, url: blocker.url, waits: blocker.waits })),
    ...kept.filter((wait) => wait.where === "linear").map((wait) => ({ key: wait.on, title: wait.title, url: url(wait.on), waits: "merge" as const })),
  ]
    .filter((blocker) => !aside.has(blocker.key) && !own.some((wait) => wait.on === blocker.key))
    .map((blocker) => ({ ...blocker, from: { where: "linear" } }));
  const mine: HeldBlocker[] = own.map((wait) => ({ key: wait.on, title: wait.title, url: url(wait.on), waits: "merge", from: fromOf(wait) }));
  return [...fromLinear, ...mine].filter((blocker) => !sampleFinished(blocker.key));
}
