import { useState, type KeyboardEvent } from "react";
import { Avatar } from "../../components/Avatar";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { PillSelect } from "../../components/PillSelect";
import { BALL_KINDS, type BallKind, type BallStretch, type BallTicket, type BallTotals } from "@autopilot/core/screens";
import { Swatch, SplitBar, barPath, useWidth } from "../../components/Charts";
import { useModelName } from "../../lib/models";
import { KIND_LABEL, TURN_WORDS, WAITING_WORDS, hoursText, repoName, totalText, whoText } from "./format";

/** Rows shown before "Show all". */
const FIRST_ROWS = 12;
const ROW = 32;
const BAR = 14;
/** Room right of the plot for a bar's total. */
const TIP_ROOM = 104;
/** The scale's top, in hours: the smallest of these that holds most bars. */
const TOPS = [12, 24, 48, 72, 96, 120, 168, 240, 336, 504];

type Order = "newest" | "longest" | "people";
const ORDERS = [
  { value: "newest", label: "Newest first" },
  { value: "longest", label: "Longest first" },
  { value: "people", label: "Most time on people" },
];

export const lengthOf = (ticket: BallTicket) => ticket.stretches.reduce((most, s) => Math.max(most, s.from + s.hours), 0);
const hoursOf = (ticket: BallTicket, kind: BallKind) =>
  ticket.stretches.filter((s) => s.kind === kind).reduce((sum, s) => sum + s.hours, 0);

/** The top of the scale: holds 85 in 100 bars; the rest run off its end, with their total said. */
export function scaleTop(tickets: readonly BallTicket[]): number {
  const lengths = tickets.map(lengthOf).sort((a, b) => a - b);
  if (lengths.length === 0) return 24;
  const most = lengths[lengths.length - 1]!;
  const near = lengths[Math.min(lengths.length - 1, Math.floor(lengths.length * 0.85))]!;
  const fitsAll = TOPS.find((top) => top >= most);
  const fitsMost = TOPS.find((top) => top >= near) ?? TOPS[TOPS.length - 1]!;
  // When holding all of them costs little, all of them are held.
  return fitsAll !== undefined && fitsAll <= fitsMost * 1.5 ? fitsAll : fitsMost;
}

/** A total as the legend shows it: a tenth under 10 hours, whole hours above. */
const shown = (value: number) => (value < 10 ? Math.round(value * 10) / 10 : Math.round(value));

/**
 * "Autopilot worked 31 h, waited on people 46 h, on checks 5 h, on the usage limit 3 h, 2 h with
 * nobody's turn, and 9 h of waiting from before steps were recorded." The worked total is the sum of its parts as
 * the legend shows them, so it adds up on screen; plain bars' work counts in it. The legend's
 * Waiting is said in its two parts: `plainWaiting` is the hours of it in plain bars, the rest is
 * nobody's turn, and the two add up to the legend's figure.
 */
export function totalsSentence(totals: BallTotals, plainWaiting = 0): string {
  const { hours } = totals;
  const parts = [`Autopilot worked ${totalText(shown(hours.claude) + shown(hours.codex) + shown(hours.working))}`];
  const waited = (words: string) => `${parts.length > 1 ? "" : "waited "}${words}`;
  if (hours.person > 0) parts.push(waited(`on people ${totalText(hours.person)}`));
  if (hours.checks > 0) parts.push(waited(`on checks ${totalText(hours.checks)}`));
  if (hours.limit > 0) parts.push(waited(`on the usage limit ${totalText(hours.limit)}`));
  const plain = Math.min(shown(plainWaiting), shown(hours.waiting));
  const nobody = Math.round((shown(hours.waiting) - plain) * 10) / 10;
  if (nobody > 0) parts.push(`${parts.length > 1 ? "" : "waited "}${totalText(nobody)} with nobody's turn`);
  if (plain > 0) parts.push(`${parts.length > 1 ? "" : "waited "}${totalText(plain)} of waiting from before steps were recorded`);
  const last = parts.pop();
  // "and 81 h of waiting from before…" is set apart by a comma, so it does not read as "81 h earlier".
  return `${parts.join(", ")}${parts.length > 0 ? (plain > 0 ? ", and " : " and ") : ""}${last}.`;
}

/** The hours of "waiting" in plain bars, from before steps were recorded. */
export const plainWaitingOf = (tickets: readonly BallTicket[]): number =>
  tickets.filter((ticket) => !ticket.steps).reduce((sum, ticket) => sum + hoursOf(ticket, "waiting"), 0);

