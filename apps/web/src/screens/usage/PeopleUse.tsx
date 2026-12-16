import type { MouseEvent } from "react";
import { NOBODY_WHY, NOBODY_WORDS, costWords, shareWords, tokenWords, type PersonMoney, type PersonUse, type UsagePeople } from "@autopilot/core/screens";
import { Card } from "../../components/Card";
import { Swatch } from "../../components/Charts";
import { plural } from "../../lib/format";
import { PATHS } from "../../routes";
import { pct } from "./format";
import { StackedDays, WeekChart } from "./usage-charts";

/**
 * Usage per person (docs/design/README.md, "Each person's numbers"): whose a run is by the one
 * rule (core's whose.ts: its ticket's Linear assignee, else who sent it, else who created it,
 * else nobody). Everyone
 * (an admin's) has a table of people, each row opening that person's page, and the days stacked
 * by person; a person's page has their own figures and charts. Money by person is an admin's, and
 * a person's own: the server sends it to nobody else. Nobody is ranked: the people by login.
 */

/** The parts' colours, in order: six people, then the rest together; nobody's is grey. */
const KINDS = ["p0", "p1", "p2", "p3", "p4", "p5"] as const;
const HOW_WORDS = "Whose a run is: its ticket's Linear assignee, else who sent it, else who created it.";

const tokensShort = (n: number) => tokenWords(n).replace(/ tokens?$/, "");

/** A person's name in a row or a key: their name, else their login; nobody's in words. */
export const personName = (one: Pick<PersonUse, "id" | "login" | "name">): string =>
  one.id === null && one.login === null ? NOBODY_WORDS : (one.name ?? one.login ?? "Someone");

/** Claude Code's money in a cell: each way of paying apart, "at least" where some is missing; "–" with none. */
export function moneyText(money: PersonMoney | null): string {
  if (money === null) return "–";
  const least = money.missing > 0 ? "at least " : "";
  const parts = [
    ...(money.subscription !== null ? [`${least}${costWords(money.subscription)} at API prices`] : []),
    ...(money.tokens !== null ? [`${least}${costWords(money.tokens)} charged`] : []),
  ];
  return parts.length === 0 ? "–" : parts.join(" · ");
}

/** The share of the plan this week their runs used: "14% of the shared plan", "22% of their own plan". */
export function weekText(week: PersonUse["week"], own: "your" | "their"): string {
  if (week === null) return "–";
  return `${shareWords(week.share)} of ${week.own ? `${own} own plan` : "the shared plan"}`;
}

/** The series of a chart by person: each person a part, the seventh on together; nobody's grey, last. */
function seriesOf(people: readonly PersonUse[], value: (day: PersonUse["days"][number]) => number) {
  // Only those with runs in the period take a colour.
  const persons = people.filter((one) => (one.id !== null || one.login !== null) && one.runs > 0);
  const nobody = people.find((one) => one.id === null && one.login === null && one.runs > 0);
  const kept = persons.slice(0, KINDS.length - (persons.length > KINDS.length ? 1 : 0));
  const rest = persons.slice(kept.length);
  const series: { key: string; kind: string; name: string; values: number[] }[] = kept.map((one, i) => ({ key: String(one.id ?? one.login), kind: KINDS[i]!, name: personName(one), values: one.days.map(value) }));
  if (rest.length > 0) {
    series.push({ key: "rest", kind: KINDS[KINDS.length - 1]!, name: `${plural(rest.length, "other person", "other people")}`, values: rest[0]!.days.map((_, i) => rest.reduce((sum, one) => sum + value(one.days[i]!), 0)) });
  }
  if (nobody) series.push({ key: "nobody", kind: "nobody", name: NOBODY_WORDS, values: nobody.days.map(value) });
  return series;
}

/** The address of one person's page, and the press that opens it in place. */
function openPerson(id: number, pick: (shown: string) => void) {
  return {
    href: `${PATHS.usage}?view=${id}`,
    onClick: (event: MouseEvent<HTMLAnchorElement>) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      pick(String(id));
    },
  };
}

/** The day charts: tokens and Claude Code's figure, by day, stacked by person on Everyone. */
function DayCharts({ people, money, whose }: { people: readonly PersonUse[]; money: boolean; whose: string }) {
  const days = people[0]?.days.map((one) => one.day) ?? [];
  const tokens = seriesOf(people, (day) => day.tokens);
  const cost = seriesOf(people, (day) => day.cost ?? 0);
  const anyCost = cost.some((one) => one.values.some((value) => value > 0));
  return (
    <>
      {tokens.length > 1 && (
        <ul className="use-people__key" aria-label="Key">
          {tokens.map((one) => (
            <li key={one.key}>
              <Swatch kind={one.kind} />
              {one.name}
            </li>
          ))}
        </ul>
      )}
      <div className="use-people__charts">
        <div>
          <h4 className="use-sub">Claude Code tokens by day</h4>
          <StackedDays days={days} series={tokens} valueText={tokensShort} least={1_000} label={`Claude Code tokens by day, ${whose}`} />
        </div>
        {money && (
          <div>
            <h4 className="use-sub">Claude Code by day</h4>
            {anyCost ? (
              <StackedDays days={days} series={cost} valueText={(n) => (n === 0 ? "$0" : costWords(n))} least={0.5} label={`Claude Code's cost by day, ${whose}`} />
            ) : (
              <p className="caption">No cost was said in this period.</p>
            )}
          </div>
        )}
      </div>
    </>
  );
}

