// @vitest-environment jsdom
/**
 * Insights: its place in the app, the page as the sample answers it, and Home's four numbers.
 */
import type { BallTicket, FlowStep, InsightsCost, Quality, QualityWeek } from "@autopilot/core/screens";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceProvider } from "../src/api/resource";
import { Columns } from "../src/components/Charts";
import { SignedInProvider } from "../src/api/signed-in";
import { PATHS, routeFor } from "../src/routes";
import { insights, type SampleQuery } from "../src/sample/insights";
import { Summary, changeWords, oldWords, pullsWords } from "../src/screens/home/Summary";
import { plainWaitingOf, scaleTop, totalsSentence } from "../src/screens/insights/Ball";
import { costParts, costPer, hoursText, moneyText, totalText } from "../src/screens/insights/format";
import { InsightsPage } from "../src/screens/insights/InsightsPage";
import { forgetTeam } from "../src/screens/mine";
import { Flow, PeopleCard, QualityCard, weekWords } from "../src/screens/insights/Sections";
import { SHOWN } from "../src/shell/destinations";
import { NOW, SESSION, resetBrowser, serve, signedIn } from "./support";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  resetBrowser();
});

async function settle() {
  for (let i = 0; i < 8; i++) await act(async () => {});
}

const QUERY: SampleQuery = { period: 30, mine: false, repo: null, model: null };
const plain = (text: string | null | undefined) => (text ?? "").replace(/ /g, " ");

function open(scenario: string | null, answers: Record<string, unknown> = {}) {
  signedIn();
  const calls = serve({
    "GET /api/insights?period=30": { status: 200, body: insights(scenario, QUERY, NOW) },
    "GET /api/insights?period=30&mine=1": { status: 200, body: insights(scenario, { ...QUERY, mine: true }, NOW) },
    "GET /api/insights?period=7": { status: 200, body: insights(scenario, { ...QUERY, period: 7 }, NOW) },
    ...answers,
  } as Parameters<typeof serve>[0]);
  render(
    <SignedInProvider value={SESSION}>
      <ResourceProvider>
        <InsightsPage params={{}} />
      </ResourceProvider>
    </SignedInProvider>,
  );
  return calls;
}

const rows = () => screen.getAllByRole("listitem").filter((item) => item.classList.contains("ball__row"));

describe("Insights in the app", () => {
  it("has its place in the sidebar, before Usage, and its address", () => {
    expect(routeFor("/insights")?.route.path).toBe(PATHS.insights);
    const keys = SHOWN.map((place) => place.key);
    expect(keys).toContain("insights");
    expect(keys.indexOf("insights")).toBe(keys.indexOf("usage") - 1);
  });
});

