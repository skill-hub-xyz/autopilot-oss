import { describe, expect, it } from "vitest";
import {
  peopleUse,
  readUsagePeople,
  whoseTicket,
  type KeptReading,
  type Owner,
  type PlanId,
  type PlanUse,
  type RollupRun,
  type TeamLink,
  type UsageRollup,
} from "../src/index";

/**
 * Usage per person (usage-people.ts): every plan's runs given to a person by the one rule, money
 * only when asked for, and the share of the week each person's runs used. Everything is made up.
 */

const NOW = Date.UTC(2026, 11, 13, 18, 0, 0);
const H = 3_600_000;
const DAY = 24 * H;
const RESET = NOW + 2 * DAY;

const TEAM: TeamLink[] = [
  { id: 11, login: "dev-one", name: "Dev One", linear: "lin-one" },
  { id: 12, login: "dev-two", name: null, linear: "lin-two" },
  { id: 13, login: "qa-person", name: null, linear: null },
];

const use = (runId: string, ticket: string | null, hoursAgo: number, costUsd: number, company: "anthropic" | "openai" = "anthropic"): RollupRun => ({
  company,
  runId,
  ticket,
  title: null,
  at: NOW - hoursAgo * H,
  costUsd,
  costMissing: 0,
  tokens: { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 },
  calls: 1,
});

const reading = (runId: string, ticket: string | null, hoursAgo: number, share: number, from: KeptReading["from"] = "run"): KeptReading => ({
  at: NOW - hoursAgo * H,
  status: "allowed",
  limiting: "seven_day",
  windows: [{ name: "seven_day", share, resetsAt: RESET, status: "allowed" }],
  runId,
  from,
  ...(ticket ? { ticket } : {}),
});

const doc = (runUses: RollupRun[]) => ({ runUses }) as unknown as UsageRollup;

/** ENG-1 is dev-two's by its assignee; ENG-2 is nobody's; ENG-3 is dev-one's by Send; ENG-4 is dev-two's too. */
const OWNERS = new Map<string, Owner | null>([
  ["ENG-1", whoseTicket({ assignee: "lin-two", sender: "dev-one" }, TEAM)],
  ["ENG-2", whoseTicket({ assignee: null, sender: null }, TEAM)],
  ["ENG-3", whoseTicket({ assignee: null, sender: "dev-one" }, TEAM)],
  ["ENG-4", whoseTicket({ assignee: "lin-two", sender: null }, TEAM)],
]);

function plans(): Map<PlanId, PlanUse> {
  return new Map<PlanId, PlanUse>([
    [
      "shared",
      {
        doc: doc([use("r1", "ENG-1", 30, 2), use("r1", "ENG-1", 30, 0.5, "openai"), use("r2", "ENG-2", 20, 1), use("r3", null, 10, 0.25), use("r6", "ENG-4", 29, 1)]),
        kind: "subscription",
        readings: [
          // ENG-4's run went at the same time as ENG-1's: the rise they share is counted once for dev-two.
          reading("r1", "ENG-1", 32, 0.1),
          reading("r6", "ENG-4", 31, 0.15),
          reading("r1", "ENG-1", 30, 0.2),
          reading("r6", "ENG-4", 29, 0.3),
          reading("r2", "ENG-2", 22, 0.3),
          reading("r2", "ENG-2", 20, 0.35),
          // A fresh read is no one's run.
          reading("read", null, 1, 0.4, "read"),
        ],
      },
    ],
    // dev-one's own key: their ticket's run, and a task of no ticket, theirs since only their work uses it.
    [11, { doc: doc([use("r4", "ENG-3", 12, 3), use("r5", null, 4, 0.25)]), kind: "api_key", readings: [] }],
  ]);
}

