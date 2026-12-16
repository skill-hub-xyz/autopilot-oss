import { describe, expect, it } from "vitest";
import {
  insightsOf,
  isOwner,
  readInsightsRows,
  senderOfRuns,
  teamIndex,
  ticketOwners,
  whoseTicket,
  withAssignees,
  withRowRun,
  NOBODY_WORDS,
  type InsightsRow,
  type RowRun,
  type TeamLink,
} from "../src/index";

/**
 * Whose a ticket is (whose.ts): one rule for every screen. The ticket's Linear assignee's linked
 * person; with no assignee, who sent it; with no sender, the person linked to its Linear creator;
 * with none of these, nobody. Every person and ticket is made up.
 */

const NOW = Date.UTC(2026, 11, 13, 18, 0, 0);
const H = 3_600_000;
const DAY = 24 * H;
const at = (daysAgo: number, hour = 0) => NOW - daysAgo * DAY + hour * H;

const TEAM: TeamLink[] = [
  { id: 11, login: "dev-one", name: "Dev One", linear: "lin-one" },
  { id: 12, login: "dev-two", name: null, linear: "lin-two" },
  { id: 13, login: "qa-person", name: null, linear: null },
];

describe("the rule", () => {
  it("gives a ticket to the person linked to its Linear assignee, whoever sent it", () => {
    expect(whoseTicket({ assignee: "lin-two", sender: "dev-one" }, TEAM)).toEqual({ id: 12, login: "dev-two", name: null });
  });

  it("gives a ticket assigned to a Linear account nobody is linked to to nobody, not to its sender", () => {
    expect(whoseTicket({ assignee: "lin-someone-else", sender: "dev-one" }, TEAM)).toBeNull();
  });

  it("gives an unassigned ticket to who sent it, by login in any case, and keeps a sender the team no longer lists", () => {
    expect(whoseTicket({ assignee: null, sender: "QA-Person" }, TEAM)).toEqual({ id: 13, login: "qa-person", name: null });
    expect(whoseTicket({ assignee: null, sender: "gone-dev" }, TEAM)).toEqual({ id: null, login: "gone-dev", name: null });
  });

  it("reads a row from before the assignee was kept by its sender alone", () => {
    expect(whoseTicket({ assignee: undefined, sender: "dev-one" }, TEAM)).toEqual({ id: 11, login: "dev-one", name: "Dev One" });
  });

  it("gives an unassigned ticket nobody sent to the person linked to its Linear creator", () => {
    expect(whoseTicket({ assignee: null, sender: null, creator: "lin-one" }, TEAM)).toEqual({ id: 11, login: "dev-one", name: "Dev One" });
    // The sender comes first, and the assignee before both.
    expect(whoseTicket({ assignee: null, sender: "dev-two", creator: "lin-one" }, TEAM)).toEqual({ id: 12, login: "dev-two", name: null });
    expect(whoseTicket({ assignee: "lin-two", sender: null, creator: "lin-one" }, TEAM)).toEqual({ id: 12, login: "dev-two", name: null });
    // A creator nobody in the team is linked to: nobody's.
    expect(whoseTicket({ assignee: null, sender: null, creator: "lin-someone-else" }, TEAM)).toBeNull();
  });

  it("gives a ticket with no assignee, no sender and no creator in the team to nobody", () => {
    expect(whoseTicket({ assignee: null, sender: null }, TEAM)).toBeNull();
    expect(whoseTicket({ assignee: null, sender: null, creator: null }, TEAM)).toBeNull();
    expect(whoseTicket({ assignee: undefined, sender: null, creator: undefined }, teamIndex(TEAM))).toBeNull();
  });

  it("takes the sender from the first run that says one: who pressed Send, else who a label run started for", () => {
    expect(senderOfRuns([{ sentBy: null }, { sentBy: null, startedBy: "dev-two" }, { sentBy: "dev-one" }])).toBe("dev-two");
    expect(senderOfRuns([{ sentBy: null, startedBy: null }])).toBeNull();
  });

  it("tells a person apart by GitHub id when both have one, else by login", () => {
    expect(isOwner({ id: 11, login: "dev-one", name: null }, { id: 11, login: "renamed" })).toBe(true);
    expect(isOwner({ id: 11, login: "dev-one", name: null }, { id: 12, login: "dev-one" })).toBe(false);
    expect(isOwner({ id: null, login: "Gone-Dev", name: null }, { id: 14, login: "gone-dev" })).toBe(true);
    expect(isOwner(null, { id: 11, login: "dev-one" })).toBe(false);
  });
});

