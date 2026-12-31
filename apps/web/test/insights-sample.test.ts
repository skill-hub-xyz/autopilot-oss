/**
 * Insights' made-up answer: every total on the page is the sum of the bars under it, what is not
 * recorded is said so, and every case the owner is shown holds together.
 */
import { BALL_KINDS, readInsights } from "@autopilot/core/screens";
import { describe, expect, it } from "vitest";
import { SELF, insights, type SampleQuery } from "../src/sample/insights";

const NOW = Date.parse("2026-12-11T15:20:00Z");
const ALL: SampleQuery = { period: 30, mine: false, repo: null, model: null };
const CASES = [null, "solo", "first-week", "none-shipped", "tokens"] as const;

const end = (stretches: readonly { from: number; hours: number }[]) => stretches.reduce((most, s) => Math.max(most, s.from + s.hours), 0);
const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

describe("the sample's Insights answer", () => {
  it.each(CASES)("is an answer the page reads (%s)", (scenario) => {
    expect(readInsights(JSON.parse(JSON.stringify(insights(scenario, ALL, NOW))))).not.toBeNull();
  });

  it.each(CASES)("adds the bars up to the totals, and the waits by person to the waits on people (%s)", (scenario) => {
    const data = insights(scenario, ALL, NOW);
    expect(data.tickets.length).toBeGreaterThan(0);
    for (const kind of BALL_KINDS) {
      const bars = data.tickets.flatMap((t) => t.stretches.filter((s) => s.kind === kind).map((s) => s.hours));
      expect(data.totals.hours[kind]).toBeCloseTo(sum(bars), 1);
    }
    expect(sum(data.totals.byPerson.map((p) => p.hours))).toBeCloseTo(data.totals.hours.person, 1);
  });

  it.each(CASES)("draws each bar from Send, its parts one after another, none after now (%s)", (scenario) => {
    const data = insights(scenario, ALL, NOW);
    for (const ticket of data.tickets) {
      let at = 0;
      for (const stretch of ticket.stretches) {
        expect(stretch.from).toBeCloseTo(at, 1);
        expect(stretch.hours).toBeGreaterThan(0);
        if (stretch.kind === "person") expect(stretch.turn).toBeTruthy();
        at = stretch.from + stretch.hours;
      }
      expect(Date.parse(ticket.sentAt)).toBeLessThanOrEqual(NOW);
      expect(Date.parse(ticket.sentAt) + end(ticket.stretches) * 3_600_000).toBeLessThanOrEqual(NOW + 3_600_000);
      expect(ticket.key).toMatch(/^ENG-\d+$/);
      expect(ticket.repo).toMatch(/^example-org\/(backend|mobile|web)$/);
      // A plain bar is working and waiting only; a bar with steps never has "working".
      const kinds = new Set(ticket.stretches.map((s) => s.kind));
      if (ticket.steps) expect(kinds.has("working")).toBe(false);
      else expect([...kinds].every((kind) => kind === "working" || kind === "waiting")).toBe(true);
    }
  });

  it("has plain bars, and senders and mergers not recorded, as old records do", () => {
    const data = insights(null, ALL, NOW);
    expect(data.tickets.some((t) => !t.steps)).toBe(true);
    expect(data.tickets.some((t) => t.sender === null)).toBe(true);
    expect(data.tickets.some((t) => t.merged !== null && t.merged.by === null)).toBe(true);
    // Not merged yet is not "merged by someone not recorded".
    expect(data.tickets.some((t) => t.merged === null)).toBe(true);
    expect(data.totals.byPerson.some((p) => p.who === null)).toBe(true);
    // Merges by someone other than the sender count only those where both are recorded.
    const known = data.tickets.filter((t) => t.merged !== null && Date.parse(t.merged.at) >= Date.parse(`${data.from}T00:00:00Z`) && t.sender !== null && t.merged.by !== null);
    expect(data.mergedByOther.of).toBeLessThan(data.headline.shipped);
    expect(data.mergedByOther.of).toBeLessThanOrEqual(known.length + 1);
  });

  it("has one dropped ticket in a team: its bar ends at the drop, and it sits nowhere", () => {
    const data = insights(null, ALL, NOW);
    const dropped = data.tickets.filter((t) => t.dropped != null);
    expect(dropped).toHaveLength(1);
    const [gone] = dropped;
    expect(gone!.merged).toBeNull();
    expect(Date.parse(gone!.sentAt) + end(gone!.stretches) * 3_600_000).toBeCloseTo(Date.parse(gone!.dropped!.at), -4);
    expect(data.stuck.map((s) => s.key)).not.toContain(gone!.key);
    expect(data.you?.waitingNow ?? []).not.toContain(gone!.key);
    expect(insights("solo", ALL, NOW).tickets.some((t) => t.dropped != null)).toBe(false);
  });

  it("has every kind of hour, every reason a run stopped and a turn to send again, over 90 days", () => {
    const data = insights(null, { ...ALL, period: 90 }, NOW);
    const stretches = data.tickets.flatMap((t) => (t.steps ? t.stretches : []));
    expect(stretches.some((s) => s.kind === "waiting")).toBe(true);
    expect(stretches.some((s) => s.turn === "again")).toBe(true);
    const reasons = data.quality.stops.map((row) => row.reason);
    expect(reasons).toEqual(expect.arrayContaining(["question", "limit", "other", "checks"]));
    // The most runs at once is not known for days filled from the past.
    expect(data.limit.busiest).toBeNull();
    expect(insights(null, ALL, NOW).limit.busiest).toBeGreaterThan(1);
  });

  it("counts what shipped, and what of it was hands-off and approved first time", () => {
    const data = insights(null, ALL, NOW);
    const h = data.headline;
    const from = Date.parse(`${data.from}T00:00:00Z`) - 86_400_000;
    expect(h.shipped).toBe(data.tickets.filter((t) => t.merged !== null && Date.parse(t.merged.at) >= from).length);
    expect(h.handsOff).toBeLessThanOrEqual(h.shipped);
    expect(h.firstTime).toBeLessThanOrEqual(h.reviewed);
    expect(sum(data.quality.weeks.map((w) => w.reviewed))).toBe(h.reviewed);
    expect(sum(data.quality.rounds)).toBe(h.reviewed);
    expect(sum(data.models.map((m) => m.shipped))).toBe(h.shipped);
    expect(sum(data.repoCost.map((r) => r.cost?.subscription ?? 0))).toBeCloseTo(h.cost!.subscription!, 0);
    expect(data.limit.hours).toBeCloseTo(data.totals.hours.limit, 0);
  });

  it("keeps a subscription's cost and a charge apart", () => {
    const sub = insights(null, ALL, NOW).headline.cost!;
    expect(sub.subscription).toBeGreaterThan(0);
    expect(sub.tokens).toBeNull();
    const tokens = insights("tokens", ALL, NOW);
    expect(tokens.headline.cost!.subscription).toBeNull();
    expect(tokens.headline.cost!.tokens).toBeGreaterThan(0);
    // Paid by the token, the plan's limit does not apply.
    expect(tokens.limit.hours).toBe(0);
  });

  it("shows no money for Mine, and only the tickets the signed-in person sent", () => {
    const mine = insights(null, { ...ALL, mine: true }, NOW);
    expect(mine.tickets.length).toBeGreaterThan(0);
    expect(mine.tickets.every((t) => t.sender === SELF)).toBe(true);
    expect(mine.headline.cost).toBeNull();
    expect(mine.models.every((m) => m.cost === null)).toBe(true);
    expect(mine.repoCost.every((r) => r.cost === null)).toBe(true);
    // Its choices and whose tickets there are: theirs alone; the most runs at once is Everyone's.
    expect(mine.senders).toBe(1);
    expect(mine.limit.busiest).toBeNull();
    expect(insights(null, { ...ALL, mine: true, as: "nobody-here" }, NOW)).toMatchObject({ senders: 0, repos: [], modelNames: [] });
  });

  it("is a team of five, with the signed-in person's own row and pull requests that waited days", () => {
    const data = insights(null, ALL, NOW);
    expect(data.senders).toBe(5);
    expect(data.you?.login).toBe(SELF);
    expect(data.flow.find((s) => s.stage === "pull")?.now).toBeGreaterThan(0);
    expect(data.stuck.some((s) => s.days >= 2 && s.who !== null)).toBe(true);
  });

  it("is one person in the solo case, and the first week has nothing before it", () => {
    expect(insights("solo", ALL, NOW).senders).toBe(1);
    const first = insights("first-week", ALL, NOW);
    expect(first.firstSendAt).not.toBeNull();
    expect(Date.parse(first.firstSendAt!)).toBeGreaterThan(Date.parse(`${first.from}T00:00:00Z`));
    expect(first.headline.shippedBefore).toBe(0);
  });

  it("has a period with nothing shipped, and nothing at all in the empty case", () => {
    const none = insights("none-shipped", ALL, NOW);
    expect(none.headline.shipped).toBe(0);
    expect(none.headline.medianHours).toBeNull();
    expect(none.tickets.length).toBeGreaterThan(0);
    const empty = insights("empty", ALL, NOW);
    expect(empty.tickets).toEqual([]);
    expect(empty.firstSendAt).toBeNull();
  });

  it("has the flow's Open and Ready counted today, not counted, from an older line, and on a cut page", () => {
    const open = (scenario: string | null, query: Partial<SampleQuery> = {}) => insights(scenario, { ...ALL, ...query }, NOW).flow.find((step) => step.stage === "open")!;
    expect(open(null)).toMatchObject({ now: 41, medianHours: null, board: { count: 41, day: "2026-12-11", cut: false } });
    expect(open("not-counted")).toMatchObject({ now: 0, board: { count: null, day: null } });
    expect(open("old-count").board).toEqual({ count: 41, day: "2026-12-08", cut: false });
    for (const query of [{ mine: true }, { repo: "example-org/web" }, { model: "claude-sonnet-5-5" }]) expect(open(null, query).board?.cut).toBe(true);
    // The other steps are counted from the tickets, as before.
    expect(insights(null, ALL, NOW).flow.filter((step) => step.board !== undefined).map((step) => step.stage)).toEqual(["open", "ready"]);
  });

  it("has Quality's weeks from Monday, a part week at each end saying its real days", () => {
    // NOW is a Friday: the 30 days start on a Wednesday.
    const weeks = insights(null, ALL, NOW).quality.weeks;
    expect(weeks[0]).toMatchObject({ week: "2026-11-09", from: "2026-11-11", to: "2026-11-15" });
    expect(weeks[1]).toMatchObject({ week: "2026-11-16", from: "2026-11-16", to: "2026-11-22" });
    expect(weeks.at(-1)).toMatchObject({ week: "2026-12-07", from: "2026-12-07", to: "2026-12-11" });
  });

  it("cuts everything by a repository and a model, and by the period", () => {
    const web = insights(null, { ...ALL, repo: "example-org/web" }, NOW);
    expect(web.tickets.every((t) => t.repo === "example-org/web")).toBe(true);
    const sonnet = insights(null, { ...ALL, model: "claude-sonnet-5-5" }, NOW);
    expect(sonnet.tickets.every((t) => t.model === "claude-sonnet-5-5")).toBe(true);
    expect(insights(null, { ...ALL, period: 90 }, NOW).tickets.length).toBeGreaterThan(insights(null, { ...ALL, period: 7 }, NOW).tickets.length);
  });
});
