import { describe, expect, it } from "vitest";
import { INSIGHTS_DAYS_KEY, INSIGHTS_TICKETS_KEY, USAGE_ROLLUP_KEY, readInsights, rowRunOf, runEnded, runStarted, withRowRun, type InsightsData } from "@autopilot/core";
import { weekAgoIn } from "../src/insights-days";
import { UpstreamError } from "../src/home";
import { INSIGHTS_READS, insightsView } from "../src/insights-page";
import { PEOPLE_KEY } from "../src/web/team/people";
import type { Deps } from "../src/ports";
import { WEB_ROUTES } from "../src/web";
import { NOW, setup, taggedObjects } from "./world";

/** Insights' one read (part 3): three documents whatever the period, added up as the page asks. Every figure is made up. */

const DAY = 86_400_000;
const route = WEB_ROUTES.find((one) => one.method === "GET" && one.path === "/api/insights")!;

function world() {
  const { deps } = setup({});
  const bucket = taggedObjects();
  const gets: string[] = [];
  const get = bucket.getJsonTagged;
  bucket.getJsonTagged = async (key) => {
    gets.push(key);
    return get(key);
  };
  (deps.ui as { development: unknown }).development = { writes: bucket };
  // Two tickets: one sent by the caller, one by a colleague.
  let doc = null;
  for (const [i, sender] of [
    [1, "dev-one"],
    [2, "dev-two"],
  ] as const) {
    const start = runStarted(`aaaaaaaaaaa${i}`, NOW - i * DAY, "subscription", { ticket: `ENG-${i}`, title: `Ticket ${i}`, kind: "code", repos: ["example-org/web"], model: "opus", effort: "max", sentBy: sender, sentAt: NOW - i * DAY });
    const ended = runEnded(start, `aaaaaaaaaaa${i}`, NOW - i * DAY + 3_600_000, { used: [{ company: "anthropic", step: "work", model: "opus", effort: "max", costUsd: 1.5, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, turns: 1, ms: 1 }] })!;
    doc = withRowRun(doc, `ENG-${i}`, `Ticket ${i}`, rowRunOf(ended), NOW);
  }
  bucket.saved.set(INSIGHTS_TICKETS_KEY, doc);
  bucket.saved.set(INSIGHTS_DAYS_KEY, { v: 1, days: [] });
  return { deps: deps as Deps, gets, bucket };
}

/** The callers: an admin, and a member; set at install, so the team is known without GitHub. */
const ADMIN = { id: 1, login: "dev-one", role: "admin" as const };
const MEMBER = { id: 2, login: "dev-two", role: "member" as const };
const call = (deps: Deps, query: Record<string, string>, who: { id: number; login: string; role: "admin" | "member" } = ADMIN, adminIds: number[] = [ADMIN.id, MEMBER.id]) =>
  route.handle({
    deps,
    query: new URLSearchParams(query),
    params: {},
    body: undefined,
    who,
    web: { origin: "https://autopilot.example.com", adminIds },
  } as unknown as Parameters<typeof route.handle>[0]);