let n = 0;
function run(over: Partial<RowRun> & { startedAt: number }): RowRun {
  n += 1;
  return {
    runId: `run${String(n).padStart(9, "0")}`,
    rev: 1,
    kind: "code",
    endedAt: over.startedAt + H,
    lostAt: null,
    repo: "example-org/web",
    model: "opus",
    effort: "max",
    sentBy: null,
    sentAt: over.startedAt,
    reason: "pr_opened",
    note: "pr_opened",
    stoppedBy: null,
    pr: null,
    steps: true,
    stretches: [{ k: "claude", from: over.startedAt, to: over.startedAt + H }],
    reviews: [],
    marks: { testsCaught: 0, testsFixed: 0, testsLeft: 0, checksFailed: 0, checksFixed: 0, checksLeft: 0 },
    asked: { questions: 0, sentBack: 0 },
    approvals: [],
    cost: { subscription: 2, tokens: null, missing: 0 },
    costDay: new Date(over.startedAt + H).toISOString().slice(0, 10),
    limitHours: 0,
    ...over,
  };
}

const row = (key: string, assignee: string | null | undefined, runs: RowRun[], creator?: string | null): InsightsRow => ({
  key,
  title: `Ticket ${key}`,
  runs,
  merges: [],
  dropped: null,
  at: runs[runs.length - 1]!.startedAt!,
  ...(assignee !== undefined ? { assignee } : {}),
  ...(creator !== undefined ? { creator } : {}),
});

/** A one-person team's month: their tickets by assignee, by a label run, by Send, by its creator, and one nobody's. */
function month(): InsightsRow[] {
  n = 0;
  return [
    // Assigned to them in Linear; nobody's Send recorded (from before it was).
    row("ENG-1", "lin-one", [run({ startedAt: at(20) })]),
    // Assigned, started by the Linear label: the run's starter is the assignee then.
    row("ENG-2", "lin-one", [run({ startedAt: at(10), startedBy: "dev-one" })]),
    // Unassigned, sent by them.
    row("ENG-3", null, [run({ startedAt: at(5), sentBy: "dev-one" })]),
    // Unassigned, and nobody's Send recorded: nobody's, its creator not in the team.
    row("ENG-4", null, [run({ startedAt: at(3) })], "lin-someone-else"),
    // Unassigned, nobody's Send recorded, created by them in Linear: theirs.
    row("ENG-6", null, [run({ startedAt: at(4) })], "lin-one"),
  ];
}

