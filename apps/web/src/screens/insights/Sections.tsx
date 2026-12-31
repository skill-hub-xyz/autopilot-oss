import {
  NOBODY_WHY,
  NOBODY_WORDS,
  type FlowStep,
  type InsightsCost,
  type InsightsData,
  type ModelRow,
  type PeopleRow,
  type PersonRow,
  type Quality,
  type QualityWeek,
  type RepoCost,
  type Stuck,
} from "@autopilot/core/screens";
import { Avatar } from "../../components/Avatar";
import { Card } from "../../components/Card";
import { Columns, Meterline } from "../../components/Charts";
import { useModelName } from "../../lib/models";
import { Link } from "../../lib/router";
import { PATHS } from "../../routes";
import { hourText } from "../usage/format";
import { changeText, costParts, costPer, dayText, hoursText, repoName, shareText } from "./format";

/** The period in one line: five numbers, each with what it is measured against. */
export function Headline({ data }: { data: InsightsData }) {
  const { headline: h, period } = data;
  // A period that starts before the first Send has nothing before it to be measured against.
  const young = data.firstSendAt !== null && Date.parse(data.firstSendAt) > Date.parse(`${data.from}T00:00:00Z`);
  const days = data.firstSendAt === null ? 0 : Math.max(1, Math.round((Date.parse(data.generatedAt) - Date.parse(data.firstSendAt)) / 86_400_000));
  const firstWords = `since the first Send, ${days} ${days === 1 ? "day" : "days"} ago`;
  const tiles: { label: string; value: string; note: React.ReactNode }[] = [
    {
      label: "Shipped",
      value: String(h.shipped),
      note: young ? firstWords : changeText(h.shipped, h.shippedBefore, period),
    },
    {
      label: "Send to merged",
      value: hoursText(h.medianHours),
      note:
        h.medianHours === null
          ? "the median, once one has shipped"
          : h.medianHoursBefore === null || young
            ? "median"
            : `median · ${h.medianHours <= h.medianHoursBefore ? "faster" : "slower"} than ${hoursText(h.medianHoursBefore)} before`,
    },
    {
      label: "Shipped hands-off",
      value: shareText(h.handsOff, h.shipped),
      note: h.shipped === 0 ? "no question, no plan sent back: once one has shipped" : `${h.handsOff} of ${h.shipped}: no question, no plan sent back`,
    },
    {
      label: "Codex approved first time",
      value: shareText(h.firstTime, h.reviewed),
      note: h.reviewed === 0 ? "none reviewed in the period" : `${h.firstTime} of ${h.reviewed} reviewed`,
    },
    costTile(h.cost, h.shipped),
  ];
  return (
    <dl className="ins-headline" aria-label="The period in numbers">
      {tiles.map((tile) => (
        <div key={tile.label} className="ins-headline__tile">
          <dt className="caption">{tile.label}</dt>
          <dd className="ins-headline__value">{tile.value}</dd>
          <dd className="ins-headline__note caption">{tile.note}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Where cost is not shown, on a member's own page: one quiet line, leading to Usage. */
export function CostForEveryone() {
  return (
    <>
      Cost by person is for admins. Your own plan is on <Link href={PATHS.usage}>Usage</Link>.
    </>
  );
}

/**
 * The headline's cost: Claude Code's, as the Usage page says it for each way of paying, and per
 * shipped ticket when it was paid one way. A subscription's figure and a charge are never added.
 */
function costTile(cost: InsightsCost | null, shipped: number): { label: string; value: string; note: React.ReactNode } {
  if (cost === null) return { label: "Cost", value: "–", note: <CostForEveryone /> };
  const parts = costParts(cost);
  const per = costPer(cost, shipped);
  const perWords = per === null ? (shipped === 0 ? "nothing shipped yet" : null) : `${per} per shipped ticket`;
  const [first, second] = parts;
  if (!first) return { label: "Claude Code at API prices", value: "–", note: "no run said what it cost" };
  if (second) return { label: "Claude Code at API prices", value: first.value, note: `not charged · and ${second.value} paid by the token` };
  return first.paid === "subscription"
    ? { label: "Claude Code at API prices", value: first.value, note: [perWords, "not charged"].filter(Boolean).join(" · ") }
    : { label: "Claude Code cost", value: first.value, note: [perWords, "an estimate"].filter(Boolean).join(" · ") };
}

/**
 * The line under a step's number: its median, or, for Open and Ready (Home's count of the team's
 * board), what the count is: not counted, the whole team's on a cut page ("all tickets" where the
 * page is not a team's: one person on their own, with a filter on), and its day when that is not
 * today's. An answer from before says none of it: the median line, as it did.
 */
function flowCaption(step: FlowStep, today: string, team: boolean): string {
  if (step.stage === "merged") return "in the period";
  const board = step.board;
  if (board?.count === null) return "not counted";
  // "as of 19 Dec" never parts at the end of a line.
  const asOf = board?.day != null && board.day !== today ? `as of ${dayText(board.day)}`.replace(/ /g, " ") : null;
  const said = board ? [board.cut ? (team ? "the whole team's" : "all tickets") : null, asOf].filter(Boolean) : [];
  if (said.length > 0) return said.join(" · ");
  return step.medianHours === null ? "–" : `${hoursText(step.medianHours)} median`;
}

/**
 * Flow: where tickets stand now, how long each step takes, and what has sat too long. `today`: the
 * answer's last day. `team`: whether the page reads as a team's (InsightsPage), for the words
 * under Open and Ready.
 */
export function Flow({ flow, stuck, today, team = true }: { flow: readonly FlowStep[]; stuck: readonly Stuck[]; today: string; team?: boolean }) {
  return (
    <Card title="Flow" end={<span className="caption">In each step now · the median time a ticket spends in it</span>}>
      <ol className="ins-flow">
        {flow.map((step) => (
          <li key={step.stage} className="ins-flow__step">
            <span className="caption">{step.label}</span>
            <strong className="ins-flow__value">{step.board?.count === null ? "–" : step.now}</strong>
            <span className="caption">{flowCaption(step, today, team)}</span>
          </li>
        ))}
      </ol>
      <div className="ins-stuck">
        <h3 className="ins-sub">
          Sat too long <span className="caption">· how long each has been in the step it is in now</span>
        </h3>
        {stuck.length === 0 ? (
          <p className="caption">Nothing has sat in one step for more than a day.</p>
        ) : (
          <ul className="ins-stuck__list">
            {stuck.map((item) => (
              <li key={item.key} className="ins-stuck__row">
                <span className="ins-stuck__ticket">
                  <strong>{item.key}</strong> <span className="ins-stuck__title">{item.title}</span>
                </span>
                <span className="ins-stuck__why">{item.why}</span>
                <span className="ins-stuck__who">
                  {item.who === null ? (
                    <span className="caption">Nobody's turn</span>
                  ) : (
                    <>
                      <Avatar name={item.who} size="small" />
                      {item.who}
                    </>
                  )}
                </span>
                <span className="ins-stuck__days">{hoursText(item.days * 24)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

const ROUND_NAMES = ["None", "1 round", "2 rounds", "3 or more"];

/**
 * The days a week of Quality covers, as its readout says them: "Week of 16 Nov" for a whole week;
 * a part week (the period starts or today falls inside it) by its real days, "14 Nov to 15 Nov",
 * or one day, "14 Dec". An answer from before says only the Monday: "Week of …", as it did.
 */
export function weekWords(week: QualityWeek): string {
  const { from, to } = week;
  const sunday = new Date(Date.parse(`${week.week}T00:00:00Z`) + 6 * 86_400_000).toISOString().slice(0, 10);
  if (from === undefined || to === undefined || (from === week.week && to === sunday)) return `Week of ${dayText(week.week)}`;
  return from === to ? dayText(from) : `${dayText(from)} to ${dayText(to)}`;
}

/** Quality: Codex's first-time approvals by week, rounds of fixes, failures caught, and where runs stopped. */
export function QualityCard({ quality }: { quality: Quality }) {
  const shares = quality.weeks.map((week) => (week.reviewed === 0 ? null : Math.round((week.firstTime / week.reviewed) * 100)));
  const last = quality.weeks.length - 1;
  const mostRounds = Math.max(1, ...quality.rounds);
  const mostStops = Math.max(1, ...quality.stops.map((stop) => stop.count));
  return (
    <Card title="Quality">
      <div className="ins-quality">
        <div className="ins-quality__chart">
          <h3 className="ins-sub">Codex approved first time, by week</h3>
          <Columns
            values={shares}
            top={100}
            ticks={[0, 50, 100]}
            names={quality.weeks.map((week) => dayText(week.from ?? week.week))}
            every={quality.weeks.length > 6 ? 3 : 1}
            tickText={(value) => `${value}%`}
            marked={last >= 0 ? [last] : []}
            readout="Point at a week to read it"
            label={(index) => {
              const week = quality.weeks[index];
              if (!week) return "";
              return week.reviewed === 0
                ? `${weekWords(week)}: nothing reviewed`
                : `${weekWords(week)}: ${week.firstTime} of ${week.reviewed} approved first time`;
            }}
            summary={`Share Codex approved first time, week by week: ${shares.map((s) => (s === null ? "none reviewed" : `${s}%`)).join(", ")}.`}
          />
        </div>
        <div className="ins-quality__facts">
          <h3 className="ins-sub">Rounds of fixes after Codex's first review</h3>
          <ul className="ins-ranked">
            {quality.rounds.map((count, index) => (
              <li key={index}>
                <span>{ROUND_NAMES[index]}</span>
                <Meterline value={count} most={mostRounds} />
                <strong>{count}</strong>
              </li>
            ))}
          </ul>
          <dl className="ins-facts">
            <div>
              <dt className="caption">Test failures caught before the pull request</dt>
              <dd>{quality.testsCaught}</dd>
            </div>
            <div>
              <dt className="caption">Check failures fixed by Autopilot</dt>
              <dd>
                {quality.checksFixed} <span className="caption">of {quality.checksFailed}</span>
              </dd>
            </div>
          </dl>
        </div>
      </div>
      <div>
        <h3 className="ins-sub">Where runs stopped, and why</h3>
        {quality.stops.length === 0 ? (
          <p className="caption">No run stopped in this period.</p>
        ) : (
          <ul className="ins-ranked ins-ranked--stops">
            {quality.stops.map((stop) => (
              <li key={stop.reason}>
                <span>{stop.label}</span>
                <Meterline value={stop.count} most={mostStops} />
                <strong>{stop.count}</strong>
                <span className="ins-ranked__tickets caption">
                  {stop.tickets.slice(0, 4).join(", ")}
                  {stop.tickets.length > 4 ? ` and ${stop.tickets.length - 4} more` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}

/** How the models' costs were paid, said once over the card, as the Usage page says it. */
function paidWords(costs: readonly (InsightsCost | null)[]): string | null {
  const sub = costs.some((cost) => cost?.subscription != null);
  const tokens = costs.some((cost) => cost?.tokens != null);
  if (sub && tokens) return "Claude Code at API prices · on a subscription and by the token, never added";
  if (sub) return "Claude Code at API prices · on a subscription, nothing is charged";
  if (tokens) return "Claude Code paid by the token · an estimate";
  return null;
}

/**
 * Models side by side: what each model and effort costs per shipped ticket and how often Codex
 * approves its work first time, and per shipped ticket by repository. Cost by company and model
 * is the Usage page's: this card leads there. With Mine, no cost is shown (none by person).
 */
export function CostCard({ models, repoCost }: { models: readonly ModelRow[]; repoCost: readonly RepoCost[] }) {
  const modelName = useModelName();
  const mine = models.every((row) => row.cost === null) && repoCost.every((row) => row.cost === null);
  const perShipped = (row: { cost: InsightsCost | null; shipped: number }) => costPer(row.cost, row.shipped);
  const perValue = (row: { cost: InsightsCost | null; shipped: number }) => {
    const one = row.cost === null ? null : (row.cost.subscription ?? row.cost.tokens);
    return one === null || row.shipped === 0 ? 0 : one / row.shipped;
  };
  const mostRepo = Math.max(1e-9, ...repoCost.map(perValue));
  const [a, b] = models;
  const pa = a ? perShipped(a) : null;
  const pb = b ? perShipped(b) : null;
  const paid = paidWords([...models.map((row) => row.cost), ...repoCost.map((row) => row.cost)]);
  return (
    <Card title="Cost and models" end={paid === null ? undefined : <span className="caption">{paid}</span>}>
      {models.length === 0 ? (
        <p className="caption">No run in this period.</p>
      ) : (
        <div className="ins-models">
          {models.map((row) => (
            <section key={`${row.model}-${row.effort}`} className="ins-model" aria-label={`${modelName(row.model)} at ${row.effort} effort`}>
              <h3 className="ins-sub">
                {modelName(row.model)} <span className="caption">· {row.effort} effort</span>
              </h3>
              <dl className="ins-facts ins-facts--grid">
                {!mine && (
                  <div>
                    <dt className="caption">Per shipped ticket</dt>
                    <dd>{perShipped(row) ?? "–"}</dd>
                  </div>
                )}
                <div>
                  <dt className="caption">Approved first time</dt>
                  <dd>{shareText(row.firstTime, row.reviewed)}</dd>
                </div>
                <div>
                  <dt className="caption">Claude's work per ticket</dt>
                  <dd>{hoursText(row.workHours)}</dd>
                </div>
                <div>
                  <dt className="caption">Runs · shipped</dt>
                  <dd>
                    {row.runs} · {row.shipped}
                  </dd>
                </div>
              </dl>
            </section>
          ))}
        </div>
      )}
      {a && b && ((pa !== null && pb !== null) || (a.reviewed > 0 && b.reviewed > 0)) && (
        <p className="ins-compare">
          {pa !== null && pb !== null && `${modelName(b.model)} costs ${pb} per shipped ticket against ${pa} for ${modelName(a.model)}. `}
          {a.reviewed > 0 && b.reviewed > 0 && (
            <>
              Codex approved {modelName(b.model)}'s work first time {shareText(b.firstTime, b.reviewed)} of the time ({b.firstTime} of {b.reviewed}), against{" "}
              {shareText(a.firstTime, a.reviewed)} ({a.firstTime} of {a.reviewed}) for {modelName(a.model)}.
            </>
          )}
          {Math.min(a.reviewed, b.reviewed) < 5 && <span className="caption"> Too few reviews to tell the two apart yet.</span>}
        </p>
      )}
      {mine ? (
        <p className="caption">
          <CostForEveryone />
        </p>
      ) : (
        <>
          {repoCost.length > 0 && (
            <div>
              <h3 className="ins-sub">Per shipped ticket, by repository</h3>
              <ul className="ins-ranked">
                {repoCost.map((row) => (
                  <li key={row.repo}>
                    <span>{repoName(row.repo)}</span>
                    <Meterline value={perValue(row)} most={mostRepo} />
                    <strong>{perShipped(row) ?? "–"}</strong>
                    <span className="ins-ranked__tickets caption">
                      {row.shipped} shipped
                      {row.cost !== null && costParts(row.cost).map((part) => ` · ${part.value} in all`).join("")}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="caption">
            Cost by company and model, Codex's included, is on <Link href={PATHS.usage}>Usage</Link>.
          </p>
        </>
      )}
    </Card>
  );
}

/** "2 PM", an hour of the day (UTC) in the reader's own hours. */
const localHour = (hourUtc: number) => hourText(new Date(Date.UTC(2000, 0, 1, hourUtc)).getHours());

/**
 * The plan's usage limit: the one line that matters here (how long runs waited on it, when, and
 * how many went at once), shared by everyone who sends. The meter and the waits by hour are the
 * Usage page's: this card leads there. It argues for capacity and blocks nothing.
 */
export function LimitCard({ limit, team }: { limit: InsightsData["limit"]; team: boolean }) {
  return (
    <Card title="Waits on the plan's usage limit">
      {limit.hours === 0 ? (
        <p className="caption">No run waited on the usage limit in this period.</p>
      ) : (
        <p className="ins-compare">
          Runs waited {hoursText(limit.hours)} on the limit{limit.peakHourUtc !== null && `, most of it around ${localHour(limit.peakHourUtc)}`}.
          {team && limit.busiest !== null && limit.busiest > 1 && ` At most ${limit.busiest} runs went at once in the period, on one subscription.`} A second
          plan or an API key would shorten these waits.
        </p>
      )}
      <p className="caption">
        The limit now and the waits hour by hour are on <Link href={PATHS.usage}>Usage</Link>.
      </p>
    </Card>
  );
}

/**
 * People with at most one person who has tickets (whose by the one rule: the Linear assignee, else
 * who sent it, else who created it), in one line that says only what is true: the tickets may be nobody's (senders 0),
 * the one person may be the reader or someone else. Never "you sent 0".
 */
/**
 * The plans Autopilot approved by itself (Settings, Runs' "Approve plans automatically"): their
 * own count, under People, and never in a person's row. Nothing when there were none.
 */
export function AutoApproved({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <p className="caption">
      {`Autopilot approved ${count === 1 ? "1 plan" : `${count} plans`} by itself in this period, once Codex had reviewed ${count === 1 ? "it" : "them"}, as Settings, Runs lets it. ${count === 1 ? "It is" : "They are"} nobody's approval and not counted above.`}
    </p>
  );
}

/**
 * The tickets Autopilot merged by itself (Settings, Runs' "Merge automatically"): their own count,
 * under People, and never in a person's row. Nothing when there were none.
 */
export function AutoMerged({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <p className="caption">
      {`Autopilot merged ${count === 1 ? "1 ticket" : `${count} tickets`} by itself in this period, once Codex had approved the code and the checks had passed, as Settings, Runs lets it. ${count === 1 ? "It is" : "They are"} nobody's merge and not counted above.`}
    </p>
  );
}

function OnePerson({ you, senders, autoApproved, autoMerged }: { you: PersonRow | null; senders: number; autoApproved: number; autoMerged: number }) {
  const plans = (n: number) => `${n} ${n === 1 ? "plan" : "plans"}`;
  const turns = you === null || you.waitHours === null ? "" : ` Your turns took ${hoursText(you.waitHours)} at the median.`;
  const own = you === null ? "" : ` You approved ${plans(you.approved)} and merged ${you.merged}.${turns}`;
  const line =
    senders === 0
      ? `These tickets are nobody's: none is assigned to someone in the team, who sent them was not recorded, and their creator isn't in the team.${own}`
      : you !== null && you.sent > 0
        ? `Only you have tickets in Autopilot so far: ${you.sent} of yours sent, ${plans(you.approved)} approved and ${you.merged} merged.${turns}`
        : `One person has tickets in Autopilot so far.${own}`;
  return (
    <Card title="People">
      <p className="ins-compare">{line}</p>
      <AutoApproved count={autoApproved} />
      <AutoMerged count={autoMerged} />
    </Card>
  );
}

/**
 * People: the signed-in person's own row (what they sent, approved and merged, how long their
 * turns took, and what waits on them now) and, in a team, how often someone other than the
 * sender merged. A table of everyone comes with member roles: it is not drawn now.
 */
export function PeopleCard({
  you,
  team,
  senders,
  self,
  mergedByOther,
  shipped,
  autoApproved = 0,
  autoMerged = 0,
}: {
  you: PersonRow | null;
  team: boolean;
  senders: number;
  self: string;
  mergedByOther: InsightsData["mergedByOther"];
  shipped: number;
  /** Plans Autopilot approved by itself in the period: their own count. */
  autoApproved?: number;
  /** Tickets Autopilot merged by itself in the period: their own count. */
  autoMerged?: number;
}) {
  if (!team) return <OnePerson you={you} senders={senders} autoApproved={autoApproved} autoMerged={autoMerged} />;
  return (
    <Card title="People" end={<span className="caption">Your own row</span>}>
      {mergedByOther.of > 0 && (
        <p className="ins-compare">
          {shareText(mergedByOther.other, mergedByOther.of)} of merges were made by someone other than the ticket's own person ({mergedByOther.other} of {mergedByOther.of}).
          {mergedByOther.of < shipped && <span className="caption"> Merges where either person is not recorded are left out.</span>}
        </p>
      )}
      {you === null ? (
        <p className="caption">You sent, approved and merged nothing in this period.</p>
      ) : (
        <div className="ins-table-box">
          <table className="ins-table ins-table--people">
            <thead>
              <tr>
                <th scope="col">Person</th>
                <th scope="col">Sent</th>
                <th scope="col">Plans approved</th>
                <th scope="col">Merged</th>
                <th scope="col">Your turns took</th>
                <th scope="col">Waiting on you now</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th scope="row">
                  <span className="ins-person">
                    <Avatar name={you.login} size="small" />
                    {you.login}
                    {you.login === self && <span className="caption"> (you)</span>}
                  </span>
                </th>
                <td data-label="Sent">{you.sent}</td>
                <td data-label="Plans approved">{you.approved}</td>
                <td data-label="Merged">{you.merged}</td>
                <td data-label="Your turns took">{you.waitHours === null ? "–" : `${hoursText(you.waitHours)} median`}</td>
                <td data-label="Waiting on you now">
                  {you.waitingNow.length === 0 ? <span className="caption">Nothing</span> : you.waitingNow.join(", ")}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
      <AutoApproved count={autoApproved} />
      <AutoMerged count={autoMerged} />
    </Card>
  );
}

/**
 * An admin's Everyone (Team, step 4): a row for each person in the team, by login, with their
 * tickets by the one rule (the Linear assignee, else who sent it, else who created it): tickets shipped, runs, the
 * median from Send to merged, and their runs' Claude Code cost; then the tickets that are nobody's,
 * so the rows add up to Everyone. A name opens that person's page. Admin-only: the server sends it
 * to nobody else.
 */
export function TeamCard({ people, pick }: { people: readonly PeopleRow[]; pick?: (shown: string) => void }) {
  return (
    <Card title="Each person" end={<span className="caption">Admins only · by login</span>}>
      <p className="caption">Whose a ticket is: its Linear assignee, else who sent it, else who created it.</p>
      {people.length === 0 ? (
        <p className="caption">Nobody sent a ticket or had a run in this period.</p>
      ) : (
        <div className="ins-table-box">
          <table className="ins-table ins-table--team">
            <thead>
              <tr>
                <th scope="col">Person</th>
                <th scope="col">Tickets done</th>
                <th scope="col">Runs</th>
                <th scope="col">Send to merged</th>
                <th scope="col">Claude Code cost</th>
              </tr>
            </thead>
            <tbody>
              {people.map((row) => (
                <tr key={row.nobody ? "nobody" : row.login}>
                  <th scope="row">
                    {row.nobody ? (
                      <span className="ins-person">
                        {row.name ?? NOBODY_WORDS}
                        <span className="caption"> · {NOBODY_WHY}</span>
                      </span>
                    ) : (
                      <span className="ins-person">
                        <Avatar name={row.name ?? row.login} size="small" />
                        {row.id !== undefined && pick ? (
                          <a
                            className="text-link"
                            href={`${PATHS.insights}?view=${row.id}`}
                            onClick={(event) => {
                              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                              event.preventDefault();
                              pick(String(row.id));
                            }}
                          >
                            {row.name ?? row.login}
                          </a>
                        ) : (
                          (row.name ?? row.login)
                        )}
                        {row.name !== null && <span className="caption"> · {row.login}</span>}
                      </span>
                    )}
                  </th>
                  <td data-label="Tickets done">{row.shipped}</td>
                  <td data-label="Runs">{row.runs}</td>
                  <td data-label="Send to merged">{row.medianHours === null ? "–" : `${hoursText(row.medianHours)} median`}</td>
                  <td data-label="Claude Code cost">{costCell(row.cost)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

/** A person's cost in a cell: each way it was paid, apart; "–" when none was said. */
function costCell(cost: InsightsCost | null): string {
  if (cost === null) return "–";
  const parts = costParts(cost);
  return parts.length === 0 ? "–" : parts.map((part) => (parts.length > 1 ? `${part.value} ${part.paid === "tokens" ? "by the token" : "at API prices"}` : part.value)).join(" · ");
}