/** What one stretch was, in words: "Waiting on sample-lead to merge", "Waiting on someone not recorded to merge". */
function stretchWords(stretch: BallStretch, steps: boolean): string {
  const { kind, who, turn } = stretch;
  if (kind === "person") return `Waiting on ${who === null || who === undefined ? "someone not recorded" : who} ${turn ? TURN_WORDS[turn] : ""}`.trim();
  if (kind === "waiting" && steps) return WAITING_WORDS;
  return KIND_LABEL[kind];
}

/**
 * Who had the ball: one bar per ticket from Send to merged, cut into what was happening. Over
 * it, the period's totals as one bar, and in a team whose turn the waiting was. The point is
 * where the time goes, at a glance: the slow part is usually a person.
 */
export function Ball({
  tickets,
  totals,
  team,
  now,
}: {
  tickets: readonly BallTicket[];
  totals: BallTotals;
  team: boolean;
  now: number;
}) {
  const [order, setOrder] = useState<Order>("longest");
  const [all, setAll] = useState(false);
  const [table, setTable] = useState(false);
  const [box, width] = useWidth(720);

  const sorted = [...tickets].sort((a, b) =>
    order === "newest"
      ? Date.parse(b.sentAt) - Date.parse(a.sentAt)
      : order === "longest"
        ? lengthOf(b) - lengthOf(a)
        : hoursOf(b, "person") - hoursOf(a, "person"),
  );
  const rows = all ? sorted : sorted.slice(0, FIRST_ROWS);
  const top = scaleTop(tickets);
  const plot = Math.max(40, width - TIP_ROOM);
  const x = (hours: number) => (Math.min(hours, top) / top) * plot;
  const step = top <= 24 ? 6 : top <= 72 ? 12 : top <= 168 ? 24 : 48;
  const ticks = Array.from({ length: Math.floor(top / step) + 1 }, (_, index) => index * step);
  // Tick words at least 44 px apart: on a phone, one in two.
  const labelEvery = Math.max(1, Math.ceil(44 / Math.max(1, x(step))));
  const tickText = (hours: number) => (hours === 0 ? "Send" : hours % 24 === 0 ? `${hours / 24} d` : `${hours} h`);

  const plainTickets = tickets.filter((ticket) => !ticket.steps);
  const parts = BALL_KINDS.map((kind) => ({
    key: kind,
    value: totals.hours[kind],
    text: totalText(totals.hours[kind]),
    name: KIND_LABEL[kind],
  })).filter((part) => part.value > 0);

  return (
    <Card
      title="Who had the ball"
      end={
        <>
          <PillSelect label="Order" value={order} options={ORDERS} onChange={(value) => setOrder(value as Order)} />
          <Button variant="ghost" size="compact" aria-pressed={table} onClick={() => setTable((on) => !on)}>
            {table ? "Show the chart" : "Show as a table"}
          </Button>
        </>
      }
    >
      <div className="ball">
        <p className="ball__sentence">{totalsSentence(totals, plainWaitingOf(tickets))}</p>
        <SplitBar parts={parts} label={`Where the period's time went. ${parts.map((p) => `${p.name} ${p.text}`).join(", ")}.`} />
        <ul className="ball__legend">
          {parts.map((part) => (
            <li key={part.key}>
              <Swatch kind={part.key} />
              {part.name} <strong>{part.text}</strong>
            </li>
          ))}
        </ul>
        {(totals.hours.waiting > 0 || plainTickets.length > 0) && (
          <p className="caption ball__plain">
            {totals.hours.waiting > 0 && "Waiting: no run going and nobody's turn, such as held behind another ticket. "}
            {plainTickets.length > 0 &&
              `${plainTickets.length === 1 ? "1 ticket is" : `${plainTickets.length} tickets are`} from before steps were recorded: ${
                plainTickets.length === 1 ? "its bar shows" : "their bars show"
              } only Autopilot working and waiting.`}
          </p>
        )}
        {team && totals.byPerson.length > 0 && (
          <div className="ball__turns">
            <span className="caption">Whose turn the waiting was</span>
            <ul>
              {totals.byPerson.map((person) => (
                <li key={person.who ?? ""}>
                  {person.who === null ? (
                    "Not recorded"
                  ) : (
                    <>
                      <Avatar name={person.who} size="small" />
                      {person.who}
                    </>
                  )}{" "}
                  <strong>{totalText(person.hours)}</strong>
                </li>
              ))}
            </ul>
          </div>
        )}

        {tickets.length === 0 ? (
          <p className="caption">No ticket was sent or merged in this period.</p>
        ) : table ? (
          <BallTable tickets={sorted} />
        ) : (
          <div className="ball__chart">
            <div className="ball__row ball__row--axis" aria-hidden="true">
              <span className="ball__label caption">
                {tickets.length === 1 ? "1 ticket" : `${tickets.length} tickets`} · Send to merged
              </span>
              <div className="ball__plot" ref={box}>
                <svg width={width} height={20} viewBox={`0 0 ${width} 20`}>
                  {ticks.filter((_, index) => index % labelEvery === 0).map((tick) => (
                    <text key={tick} className="chart-tick" x={Math.min(plot, Math.max(0, x(tick)))} y={14} textAnchor={tick === 0 ? "start" : "middle"}>
                      {tickText(tick)}
                    </text>
                  ))}
                </svg>
              </div>
            </div>
            <ol className="ball__rows">
              {rows.map((ticket) => (
                <BallRow key={ticket.key} ticket={ticket} width={width} plot={plot} x={x} top={top} ticks={ticks} now={now} />
              ))}
            </ol>
            {sorted.length > FIRST_ROWS && (
              <div className="ball__more">
                <Button variant="tertiary" size="compact" onClick={() => setAll((on) => !on)}>
                  {all ? `Show the first ${FIRST_ROWS}` : `Show all ${sorted.length}`}
                </Button>
                <span className="caption">Bars past {tickText(top)} run off the end; their total is beside them.</span>
              </div>
            )}
          </div>
        )}
      </div>
    </Card>
  );
}