describe("the Insights page", () => {
  it("leads with the period, then who had the ball, with the team's waiting by person", async () => {
    open(null);
    await settle();
    const data = insights(null, QUERY, NOW);
    expect(screen.getByText("Shipped")).toBeTruthy();
    expect(screen.getByText(plain(totalsSentence(data.totals, plainWaitingOf(data.tickets))))).toBeTruthy();
    expect(screen.getByText("Whose turn the waiting was")).toBeTruthy();
    // Twelve bars at first, all of them on request.
    expect(rows()).toHaveLength(12);
    fireEvent.click(screen.getByRole("button", { name: `Show all ${data.tickets.length}` }));
    expect(rows()).toHaveLength(data.tickets.length);
    // A bar says what it was made of, in words.
    expect(rows().some((row) => /Waiting on a person/.test(row.getAttribute("aria-label") ?? ""))).toBe(true);
  });

  it("adds up on screen: the parts' hours over the bars are the bars' hours", async () => {
    open(null);
    await settle();
    const data = insights(null, QUERY, NOW);
    for (const [kind, hours] of Object.entries(data.totals.hours)) {
      const bars = data.tickets.flatMap((t) => t.stretches.filter((s) => s.kind === kind).map((s) => s.hours));
      expect(hours).toBeCloseTo(bars.reduce((sum, h) => sum + h, 0), 1);
    }
    const legend = document.querySelector(".ball__legend")!;
    expect(plain(legend.textContent)).toContain(`Claude working ${plain(totalText(data.totals.hours.claude))}`);
  });

  it("marks a ticket from before steps were recorded, and a person not recorded", async () => {
    open(null);
    await settle();
    expect(screen.getAllByText(/from before steps were recorded/).length).toBeGreaterThan(0);
    const turns = document.querySelector(".ball__turns")!;
    expect(within(turns as HTMLElement).getByText(/Not recorded/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Show as a table" }));
    const table = screen.getAllByRole("table")[0]!;
    expect(within(table).getAllByText("Not recorded").length).toBeGreaterThan(0);
    expect(within(table).getAllByText("Not yet").length).toBeGreaterThan(0);
    expect(within(table).getByText("Waiting on the usage limit")).toBeTruthy();
  });

  it("ends a dropped ticket's bar at its stretches, said \"dropped\" where one going says \"so far\"", async () => {
    open(null);
    await settle();
    const data = insights(null, QUERY, NOW);
    const gone = data.tickets.find((t) => t.dropped != null)!;
    fireEvent.click(screen.getByRole("button", { name: `Show all ${data.tickets.length}` }));
    const row = rows().find((item) => item.getAttribute("aria-label")?.startsWith(`${gone.key},`))!;
    expect(row.getAttribute("aria-label")).toMatch(/Dropped after/);
    expect(plain(row.querySelector(".ball__total")?.textContent)).toMatch(/, dropped$/);
    expect(row.querySelector(".ball__now")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show as a table" }));
    const line = within(screen.getAllByRole("table")[0]!).getByText(gone.key, { exact: false }).closest("tr")!;
    expect(within(line).getByText("Dropped")).toBeTruthy();
    expect(plain(line.textContent)).toMatch(/, dropped/);
  });

  it("says Claude Code's cost as the Usage page does, and leads there for what it shows", async () => {
    open(null);
    await settle();
    expect(screen.getByText("Claude Code at API prices")).toBeTruthy();
    expect(screen.getByText(/per shipped ticket · not charged/)).toBeTruthy();
    const usage = screen.getAllByRole("link", { name: "Usage" });
    expect(usage.length).toBeGreaterThanOrEqual(2);
    expect(usage.every((link) => link.getAttribute("href") === "/usage")).toBe(true);
  });

  it("names each model, one no longer offered by its own name, never by its id", async () => {
    open(null);
    await settle();
    const page = plain(document.body.textContent);
    expect(screen.getByRole("region", { name: "Opus 5.6 at max effort" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Sonnet 5.5 at high effort" })).toBeTruthy();
    expect(page).not.toMatch(/claude-(opus|sonnet|haiku)-/);
    const filter = screen.getByRole("combobox", { name: /model/i }) as HTMLSelectElement;
    expect([...filter.options].map((option) => option.textContent)).toEqual(["All models", "Opus 5.6", "Sonnet 5.5"]);
    expect([...filter.options].map((option) => option.value).slice(1)).toEqual(["claude-opus-5-6", "claude-sonnet-5-5"]);
  });

  it("gives an admin the person dropdown: Everyone has a row for each person, with their cost", async () => {
    forgetTeam();
    const calls = open(null, {
      "GET /api/insights?period=30": {
        status: 200,
        body: insights(null, { ...QUERY, mine: true, as: SESSION.login, money: true, shown: { view: "mine", canSwitch: true, login: SESSION.login } }, NOW),
      },
      "GET /api/insights?period=30&view=everyone": {
        status: 200,
        body: insights(null, { ...QUERY, money: true, people: true, shown: { view: "everyone", canSwitch: true, login: null } }, NOW),
      },
      "GET /api/people": {
        status: 200,
        body: { people: [{ id: 1, login: "sample-approver", name: "Sample Approver", role: "admin" }, { id: 2, login: "sample-dev", name: "Sample Dev", role: "member" }] },
      },
    });
    await settle();
    // Me: the admin's own, with their money; no table.
    expect(screen.queryByText("Each person")).toBeNull();
    expect(screen.getByText("Claude Code at API prices")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Whose tickets: Me" }));
    await settle();
    expect(within(screen.getByRole("listbox", { name: "Whose tickets" })).getAllByRole("option").map((option) => option.textContent)).toEqual(["Me", "Everyone", "Sample Devsample-dev"]);
    fireEvent.click(screen.getByRole("option", { name: "Everyone" }));
    await settle();
    expect(calls.some((call) => call.url === "/api/insights?period=30&view=everyone")).toBe(true);
    expect(window.location.search).toContain("view=everyone");
    const card = screen.getByText("Each person").closest("section") ?? document.body;
    const table = within(card as HTMLElement).getByRole("table");
    const people = within(table).getAllByRole("row").slice(1);
    expect(people.length).toBeGreaterThan(1);
    expect(people.every((row) => /\$\d/.test(row.textContent ?? ""))).toBe(true);
    expect(within(card as HTMLElement).getByText("Admins only · by login")).toBeTruthy();
  });

  it("gives an admin's table a row for what is nobody's, adding up to Everyone, and opens a person's page from their name", async () => {
    forgetTeam();
    const everyone = insights(null, { ...QUERY, money: true, people: true, shown: { view: "everyone", canSwitch: true, login: null } }, NOW);
    const calls = open(null, {
      "GET /api/insights?period=30": { status: 200, body: everyone },
      "GET /api/insights?period=30&view=everyone": { status: 200, body: everyone },
      "GET /api/insights?period=30&view=9100006": {
        status: 200,
        body: insights(null, { ...QUERY, mine: true, as: "sample-dev", money: true, shown: { view: "person", canSwitch: true, login: "sample-dev" } }, NOW),
      },
    });
    window.history.replaceState(null, "", "/insights?view=everyone");
    await settle();
    const card = (screen.getByText("Each person").closest("section") ?? document.body) as HTMLElement;
    expect(within(card).getByText("Whose a ticket is: its Linear assignee, else who sent it, else who created it.")).toBeTruthy();
    const people = within(within(card).getByRole("table")).getAllByRole("row").slice(1);
    expect(people.at(-1)!.textContent).toContain("Not anyone's · unassigned, nobody sent them, and their creator isn't in the team");
    // The rows are Everyone's tickets, each once.
    expect(everyone.people!.reduce((sum, row) => sum + row.shipped, 0)).toBe(everyone.headline.shipped);
    fireEvent.click(within(card).getByRole("link", { name: "Sample Dev" }));
    await settle();
    expect(calls.some((call) => call.url === "/api/insights?period=30&view=9100006")).toBe(true);
  });

  it("says a person an admin picked is not in the team, never showing the admin's own page in their place", async () => {
    forgetTeam();
    open(null, {
      "GET /api/insights?period=30": {
        status: 200,
        body: insights(null, { ...QUERY, mine: true, as: "", money: true, shown: { view: "person", canSwitch: true, login: null, notInTeam: true } }, NOW),
      },
    });
    await settle();
    expect(screen.getByText("This person is not in the team")).toBeTruthy();
    expect(screen.queryByText("Who had the ball")).toBeNull();
  });

  it("gives a member their own page: no dropdown, no table, no money", async () => {
    forgetTeam();
    open(null, {
      "GET /api/insights?period=30": {
        status: 200,
        body: insights(null, { ...QUERY, mine: true, as: "sample-dev", money: false, shown: { view: "mine", canSwitch: false, login: "sample-dev" } }, NOW),
      },
    });
    await settle();
    expect(screen.queryByRole("button", { name: /Whose tickets/ })).toBeNull();
    expect(screen.queryByText("Each person")).toBeNull();
    expect(screen.queryByText("Claude Code at API prices")).toBeNull();
    expect(screen.getAllByText(/Cost by person is for admins/).length).toBeGreaterThan(0);
  });

  it("gives each person their own row only, and says how often someone else merged", async () => {
    open(null);
    await settle();
    expect(screen.getByText("Your own row")).toBeTruthy();
    const people = screen.getAllByRole("table").at(-1)!;
    expect(within(people).getAllByRole("row")).toHaveLength(2);
    expect(screen.getByText(/of merges were made by someone other than the ticket's own person/)).toBeTruthy();
    expect(screen.getByText(/Merges where either person is not recorded are left out/)).toBeTruthy();
  });

  it("folds People to one line, and drops the person filter, for one person", async () => {
    open("solo");
    await settle();
    expect(screen.getByText(/Only you have tickets in Autopilot so far/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Whose tickets/ })).toBeNull();
    expect(screen.queryByText("Whose turn the waiting was")).toBeNull();
  });

  it("never says on a person's page what only everyone's tickets could tell", async () => {
    // A member's own page, in a team: their own row, never "only you" or "one person".
    const own = insights(null, { ...QUERY, mine: true, as: SESSION.login, shown: { view: "mine", canSwitch: false, login: SESSION.login } }, NOW);
    expect(own.senders).toBe(1);
    open(null, { "GET /api/insights?period=30": { status: 200, body: own } });
    await settle();
    expect(screen.getByText("Your own row")).toBeTruthy();
    expect(screen.queryByText(/tickets in Autopilot so far/)).toBeNull();
    expect(screen.queryByText(/runs went at once/)).toBeNull();
    cleanup();
    // An admin who is the team's only person: People in one line.
    const alone = insights("solo", { ...QUERY, mine: true, as: SESSION.login, money: true, shown: { view: "mine", canSwitch: true, login: SESSION.login, alone: true } }, NOW);
    open("solo", { "GET /api/insights?period=30": { status: 200, body: alone } });
    await settle();
    expect(screen.getByText(/Only you have tickets in Autopilot so far/)).toBeTruthy();
    expect(screen.queryByText("Your own row")).toBeNull();
  });

  it("says when nothing shipped in the period", async () => {
    open("none-shipped");
    await settle();
    expect(screen.getByText(/nothing shipped yet/)).toBeTruthy();
    expect(screen.getByText("the median, once one has shipped")).toBeTruthy();
  });

  it("says the tickets are nobody's, never \"you sent 0\", and money from a cost with gaps as \"at least\"", async () => {
    open("unrecorded");
    await settle();
    const people = screen.getByText(/These tickets are nobody's: none is assigned to someone in the team, who sent them was not recorded, and their creator isn't in the team\. You approved \d+ plans? and merged \d+\./);
    expect(people.textContent).not.toMatch(/you sent/);
    expect(screen.getByText(/^at least \$[\d.,]+ per shipped ticket · not charged$/)).toBeTruthy();
    expect(screen.getAllByText("Runs · shipped").length).toBeGreaterThan(0);
    expect(screen.queryByText("Sent · shipped")).toBeNull();
  });

  it("says One person has tickets when the one person is someone else", () => {
    const you = { login: "sample-approver", sent: 0, approved: 2, merged: 1, waitHours: null, waitingNow: [] };
    render(<PeopleCard you={you} team={false} senders={1} self="sample-approver" mergedByOther={{ other: 0, of: 0 }} shipped={3} />);
    expect(screen.getByText("One person has tickets in Autopilot so far. You approved 2 plans and merged 1.")).toBeTruthy();
    cleanup();
    render(<PeopleCard you={{ ...you, sent: 3 }} team={false} senders={1} self="sample-approver" mergedByOther={{ other: 0, of: 0 }} shipped={3} />);
    expect(screen.getByText("Only you have tickets in Autopilot so far: 3 of yours sent, 2 plans approved and 1 merged.")).toBeTruthy();
  });

  it("says there is nothing to add up before the first Send", async () => {
    open("empty");
    await settle();
    expect(screen.getByText("Nothing to add up yet")).toBeTruthy();
  });

  it("says the request failed, with nothing loaded before", async () => {
    open(null, { "GET /api/insights?period=30": { status: 502, body: { error: "The sample says the request failed." } } });
    await settle();
    expect(screen.getByText("The request failed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("asks again for the period picked, and keeps it in the address", async () => {
    const calls = open(null);
    await settle();
    fireEvent.click(screen.getByRole("radio", { name: "7 days" }));
    await settle();
    expect(calls.some((call) => call.url === "/api/insights?period=7")).toBe(true);
    expect(window.location.search).toContain("period=7");
  });
});

describe("the flow's Open and Ready", () => {
  const TODAY = "2026-03-02";
  const steps = (open: FlowStep["board"], ready: FlowStep["board"] = open): FlowStep[] => [
    { stage: "open", label: "Open", now: open?.count ?? 7, medianHours: null, ...(open ? { board: open } : {}) },
    { stage: "ready", label: "Ready", now: ready?.count ?? 2, medianHours: null, ...(ready ? { board: ready } : {}) },
    { stage: "sent", label: "Sent", now: 3, medianHours: 2 },
    { stage: "merged", label: "Merged", now: 5, medianHours: null },
  ];
  const step = (label: string) => {
    const item = screen.getAllByRole("listitem").find((one) => one.classList.contains("ins-flow__step") && one.firstElementChild?.textContent === label)!;
    return [plain(item.querySelector(".ins-flow__value")?.textContent), plain(item.lastElementChild?.textContent)];
  };

  it("says a count of today's line as before, on Everyone with no filter", () => {
    render(<Flow flow={steps({ count: 41, day: TODAY, cut: false })} stuck={[]} today={TODAY} />);
    expect(step("Open")).toEqual(["41", "–"]);
    expect(step("Sent")).toEqual(["3", "2 h median"]);
    expect(step("Merged")).toEqual(["5", "in the period"]);
  });

  it("says \"–\" and not counted, never a 0 as if counted", () => {
    render(<Flow flow={steps({ count: null, day: null, cut: true })} stuck={[]} today={TODAY} />);
    expect(step("Open")).toEqual(["–", "not counted"]);
    expect(step("Ready")).toEqual(["–", "not counted"]);
  });

  it("says the day of a count from an older line, and on a cut page that it is the whole team's", () => {
    render(<Flow flow={steps({ count: 41, day: "2026-02-27", cut: false }, { count: 12, day: TODAY, cut: true })} stuck={[]} today={TODAY} />);
    expect(step("Open")).toEqual(["41", "as of 27 Feb"]);
    expect(step("Ready")).toEqual(["12", "the whole team's"]);
    cleanup();
    render(<Flow flow={steps({ count: 41, day: "2026-02-27", cut: true })} stuck={[]} today={TODAY} />);
    expect(step("Open")).toEqual(["41", "the whole team's · as of 27 Feb"]);
  });

  it("says all tickets, not a team's, where the page is not a team's: one person on their own with a filter on", () => {
    render(<Flow flow={steps({ count: 41, day: TODAY, cut: true }, { count: 12, day: "2026-02-27", cut: true })} stuck={[]} today={TODAY} team={false} />);
    expect(step("Open")).toEqual(["41", "all tickets"]);
    expect(step("Ready")).toEqual(["12", "all tickets · as of 27 Feb"]);
  });

  it("reads an answer from before, with no word of where the count came from, as it did", () => {
    render(<Flow flow={steps(undefined)} stuck={[]} today={TODAY} />);
    expect(step("Open")).toEqual(["7", "–"]);
    expect(step("Ready")).toEqual(["2", "–"]);
  });
});

describe("Quality's weeks", () => {
  const quality = (weeks: QualityWeek[]): Quality => ({ weeks, rounds: [0, 0, 0, 0], testsCaught: 0, checksFixed: 0, checksFailed: 0, stops: [] });
  const readout = () => plain(document.querySelector(".chart-readout")?.textContent);
  const point = (index: number) => fireEvent.pointerEnter(document.querySelectorAll(".chart-hit")[index]!);

  it("says a part week's real days, and a whole week as the week of its Monday", () => {
    render(
      <QualityCard
        quality={quality([
          { week: "2026-11-09", from: "2026-11-14", to: "2026-11-15", reviewed: 2, firstTime: 1 },
          { week: "2026-11-16", from: "2026-11-16", to: "2026-11-22", reviewed: 4, firstTime: 3 },
          { week: "2026-12-14", from: "2026-12-14", to: "2026-12-14", reviewed: 0, firstTime: 0 },
        ])}
      />,
    );
    point(0);
    expect(readout()).toBe("14 Nov to 15 Nov: 1 of 2 approved first time");
    point(1);
    expect(readout()).toBe("Week of 16 Nov: 3 of 4 approved first time");
    point(2);
    expect(readout()).toBe("14 Dec: nothing reviewed");
    // Each column is named by its first day: none before the period.
    expect([...document.querySelectorAll(".chart-columns text.chart-tick")].map((one) => one.textContent).filter((text) => /[A-Z]/.test(text ?? ""))).toEqual(["14 Nov", "16 Nov", "14 Dec"]);
  });

  it("reads an answer from before, with no days, as the week of its Monday", () => {
    render(<QualityCard quality={quality([{ week: "2026-11-09", reviewed: 2, firstTime: 1 }])} />);
    point(0);
    expect(readout()).toBe("Week of 9 Nov: 1 of 2 approved first time");
    expect(weekWords({ week: "2026-11-09", from: "2026-11-09", to: "2026-11-15", reviewed: 0, firstTime: 0 })).toBe("Week of 9 Nov");
  });
});

describe("columns read by keyboard", () => {
  const readout = () => plain(document.querySelector(".chart-readout")?.textContent);
  const draw = () =>
    render(
      <Columns values={[50, null, 100]} top={100} ticks={[0, 100]} names={["a", "b", "c"]} tickText={(v) => `${v}%`} label={(i) => `Column ${i}`} readout="Point at one" summary="Three columns" />,
    );
  const on = (container: HTMLElement) => [...container.querySelectorAll(".chart-column")].map((one) => one.getAttribute("data-on") === "true");

  it("is one stop for Tab, whose arrows, Home and End move the readout, and leaving clears it", () => {
    const { container } = draw();
    const chart = screen.getByRole("img", { name: "Three columns" });
    expect([...container.querySelectorAll("[tabindex]")]).toEqual([chart]);
    expect(chart.getAttribute("tabindex")).toBe("0");
    fireEvent.focus(chart);
    expect(readout()).toBe("Column 0");
    expect(on(container)).toEqual([true, false]);
    fireEvent.keyDown(chart, { key: "ArrowRight" });
    expect(readout()).toBe("Column 1");
    fireEvent.keyDown(chart, { key: "ArrowRight" });
    fireEvent.keyDown(chart, { key: "ArrowRight" });
    expect(readout()).toBe("Column 2");
    expect(on(container)).toEqual([false, true]);
    fireEvent.keyDown(chart, { key: "Home" });
    fireEvent.keyDown(chart, { key: "ArrowLeft" });
    expect(readout()).toBe("Column 0");
    // The keys it answers do not scroll the page; others are left alone.
    expect(fireEvent.keyDown(chart, { key: "End" })).toBe(false);
    expect(readout()).toBe("Column 2");
    expect(fireEvent.keyDown(chart, { key: "a" })).toBe(true);
    fireEvent.keyDown(chart, { key: "Escape" });
    expect(readout()).toBe("Point at one");
    fireEvent.keyDown(chart, { key: "ArrowLeft" });
    expect(readout()).toBe("Column 2");
    fireEvent.blur(chart);
    expect(readout()).toBe("Point at one");
    // A screen reader is told the readout as it changes.
    expect(container.querySelector(".chart-readout")?.getAttribute("aria-live")).toBe("polite");
  });

  it("starts at the column pointed at, when there is one", () => {
    draw();
    fireEvent.pointerEnter(document.querySelectorAll(".chart-hit")[2]!);
    fireEvent.focus(screen.getByRole("img", { name: "Three columns" }));
    expect(readout()).toBe("Column 2");
  });

  it("gives Quality's weekly chart one stop, reading a week's numbers", () => {
    render(
      <QualityCard
        quality={{
          weeks: [
            { week: "2026-11-09", from: "2026-11-14", to: "2026-11-15", reviewed: 2, firstTime: 1 },
            { week: "2026-11-16", from: "2026-11-16", to: "2026-11-22", reviewed: 4, firstTime: 3 },
          ],
          rounds: [0, 0, 0, 0],
          testsCaught: 0,
          checksFixed: 0,
          checksFailed: 0,
          stops: [],
        }}
      />,
    );
    const chart = screen.getByRole("img", { name: /^Share Codex approved first time/ });
    fireEvent.focus(chart);
    fireEvent.keyDown(chart, { key: "End" });
    expect(readout()).toBe("Week of 16 Nov: 3 of 4 approved first time");
  });
});

describe("Insights' words and scale", () => {
  it("says hours plainly", () => {
    expect(plain(hoursText(0.4))).toBe("24 m");
    expect(plain(hoursText(6.46))).toBe("6.5 h");
    expect(plain(hoursText(31.2))).toBe("31 h");
    expect(plain(hoursText(52))).toBe("2 d 4 h");
    expect(plain(totalText(412.4))).toBe("412 h");
    expect(moneyText(412.4)).toBe("$412");
    expect(moneyText(8.5)).toBe("$8.50");
  });

  it("never adds a subscription's figure to a charge", () => {
    const both: InsightsCost = { subscription: 120, tokens: 30, missing: 0 };
    expect(costParts(both).map((part) => part.value)).toEqual(["$120", "$30.00"]);
    expect(costPer(both, 10)).toBeNull();
    expect(costPer({ subscription: 120, tokens: null, missing: 0 }, 10)).toBe("$12.00");
    expect(costPer({ subscription: 120, tokens: null, missing: 1 }, 10)).toBe("at least $12.00");
    expect(costPer(null, 10)).toBeNull();
    expect(costParts({ subscription: 50, tokens: null, missing: 2 })[0]?.value).toBe("at least $50.00");
  });

  it("says the totals, plain bars' work and nobody's-turn waits included", () => {
    const hours = { claude: 10, codex: 2, checks: 1, person: 20, limit: 0, working: 3, waiting: 4 };
    expect(plain(totalsSentence({ hours, byPerson: [] }, 3))).toBe(
      "Autopilot worked 15 h, waited on people 20 h, on checks 1 h, 1 h with nobody's turn, and 3 h of waiting from before steps were recorded.",
    );
    expect(plain(totalsSentence({ hours, byPerson: [] }))).toBe("Autopilot worked 15 h, waited on people 20 h, on checks 1 h and 4 h with nobody's turn.");
  });

  it("says the waits on the limit and the most runs at once as two facts, and says less of a second plan", async () => {
    open(null);
    await settle();
    const data = insights(null, QUERY, NOW);
    expect(screen.getByText(/Runs waited .* on the limit, most of it around/)).toBeTruthy();
    expect(screen.getByText(new RegExp(`At most ${data.limit.busiest} runs went at once in the period`))).toBeTruthy();
    expect(screen.getByText(/would shorten these waits/)).toBeTruthy();
  });

  it("holds most bars, and lets a few long ones run off the end", () => {
    const bar = (hours: number): BallTicket => ({
      key: "ENG-1",
      title: "",
      repo: "example-org/web",
      sender: "a",
      merged: { at: "", by: null },
      sentAt: "",
      model: "",
      steps: true,
      stretches: [{ kind: "claude", from: 0, hours }],
    });
    expect(scaleTop([bar(5), bar(9), bar(11)])).toBe(12);
    expect(scaleTop([...Array.from({ length: 19 }, () => bar(10)), bar(300)])).toBe(12);
    expect(scaleTop([])).toBe(24);
  });
});

describe("Home's four numbers", () => {
  const numbers = { openTickets: 25, more: false, ready: 2, openPulls: 7, merged30: 23 };
  const now = Date.parse("2026-12-13T12:00:00Z");

  it("each lead where they are looked into, and say nothing more before a week is kept", () => {
    const { container } = render(<Summary summary={numbers} shippedWeek={4} now={now} />);
    expect(container.querySelector(".summary__note")).toBeNull();
    const hrefs = [...container.querySelectorAll("a")].map((link) => link.getAttribute("href"));
    expect(hrefs).toEqual(["/development?tab=tickets", "/development?tab=tickets", "/development?tab=pulls", "/insights"]);
  });

  it("say the change since last week where the earlier figure is kept, and what the open pull requests are", () => {
    render(
      <Summary
        summary={numbers}
        shippedWeek={4}
        now={now}
        weekAgo={{ openTickets: 22, ready: 4, openPulls: null, shippedWeek: 4 }}
        pulls={{ drafts: 2, oldestAt: "2026-09-10T00:00:00Z" }}
      />,
    );
    expect(screen.getByText("3 more than last week")).toBeTruthy();
    expect(screen.getByText("2 fewer than last week")).toBeTruthy();
    expect(screen.getByText("the same as last week")).toBeTruthy();
    expect(screen.getByText("2 drafts · oldest 3 months")).toBeTruthy();
  });

  it("give Open PRs one line: the drafts when known, the change since last week only when not", () => {
    const weekAgo = { openTickets: 25, ready: 2, openPulls: 4, shippedWeek: 4 };
    const { container, rerender } = render(
      <Summary summary={numbers} shippedWeek={4} now={now} weekAgo={weekAgo} pulls={{ drafts: 2, oldestAt: "2026-09-10T00:00:00Z" }} />,
    );
    const pullsTile = () => [...container.querySelectorAll(".summary__tile")][2]!;
    expect([...pullsTile().querySelectorAll(".summary__note")].map((note) => note.textContent)).toEqual(["2 drafts · oldest 3 months"]);
    rerender(<Summary summary={numbers} shippedWeek={4} now={now} weekAgo={weekAgo} pulls={null} />);
    expect([...pullsTile().querySelectorAll(".summary__note")].map((note) => note.textContent)).toEqual(["3 more than last week"]);
  });

  it("word changes and ages plainly", () => {
    expect(changeWords(5, null)).toBeNull();
    expect(changeWords(null, 5)).toBeNull();
    expect(changeWords(6, 5)).toBe("1 more than last week");
    expect(oldWords("2026-12-13T07:00:00Z", now)).toBe("5 hours");
    expect(oldWords("2026-11-24T12:00:00Z", now)).toBe("19 days");
    expect(pullsWords({ drafts: 0, oldestAt: null }, now)).toBe("no drafts");
    expect(pullsWords({ drafts: 1, oldestAt: "2026-12-12T12:00:00Z" }, now)).toBe("1 draft · oldest 1 day");
  });
});