describe("GET /api/insights", () => {
  it("reads its documents whatever the period, and asks nothing of Linear, GitHub or AWS", async () => {
    for (const period of ["7", "30", "90"]) {
      const w = world();
      const answer = await call(w.deps, { period, view: "everyone" });
      expect(answer.statusCode).toBe(200);
      expect(readInsights(JSON.parse(answer.body as string))).not.toBeNull();
      // The rows, the daily lines, and each plan's roll-up: here only the shared plan's.
      expect(w.gets.sort()).toEqual([...INSIGHTS_READS, USAGE_ROLLUP_KEY].sort());
    }
    expect(INSIGHTS_READS).toHaveLength(2);
  });

  it("takes a run's Claude Code cost from Usage's by-run rows, and answers as before without them", async () => {
    const w = world();
    const before = (await call(w.deps, { period: "30", view: "everyone" })).body as string;
    expect((JSON.parse(before) as InsightsData).headline.cost).toEqual({ subscription: 3, tokens: null, missing: 0 });
    // A roll-up with no by-run rows, or one that cannot be read: the same answer, byte for byte.
    w.bucket.saved.set(USAGE_ROLLUP_KEY, { nonsense: true });
    expect((await call(w.deps, { period: "30", view: "everyone" })).body).toBe(before);
    const row = (runId: string, company: string, costUsd: number) => ({ company, runId, ticket: null, title: null, at: NOW - DAY, costUsd, costMissing: 0, tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, calls: 1 });
    const rollup = { v: 1, since: new Date(NOW - 9 * DAY).toISOString(), days: [], ids: ["aaaaaaaaaaa1"], runUses: [row("aaaaaaaaaaa1", "anthropic", 4), row("aaaaaaaaaaa1", "openai", 50)] };
    w.bucket.saved.set(USAGE_ROLLUP_KEY, rollup);
    const after = JSON.parse((await call(w.deps, { period: "30", view: "everyone" })).body as string) as InsightsData;
    expect(after.headline.cost).toEqual({ subscription: 5.5, tokens: null, missing: 0 });
    // A member's own page has no money; an admin's own has theirs.
    expect(JSON.parse((await call(w.deps, { period: "30" }, MEMBER)).body as string).headline.cost).toBeNull();
    expect(JSON.parse((await call(w.deps, { period: "30" })).body as string).headline.cost).not.toBeNull();
  });

  it("cuts a member's page to their own, with no money in it, and refuses a query it does not take", async () => {
    const w = world();
    const all = JSON.parse((await call(w.deps, { period: "30", view: "everyone" })).body as string) as InsightsData;
    expect(all.tickets).toHaveLength(2);
    expect(all.headline.cost).toEqual({ subscription: 3, tokens: null, missing: 0 });
    const mine = JSON.parse((await call(w.deps, { period: "30" }, MEMBER)).body as string) as InsightsData;
    expect(mine.tickets.map((bar) => bar.key)).toEqual(["ENG-2"]);
    // Whose tickets there are, said of them alone: not that a colleague has some.
    expect(mine.senders).toBe(1);
    expect(mine.headline.cost).toBeNull();
    expect(mine.models.every((row) => row.cost === null) && mine.repoCost.every((row) => row.cost === null)).toBe(true);
    expect((await call(w.deps, { period: "14" })).statusCode).toBe(400);
    expect((await call(w.deps, { period: "30", repo: "not a repo" })).statusCode).toBe(400);
  });

  it("gives an admin's Everyone a table of each person, and one person's page exactly as they see it", async () => {
    const w = world();
    // The people as the bucket keeps them, by GitHub id.
    const kept = (login: string) => ({ login, name: null, avatarUrl: null, linear: null, linearSkipped: false, lastSignedInAt: null });
    w.bucket.saved.set(PEOPLE_KEY, { v: 1, people: { [ADMIN.id]: kept(ADMIN.login), [MEMBER.id]: kept(MEMBER.login) } });
    (w.deps.ui as { team: unknown }).team = { ...w.deps.ui.team, objects: w.bucket };
    const all = JSON.parse((await call(w.deps, { period: "30", view: "everyone" })).body as string) as InsightsData;
    expect(all.shown).toEqual({ view: "everyone", canSwitch: true, login: null });
    expect(all.people).toEqual([
      { login: "dev-one", name: null, id: ADMIN.id, shipped: 0, runs: 1, medianHours: null, cost: { subscription: 1.5, tokens: null, missing: 0 } },
      { login: "dev-two", name: null, id: MEMBER.id, shipped: 0, runs: 1, medianHours: null, cost: { subscription: 1.5, tokens: null, missing: 0 } },
    ]);
    const theirs = JSON.parse((await call(w.deps, { period: "30", view: String(MEMBER.id) })).body as string) as InsightsData;
    expect(theirs.shown).toEqual({ view: "person", canSwitch: true, login: "dev-two" });
    expect(theirs.tickets.map((bar) => bar.key)).toEqual(["ENG-2"]);
    expect(theirs.people).toBeUndefined();
    // Money by person is the admin's to see.
    expect(theirs.headline.cost).toEqual({ subscription: 1.5, tokens: null, missing: 0 });
    // What the member sees of their own: the same tickets, no table.
    const own = JSON.parse((await call(w.deps, { period: "30" }, MEMBER)).body as string) as InsightsData;
    expect(own.tickets.map((bar) => bar.key)).toEqual(["ENG-2"]);
    expect(own.headline.cost).toBeNull();
    expect(own.shown).toEqual({ view: "mine", canSwitch: false, login: "dev-two" });
  });

  it("reads a person's page as one person's only when they are the team's only one", async () => {
    const w = world();
    const page = async (who: typeof ADMIN | typeof MEMBER, adminIds?: number[], view?: string) =>
      JSON.parse((await call(w.deps, { period: "30", ...(view ? { view } : {}) }, who, adminIds)).body as string) as InsightsData;
    expect((await page(ADMIN, [ADMIN.id])).shown).toEqual({ view: "mine", canSwitch: true, login: "dev-one", alone: true });
    // Their own page is cut from nobody's: Flow's Open and Ready are not said to be a team's.
    const cut = async (...args: Parameters<typeof page>) => (await page(...args)).flow.find((step) => step.stage === "open")?.board?.cut;
    expect(await cut(ADMIN, [ADMIN.id])).toBe(false);
    expect(await cut(ADMIN)).toBe(true);
    expect(await cut(MEMBER)).toBe(true);
    expect(await cut(ADMIN, [ADMIN.id], "everyone")).toBe(false);
    // One of a team: a member, an admin with a colleague, the person an admin picked.
    expect((await page(ADMIN)).shown?.alone).toBeUndefined();
    expect((await page(MEMBER)).shown?.alone).toBeUndefined();
    expect((await page(ADMIN, undefined, String(MEMBER.id))).shown).toMatchObject({ view: "person", canSwitch: true });
    expect((await page(ADMIN, undefined, String(MEMBER.id))).shown?.alone).toBeUndefined();
    expect((await page(ADMIN, [ADMIN.id], "everyone")).shown?.alone).toBeUndefined();
  });

  it("keeps a member's page their own, whatever they ask for, with no table", async () => {
    const w = world();
    for (const view of ["everyone", String(ADMIN.id)]) {
      const asked = JSON.parse((await call(w.deps, { period: "30", view }, MEMBER)).body as string) as InsightsData;
      expect(asked.tickets.map((bar) => bar.key)).toEqual(["ENG-2"]);
      expect(asked.people).toBeUndefined();
      expect(asked.shown?.view).toBe("mine");
    }
  });
});