function BallRow({
  ticket,
  width,
  plot,
  x,
  top,
  ticks,
  now,
}: {
  ticket: BallTicket;
  width: number;
  plot: number;
  x: (hours: number) => number;
  top: number;
  ticks: readonly number[];
  now: number;
}) {
  const modelName = useModelName();
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState<number | null>(null);
  const length = lengthOf(ticket);
  // A dropped ticket is over: its bar ends with its stretches, with no marker of now.
  const dropped = ticket.merged === null && ticket.dropped != null;
  const going = ticket.merged === null && !dropped;
  const over = length > top;
  const end = x(length);
  const y = (ROW - BAR) / 2;
  const said =
    `${ticket.key}, ${ticket.title}. ${going ? "Going for" : dropped ? "Dropped after" : "Merged after"} ${hoursText(length)}. ` +
    BALL_KINDS.map((kind) => [kind, hoursOf(ticket, kind)] as const)
      .filter(([, hours]) => hours > 0)
      .map(([kind, hours]) => `${KIND_LABEL[kind]} ${hoursText(hours)}`)
      .join(", ");
  const leave = () => {
    setOpen(false);
    setAt(null);
  };
  const key = (event: KeyboardEvent<HTMLLIElement>) => {
    if (event.key === "Escape") leave();
  };
  // A person's waits, by whose turn, for the tip.
  const waits = ticket.stretches.filter((s) => s.kind === "person");
  return (
    <li
      className="ball__row"
      tabIndex={0}
      aria-label={said}
      onPointerEnter={() => setOpen(true)}
      onPointerLeave={leave}
      onFocus={() => setOpen(true)}
      onBlur={leave}
      onKeyDown={key}
    >
      <span className="ball__label">
        <span className="ball__key">{ticket.key}</span>
        <span className="ball__title">{ticket.title}</span>
        {!ticket.steps && <span className="ball__plain-tag caption">Before steps were recorded</span>}
      </span>
      <div className="ball__plot">
        <svg width={width} height={ROW} viewBox={`0 0 ${width} ${ROW}`} aria-hidden="true">
          {ticks.map((tick) => (
            <line key={tick} className="chart-grid" x1={x(tick)} x2={x(tick)} y1={0} y2={ROW} />
          ))}
          {ticket.stretches.map((stretch, index) => {
            const from = x(stretch.from);
            const to = x(stretch.from + stretch.hours);
            if (from >= plot) return null;
            const last = index === ticket.stretches.length - 1;
            // A 2 px gap of the surface between parts; the last part's end is the bar's data-end.
            const w = Math.max(1, to - from - (last ? 0 : 2));
            return (
              <path
                key={index}
                className="chart-part"
                data-kind={stretch.kind}
                data-on={at === index ? "true" : undefined}
                d={barPath(from, y, w, BAR, last && !going && !over ? "right" : "none")}
                onPointerEnter={() => setAt(index)}
              />
            );
          })}
          {over && (
            // The bar runs off the scale: a slash of the surface says it is cut.
            <path className="ball__cut" d={`M${plot - 8} ${y + BAR + 2}L${plot - 3} ${y - 2}`} />
          )}
          {going && !over && <circle className="ball__now" cx={end} cy={ROW / 2} r={4} />}
          <text className="ball__total" x={Math.min(end, plot) + (going && !over ? 10 : 6)} y={ROW / 2 + 4}>
            {hoursText(length)}
            {going ? " so far" : dropped ? ", dropped" : ""}
          </text>
        </svg>
        {open && (
          <div className="ins-tip ball__tip">
            <p className="ins-tip__head">
              {ticket.key} · {going ? `going for ${hoursText(length)}` : dropped ? `dropped after ${hoursText(length)}` : `merged after ${hoursText(length)}`}
            </p>
            <p className="caption">
              Sent {sinceWords(ticket.sentAt, now)} by {whoText(ticket.sender)} · {repoName(ticket.repo)} · {modelName(ticket.model)}
              {ticket.merged !== null ? (ticket.merged.auto ? " · merged by Autopilot by itself" : ` · merged by ${whoText(ticket.merged.by)}`) : ""}
            </p>
            {!ticket.steps && <p className="caption">Before steps were recorded: only working and waiting are known.</p>}
            <ul className="ins-tip__list">
              {BALL_KINDS.filter((kind) => kind !== "person" && hoursOf(ticket, kind) > 0).map((kind) => (
                <li key={kind} data-on={at !== null && ticket.stretches[at]?.kind === kind ? "true" : undefined}>
                  <Swatch kind={kind} />
                  {kind === "waiting" && ticket.steps ? WAITING_WORDS : KIND_LABEL[kind]} <strong>{hoursText(hoursOf(ticket, kind))}</strong>
                </li>
              ))}
              {waits.map((wait, index) => (
                <li key={`wait-${index}`} data-on={at !== null && ticket.stretches[at] === wait ? "true" : undefined}>
                  <Swatch kind="person" />
                  {stretchWords(wait, ticket.steps)} <strong>{hoursText(wait.hours)}</strong>
                  {going && index === waits.length - 1 && ticket.stretches.at(-1) === wait ? " · now" : ""}
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </li>
  );
}

function sinceWords(iso: string, now: number): string {
  const days = Math.floor((now - Date.parse(iso)) / 86_400_000);
  return days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
}

/** The same bars as numbers. */
function BallTable({ tickets }: { tickets: readonly BallTicket[] }) {
  // A column for each part some ticket has.
  const kinds = BALL_KINDS.filter((kind) => tickets.some((ticket) => hoursOf(ticket, kind) > 0));
  return (
    <div className="ins-table-box">
      <table className="ins-table">
        <caption className="visually-hidden">Each ticket's time from Send to merged, by what was happening</caption>
        <thead>
          <tr>
            <th scope="col">Ticket</th>
            <th scope="col">Sent by</th>
            <th scope="col">Send to merged</th>
            {kinds.map((kind) => (
              <th key={kind} scope="col">
                {KIND_LABEL[kind]}
              </th>
            ))}
            <th scope="col">Merged by</th>
          </tr>
        </thead>
        <tbody>
          {tickets.map((ticket) => (
            <tr key={ticket.key}>
              <th scope="row">
                {ticket.key} <span className="caption">{ticket.title}</span>
                {!ticket.steps && <span className="caption"> · before steps were recorded</span>}
              </th>
              <td>{ticket.sender ?? <span className="caption">Not recorded</span>}</td>
              <td>
                {hoursText(lengthOf(ticket))}
                {ticket.merged === null ? (ticket.dropped != null ? ", dropped" : " so far") : ""}
              </td>
              {kinds.map((kind) => (
                <td key={kind}>{hoursOf(ticket, kind) > 0 ? hoursText(hoursOf(ticket, kind)) : "–"}</td>
              ))}
              <td>
                {ticket.merged === null
                  ? ticket.dropped != null
                    ? "Dropped"
                    : "Not yet"
                  : ticket.merged.auto
                    ? "Autopilot, by itself"
                    : (ticket.merged.by ?? <span className="caption">Not recorded</span>)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