describe("each person's use", () => {
  it("gives every run to its ticket's person, a task of no ticket to its own plan's person, and the rest to nobody", () => {
    const all = peopleUse({ plans: plans(), owners: OWNERS, team: TEAM, nowMs: NOW, days: 7, money: true });
    expect(all.people.map((one) => [one.login, one.runs, one.claude, one.codex])).toEqual([
      ["dev-one", 2, { subscription: null, tokens: 3.25, missing: 0 }, { costUsd: null, missing: 0 }],
      ["dev-two", 2, { subscription: 3, tokens: null, missing: 0 }, { costUsd: 0.5, missing: 0 }],
      ["qa-person", 0, { subscription: null, tokens: null, missing: 0 }, { costUsd: null, missing: 0 }],
      [null, 2, { subscription: 1.25, tokens: null, missing: 0 }, { costUsd: null, missing: 0 }],
    ]);
    // The rows add up to Everyone: seven Claude Code runs' worth of money, in two ways of paying.
    const claude = all.people.reduce((sum, one) => sum + (one.claude!.subscription ?? 0) + (one.claude!.tokens ?? 0), 0);
    expect(claude).toBe(2 + 1 + 0.25 + 1 + 3 + 0.25);
    // Days add up to the period's figures.
    const two = all.people[1]!;
    expect(two.days).toHaveLength(7);
    expect(two.days.reduce((sum, day) => sum + day.tokens, 0)).toBe(two.tokens);
    expect(two.days.reduce((sum, day) => sum + (day.cost ?? 0), 0)).toBe(3);
  });

  it("sends no money at all when the caller may not see it", () => {
    const all = peopleUse({ plans: plans(), owners: OWNERS, team: TEAM, nowMs: NOW, days: 7, money: false });
    expect(all.money).toBe(false);
    for (const one of all.people) {
      expect([one.claude, one.codex]).toEqual([null, null]);
      expect(one.days.every((day) => day.cost === null && day.codexCost === null)).toBe(true);
    }
  });

  it("gives each person the share of the week their runs used, overlapping runs counted once, a fresh read no one's", () => {
    const all = peopleUse({ plans: plans(), owners: OWNERS, team: TEAM, nowMs: NOW, days: 7, money: true });
    const week = (login: string | null) => all.people.find((one) => one.login === login)!.week;
    // dev-two: 0.1 to 0.2 and 0.15 to 0.3, joined: 0.1 to 0.3.
    expect(week("dev-two")).toEqual({ share: 0.2, resetsAt: RESET, own: false });
    expect(week(null)).toEqual({ share: 0.05, resetsAt: RESET, own: false });
    // dev-one's own plan is a key: no week.
    expect(week("dev-one")).toBeNull();
  });

  it("gives one person's page only their runs, and their week as the plan's chart draws it, the pace only on a plan of their own", () => {
    const theirs = peopleUse({ plans: plans(), owners: OWNERS, team: TEAM, nowMs: NOW, days: 7, money: true, only: { id: 12, login: "dev-two" } });
    expect(theirs.people.map((one) => [one.id, one.login, one.runs])).toEqual([[12, "dev-two", 2]]);
    expect(theirs.week!.pieces).toEqual([{ lo: 0, hi: 0.2, kind: "autopilot", at: NOW - 29 * H, from: NOW - 32 * H }]);
    expect(theirs.week!.latest).toEqual({ at: NOW - 29 * H, share: 0.2 });
    expect([theirs.week!.reachesAt, theirs.week!.atReset]).toEqual([null, 0.2]);
    // On a plan of their own: the pace to the reset.
    const own = plans();
    own.set(12, { doc: doc([use("r7", "ENG-1", 3, 1)]), kind: "subscription", readings: [reading("r7", "ENG-1", 4, 0.1), reading("r7", "ENG-1", 3, 0.3)] });
    own.get("shared")!.readings = [];
    const paced = peopleUse({ plans: own, owners: OWNERS, team: TEAM, nowMs: NOW, days: 7, money: true, only: { id: 12, login: "dev-two" } });
    expect(paced.people[0]!.week).toMatchObject({ share: 0.2, own: true });
    expect(paced.week!.atReset).toBeGreaterThan(0.2);
  });

  it("is read back on the page as sent, and a broken answer is left out", () => {
    const all = peopleUse({ plans: plans(), owners: OWNERS, team: TEAM, nowMs: NOW, days: 7, money: true, only: { id: 12, login: "dev-two" } });
    expect(readUsagePeople(JSON.parse(JSON.stringify(all)))).toEqual(all);
    expect(readUsagePeople({ people: "no" })).toBeUndefined();
  });
});