describe("GET /api/insights without the people's links", () => {
  /** dev-two sent ENG-2, now assigned to the Linear account linked to dev-one: dev-one's by the rule. */
  function handedOn() {
    const w = world();
    const doc = w.bucket.saved.get(INSIGHTS_TICKETS_KEY) as { rows: { key: string; assignee?: string | null }[] };
    for (const row of doc.rows) row.assignee = row.key === "ENG-2" ? "lin-one" : null;
    const kept = (login: string, linear: string | null) => ({ login, name: null, avatarUrl: null, linear: linear && { account: { id: linear, name: login, email: null, avatarUrl: null }, how: "admin", by: null, at: new Date(NOW).toISOString() }, linearSkipped: false, lastSignedInAt: null });
    const team = taggedObjects();
    team.saved.set(PEOPLE_KEY, { v: 1, people: { [ADMIN.id]: kept(ADMIN.login, "lin-one"), [MEMBER.id]: kept(MEMBER.login, null) } });
    (w.deps.ui as { team: unknown }).team = { ...w.deps.ui.team, objects: team };
    const fail = () => {
      team.getJsonTagged = async () => {
        throw new Error("the bucket did not answer");
      };
    };
    return { ...w, fail };
  }
  const keys = (answer: { body: unknown }) => (JSON.parse(answer.body as string) as InsightsData).tickets.map((bar) => bar.key).sort();

  it("never makes a person's page by who sent each ticket: it fails, as AWS could not be asked", async () => {
    const w = handedOn();
    expect(keys(await call(w.deps, { period: "30" }, MEMBER))).toEqual([]);
    expect(keys(await call(w.deps, { period: "30" }))).toEqual(["ENG-1", "ENG-2"]);
    w.fail();
    for (const [query, who] of [
      [{ period: "30" }, MEMBER],
      [{ period: "30", view: "everyone" }, MEMBER],
      [{ period: "30" }, ADMIN],
      [{ period: "30", view: String(MEMBER.id) }, ADMIN],
    ] as const) {
      const answer = await call(w.deps, query, who).catch((error: unknown) => error);
      expect(answer).toBeInstanceOf(UpstreamError);
      expect((answer as UpstreamError).connector).toBe("AWS");
    }
    // A caller with no one named, asking for the signed-in person's own: the same.
    await expect(insightsView(w.deps, { period: 30, mine: true }, MEMBER.login)).rejects.toBeInstanceOf(UpstreamError);
  });

  it("goes on without them on an admin's Everyone, and with none kept, as before", async () => {
    const w = handedOn();
    w.fail();
    const everyone = async (...args: Parameters<typeof insightsView>) => keys({ body: JSON.stringify(await insightsView(...args)) });
    expect(await everyone(w.deps, { period: 30, view: "everyone" }, ADMIN.login, ADMIN)).toEqual(["ENG-1", "ENG-2"]);
    expect(await everyone(w.deps, { period: 30 }, MEMBER.login)).toEqual(["ENG-1", "ENG-2"]);
    expect(w.deps.recent.list().some((one) => /people's links could not be read/.test(one.outcome))).toBe(true);
    // None kept: an empty team, and the rule as it stands. The ticket assigned to someone nobody is
    // linked to is nobody's; the member's own page has nothing of it.
    const none = world();
    expect(keys(await call(none.deps, { period: "30" }, MEMBER))).toEqual(["ENG-2"]);
    const handed = handedOn();
    (handed.deps.ui as { team: unknown }).team = { ...handed.deps.ui.team, objects: taggedObjects() };
    expect(keys(await call(handed.deps, { period: "30" }, MEMBER))).toEqual([]);
    expect(keys(await call(handed.deps, { period: "30" }))).toEqual(["ENG-1"]);
  });
});

describe("Home's numbers a week ago", () => {
  const line = (day: string, openTickets: number) => ({ day, home: { openTickets, ready: 1, openPulls: 2, shippedWeek: 3, drafts: 0, oldestOpenAt: null, at: `${day}T10:00:00.000Z` } });
  const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

  it("are left out until a week of days is kept, null on a day not kept, and the day's line otherwise", () => {
    expect(weekAgoIn({ v: 1, days: [line(dayOf(NOW - 3 * DAY), 5)] }, NOW)).toBeNull();
    expect(weekAgoIn({ v: 1, days: [line(dayOf(NOW - 9 * DAY), 5)] }, NOW)).toEqual({ openTickets: null, ready: null, openPulls: null, shippedWeek: null });
    expect(weekAgoIn({ v: 1, days: [line(dayOf(NOW - 9 * DAY), 5), line(dayOf(NOW - 7 * DAY), 8)] }, NOW)).toEqual({ openTickets: 8, ready: 1, openPulls: 2, shippedWeek: 3 });
  });
});

describe("tickets over without a merge, kept in the rows", () => {
  it("are dropped at the press, and from Home's whole board at most once in five minutes, back when open again", async () => {
    const { keepBoardDrops, keepDropped, ROWS_BOARD_MS } = await import("../src/insights-rows");
    const { readInsightsRows } = await import("@autopilot/core");
    const w = world();
    const rowsNow = () => readInsightsRows((w.deps.ui.development.writes as ReturnType<typeof taggedObjects>).saved.get(INSIGHTS_TICKETS_KEY))!.rows;
    await keepDropped(w.deps, "ENG-1");
    expect(rowsNow().find((row) => row.key === "ENG-1")!.dropped).toEqual({ at: NOW });
    // A board not whole: the colleague's ticket, off it and newer than its oldest, is dropped at its last sign; the pressed one, open on it, is back.
    await keepBoardDrops(w.deps, [{ identifier: "ENG-1", stateType: "started", overAt: null, updatedAt: new Date(NOW - 10 * DAY).toISOString() }], false);
    expect(rowsNow().map((row) => [row.key, row.dropped])).toEqual(
      expect.arrayContaining([
        ["ENG-1", null],
        ["ENG-2", { at: NOW - 2 * DAY + 3_600_000 }],
      ]),
    );
    // Not again within five minutes by this copy: no read of the rows.
    w.gets.length = 0;
    await keepBoardDrops(w.deps, [{ identifier: "ENG-1", stateType: "started", updatedAt: new Date(NOW).toISOString() }], true);
    expect(w.gets).toEqual([]);
    expect(ROWS_BOARD_MS).toBe(300_000);
  });
});