/**
 * An admin's Everyone: a row for each person in the team, by login, and one for what is nobody's:
 * runs, tokens, Claude Code's money (at API prices on a plan, charged on a key), Codex's estimate,
 * and the share of their plan this week. A person's name opens their page.
 */
export function PeopleCard({ people, pick }: { people: UsagePeople; pick: (shown: string) => void }) {
  const rows = people.people;
  const ran = rows.some((one) => one.runs > 0);
  return (
    <Card level={3} title="Each person" end={<span className="caption">Admins only · by login</span>}>
      <p className="caption">{HOW_WORDS} Pick a name to see their page.</p>
      {rows.length === 0 ? (
        <p className="caption">Nobody is in the team yet.</p>
      ) : (
        <div className="use-table-box">
          <table className="use-table use-table--people">
            <thead>
              <tr>
                <th scope="col">Person</th>
                <th scope="col">Runs</th>
                <th scope="col">Claude Code tokens</th>
                {people.money && <th scope="col">Claude Code</th>}
                {people.money && <th scope="col">Codex</th>}
                <th scope="col">Plan this week</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((one) => (
                <tr key={String(one.id ?? one.login ?? "nobody")}>
                  <th scope="row">
                    {one.id !== null ? (
                      <a className="text-link" {...openPerson(one.id, pick)}>
                        {personName(one)}
                      </a>
                    ) : (
                      personName(one)
                    )}
                    {one.id !== null && one.name !== null && one.login && <span className="caption"> · {one.login}</span>}
                    {one.id === null && one.login === null && <span className="caption"> · {NOBODY_WHY}</span>}
                  </th>
                  <td data-label="Runs">{one.runs}</td>
                  <td data-label="Claude Code tokens">{tokensShort(one.tokens)}</td>
                  {people.money && <td data-label="Claude Code">{moneyText(one.claude)}</td>}
                  {people.money && <td data-label="Codex">{one.codex === null || one.codex.costUsd === null ? "–" : `${one.codex.missing > 0 ? "at least " : ""}${costWords(one.codex.costUsd)}`}</td>}
                  <td data-label="Plan this week">{weekText(one.week, "their")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {ran && <DayCharts people={rows} money={people.money} whose="by person" />}
    </Card>
  );
}

/**
 * One person's page (their own, or the one an admin picked): their runs' figures in the period,
 * tokens and Claude Code's figure by day, and on a Claude plan this week's window as their runs
 * used it, with the pace when the plan is their own.
 */
export function PersonCard({ people, login, now }: { people: UsagePeople; login: string | null; now: number }) {
  const one = people.people[0];
  if (!one) return null;
  const theirs = login === null ? "Your" : `${login}'s`;
  const own = login === null ? "your" : "their";
  const week = people.week ?? null;
  return (
    <Card level={3} title={`${theirs} runs`} end={<span className="caption">{HOW_WORDS}</span>}>
      {one.runs === 0 && week === null ? (
        <p className="caption">{login === null ? "No runs of yours in this period." : `No runs of ${login}'s in this period.`}</p>
      ) : (
        <>
          <dl className="use-facts use-facts--three">
            <div>
              <dt className="caption">Runs</dt>
              <dd>{one.runs}</dd>
            </div>
            <div>
              <dt className="caption">Claude Code tokens</dt>
              <dd>{tokensShort(one.tokens)}</dd>
            </div>
            {people.money && (
              <div>
                <dt className="caption">Claude Code</dt>
                <dd className="use-people__money">{moneyText(one.claude)}</dd>
              </div>
            )}
          </dl>
          {people.money && one.codex !== null && one.codex.costUsd !== null && (
            <p className="caption">{`Codex on these runs: ${one.codex.missing > 0 ? "at least " : ""}${costWords(one.codex.costUsd)}, an estimate at list prices.`}</p>
          )}
          {one.runs > 0 && <DayCharts people={[one]} money={people.money} whose={own === "your" ? "your runs" : `${login}'s runs`} />}
          {week !== null && week.latest !== null && (
            <div>
              <h4 className="use-sub">
                This week <span className="caption">· {weekText(one.week, own)}</span>
              </h4>
              <WeekChart
                week={week}
                now={now}
                pace={one.week?.own === true}
                names={{ autopilot: `${theirs} runs`, outside: "Outside Autopilot", unclear: "Not told apart" }}
                legend={[{ kind: "autopilot", text: `${theirs} runs, from each run's first reading to its last` }]}
                label={`${theirs} runs' share of the weekly limit this week: ${pct(week.latest.share)}.`}
              />
            </div>
          )}
        </>
      )}
    </Card>
  );
}