describe("Insights by the rule", () => {
  const ONE: TeamLink[] = [TEAM[0]!];

  it("gives a one-person team's Me everything of Everyone's but the tickets nobody is assigned, sent or created in the team", () => {
    const rows = month();
    const everyone = insightsOf({ rows, days: null, query: { period: 30, mine: false }, login: "dev-one", nowMs: NOW, team: ONE });
    const me = insightsOf({ rows, days: null, query: { period: 30, mine: true }, login: "dev-one", nowMs: NOW, team: ONE });
    expect(everyone.tickets.map((bar) => bar.key).sort()).toEqual(["ENG-1", "ENG-2", "ENG-3", "ENG-4", "ENG-6"]);
    expect(me.tickets.map((bar) => bar.key).sort()).toEqual(["ENG-1", "ENG-2", "ENG-3", "ENG-6"]);
    // The bar says whose it is: the ticket's person, not only who pressed Send.
    expect(me.tickets.map((bar) => bar.sender)).toEqual(["dev-one", "dev-one", "dev-one", "dev-one"]);
    expect(me.senders).toBe(1);
  });

  it("finds a picked person's tickets by their GitHub id, so a renamed login keeps them", () => {
    const rows = month();
    const renamed: TeamLink[] = [{ ...TEAM[0]!, login: "dev-one-new" }];
    const theirs = insightsOf({ rows, days: null, query: { period: 30, mine: true }, login: "dev-one-new", personId: 11, nowMs: NOW, team: renamed });
    // ENG-3's sender is the old login, not in the team now: kept apart by login, so not theirs.
    expect(theirs.tickets.map((bar) => bar.key).sort()).toEqual(["ENG-1", "ENG-2", "ENG-6"]);
  });

  it("gives an admin's table a row for each person by the rule, and one for what is nobody's, adding up to Everyone", () => {
    const rows = [...month(), row("ENG-5", "lin-two", [run({ startedAt: at(2), sentBy: "dev-one" })])];
    const table = insightsOf({ rows, days: null, query: { period: 30, mine: false }, login: "dev-one", nowMs: NOW, team: TEAM, people: TEAM }).people!;
    expect(table.map((one) => [one.login, one.id, one.runs, one.nobody ?? false])).toEqual([
      ["dev-one", 11, 4, false],
      ["dev-two", 12, 1, false],
      ["qa-person", 13, 0, false],
      ["", undefined, 1, true],
    ]);
    expect(table.at(-1)!.name).toBe(NOBODY_WORDS);
  });

  it("with no team given reads whose by who sent it alone, as before teams: no assignee or creator is known to anyone", () => {
    const rows = month();
    const me = insightsOf({ rows, days: null, query: { period: 30, mine: true }, login: "dev-one", nowMs: NOW });
    expect(me.tickets.map((bar) => bar.key).sort()).toEqual(["ENG-2", "ENG-3"]);
  });

  it("maps every row to its person in one go, for the screens that count by person", () => {
    const owners = ticketOwners(month(), TEAM);
    expect([...owners].map(([key, owner]) => [key, owner?.id ?? null])).toEqual([
      ["ENG-1", 11],
      ["ENG-2", 11],
      ["ENG-3", 11],
      ["ENG-4", null],
      ["ENG-6", 11],
    ]);
  });
});

describe("the assignee and creator kept on Insights' rows", () => {
  it("are set with a run's first summary, kept by later ones, and read back as written", () => {
    n = 0;
    const first = run({ startedAt: at(2) });
    const doc = withRowRun({ v: 1, rows: [] }, "ENG-7", "Ticket", first, NOW, { assignee: null, creator: "lin-one" })!;
    expect([doc.rows[0]!.assignee, doc.rows[0]!.creator]).toEqual([null, "lin-one"]);
    // A later summary of the same run does not undo a newer assignee from the board.
    const moved = withAssignees(doc, new Map([["ENG-7", { assignee: "lin-two" }]]))!;
    const again = withRowRun(moved, "ENG-7", "Ticket", { ...first, rev: 2 }, NOW, { assignee: null, creator: "lin-one" })!;
    expect([again.rows[0]!.assignee, again.rows[0]!.creator]).toEqual(["lin-two", "lin-one"]);
    expect(readInsightsRows(JSON.parse(JSON.stringify(again)))).toEqual(again);
  });

  it("are changed by what Linear says now, unassigned and no creator included, a field left out kept, and an unchanged answer writes nothing", () => {
    n = 0;
    const doc = { v: 1 as const, rows: [row("ENG-1", undefined, [run({ startedAt: at(2) })]), row("ENG-2", "lin-one", [run({ startedAt: at(1) })], "lin-one")] };
    const filled = withAssignees(doc, new Map([["ENG-1", { assignee: "lin-two", creator: null }], ["ENG-2", { assignee: null }]]))!;
    expect(filled.rows.map((one) => [one.assignee, one.creator])).toEqual([
      ["lin-two", null],
      [null, "lin-one"],
    ]);
    expect(withAssignees(filled, new Map([["ENG-1", { assignee: "lin-two" }]]))).toBeNull();
  });
});
