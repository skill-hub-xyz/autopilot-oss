import { useState } from "react";
import type { PageLimitDay, PageWeek, WeeklyKind } from "@autopilot/core/screens";
import { barPath, niceScale, useWidth } from "../../components/Charts";
import { dayText, pct, whenText } from "./format";

/**
 * The Usage page's charts of the plan's weekly window: plain SVG. The limit is drawn in the main
 * colour and never turns red: it argues for capacity, it does not warn. Use outside Autopilot is
 * blue and what is not told apart grey, in the same place on every chart that has them.
 */

const HOUR = 3_600_000;

/** The words for each part, as the legends and readouts say them. */
export const PART_NAMES: Record<WeeklyKind, string> = {
  autopilot: "Autopilot's runs",
  outside: "Outside Autopilot",
  unclear: "Not told apart",
};

/**
 * This week's window from its reset to its next, from the ledger: each stretch of its share,
 * drawn from the reading before it to the reading that closed it, solid where it was Autopilot's,
 * dashed blue where it was used outside Autopilot, dashed grey where it is not told apart; then a
 * dashed line on to the reset at the pace so far.
 */
export function WeekChart({
  week,
  now,
  label,
  pace = true,
  names = PART_NAMES,
  legend,
}: {
  week: PageWeek;
  now: number;
  label: string;
  pace?: boolean;
  /** The parts' names in the readout: one person's runs have their own. */
  names?: Record<WeeklyKind, string>;
  /** In place of the plan's key: one person's runs say whose. */
  legend?: readonly { kind: string; text: string }[];
}) {
  const [box, width] = useWidth();
  const [at, setAt] = useState<number | null>(null);
  const height = 190;
  const room = { top: 14, bottom: 24, left: 40, right: 12 };
  const span = week.resetsAt - week.startsAt;
  const plotWidth = Math.max(1, width - room.left - room.right);
  const x = (ms: number) => room.left + (Math.max(0, Math.min(span, ms - week.startsAt)) / span) * plotWidth;
  const y = (share: number) => height - room.bottom - Math.min(1, Math.max(0, share)) * (height - room.top - room.bottom);
  // Each stretch from where the one below it ended: never back in time.
  // A renewed allowance's line starts at the renewal.
  // A piece that says when its rise began (one person's runs) stays flat from the one below until then.
  let before = { at: week.renewedAt ?? week.startsAt, share: week.pieces[0]?.lo ?? 0 };
  const flats: { from: { at: number; share: number }; to: number }[] = [];
  const stretches = week.pieces.map((piece) => {
    let from = before;
    if (piece.from !== undefined && piece.from > from.at) {
      flats.push({ from, to: Math.min(piece.from, piece.at) });
      from = { at: Math.min(piece.from, piece.at), share: piece.lo };
    }
    const to = { at: Math.max(from.at, piece.at), share: piece.hi };
    before = to;
    return { from, to, kind: piece.kind };
  });
  const { latest } = week;
  const end = week.reachesAt === null ? { at: week.resetsAt, share: week.atReset } : { at: week.reachesAt, share: 1 };
  const days = Array.from({ length: 7 }, (_, d) => week.startsAt + d * 24 * HOUR);
  const shown = at === null ? null : stretches[at];
  return (
    <div className="chart-columns" ref={box}>
      <p className="chart-readout" aria-live="polite">
        {shown
          ? `${whenText(shown.to.at, now).replace(/^./, (c) => c.toUpperCase())}: ${pct(shown.to.share)} used; the rise before it ${names[shown.kind].toLowerCase()}`
          : "Point at the line to read it"}
      </p>
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={label}
        onPointerMove={(event) => {
          const left = event.clientX - event.currentTarget.getBoundingClientRect().left;
          let best: number | null = null;
          stretches.forEach((one, index) => {
            if (best === null || Math.abs(x(one.to.at) - left) < Math.abs(x(stretches[best]!.to.at) - left)) best = index;
          });
          setAt(best);
        }}
        onPointerLeave={() => setAt(null)}
      >
        {[0, 0.5, 1].map((tick) => (
          <g key={tick}>
            <line className={tick === 1 ? "use-limit-line" : "chart-grid"} x1={room.left} x2={width - room.right} y1={y(tick)} y2={y(tick)} />
            <text className="chart-tick" x={room.left - 8} y={y(tick) + 4} textAnchor="end">
              {pct(tick)}
            </text>
          </g>
        ))}
        {days.map((day, index) => (
          <text key={day} className="chart-tick" x={x(day + 12 * HOUR)} y={height - 6} textAnchor="middle">
            {width < 420 && index % 2 === 1 ? "" : new Date(day).toLocaleDateString("en-US", { weekday: "short" })}
          </text>
        ))}
        {days.slice(1).map((day) => (
          <line key={day} className="chart-grid" x1={x(day)} x2={x(day)} y1={room.top} y2={height - room.bottom} />
        ))}
        {flats.map((one, index) => (
          <line key={`flat-${index}`} className="use-trace" data-kind="autopilot" x1={x(one.from.at)} y1={y(one.from.share)} x2={x(one.to)} y2={y(one.from.share)} />
        ))}
        {stretches.map((one, index) => (
          <line
            key={index}
            className="use-trace"
            data-kind={one.kind}
            data-on={at === index || undefined}
            x1={x(one.from.at)}
            y1={y(one.from.share)}
            x2={x(one.to.at)}
            y2={y(one.to.share)}
          />
        ))}
        {pace && latest && latest.share < 1 && <line className="use-trace" data-kind="pace" x1={x(latest.at)} y1={y(latest.share)} x2={x(end.at)} y2={y(end.share)} />}
        {pace && week.reachesAt !== null && latest && latest.share < 1 && (
          <text className="chart-cap" x={Math.min(x(end.at) + 6, width - room.right - 4)} y={y(1) + 14} textAnchor={x(end.at) > width - 140 ? "end" : "start"}>
            Used up at this pace
          </text>
        )}
        {latest && (
          <>
            <circle className="use-dot" cx={x(latest.at)} cy={y(latest.share)} r={4} />
            <text className="chart-cap" x={x(latest.at) - 6} y={y(latest.share) - 10} textAnchor="end">
              {pct(latest.share)}
            </text>
          </>
        )}
      </svg>
      <ul className="use-legend" aria-label="Key">
        {(
          legend ?? [
            { kind: "autopilot", text: "Autopilot's runs, from each run's first reading to its last" },
            { kind: "outside", text: "No run going: used outside Autopilot" },
            { kind: "unclear", text: "Not told apart" },
          ]
        ).map((one) => (
          <li key={one.kind}>
            <span className="use-key" data-kind={one.kind} aria-hidden="true" />
            {one.text}
          </li>
        ))}
        {pace && (
          <li>
            <span className="use-key" data-kind="pace" aria-hidden="true" />
            At this pace
          </li>
        )}
      </ul>
    </div>
  );
}

/** The tops a day's chart may have, in share points of a week: the first that holds the tallest day. */
export const DAY_TOPS = [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.4, 0.5, 0.6, 0.8, 1] as const;
export const dayTop = (most: number): number => DAY_TOPS.find((top) => most <= top + 1e-9) ?? Math.ceil(most * 5) / 5;
/** The lines across the chart: two to five steps, each a whole number of points. */
export function dayTicks(top: number): number[] {
  const points = Math.round(top * 100);
  const steps = [2, 3, 4, 5].find((n) => points % n === 0) ?? 1;
  return Array.from({ length: steps + 1 }, (_, i) => (i * points) / steps / 100);
}

/** The weekly window's three parts, day by day, as stacked columns, in share points of a week. */
export function DayParts({ days, from, count, label }: { days: readonly PageLimitDay[]; from: string; count: number; label: string }) {
  const [box, width] = useWidth();
  const [at, setAt] = useState<number | null>(null);
  const height = 150;
  const room = { top: 12, bottom: 22, left: 40, right: 8 };
  const all = Array.from({ length: count }, (_, i) => {
    const day = new Date(Date.parse(`${from}T00:00:00Z`) + i * 24 * HOUR).toISOString().slice(0, 10);
    return days.find((one) => one.day === day) ?? { day, autopilot: 0, outside: 0, unclear: 0 };
  });
  const top = dayTop(Math.max(...all.map((one) => one.autopilot + one.outside + one.unclear)));
  const plotWidth = Math.max(1, width - room.left - room.right);
  const band = plotWidth / all.length;
  const thick = Math.min(24, Math.max(2, band - 2));
  const y = (share: number) => height - room.bottom - (share / top) * (height - room.top - room.bottom);
  const nameEvery = Math.max(1, Math.ceil(56 / band));
  const shown = at === null ? null : all[at];
  return (
    <div className="chart-columns" ref={box}>
      <p className="chart-readout" aria-live="polite">
        {shown
          ? `${dayText(shown.day)}: Autopilot's runs ${pct(shown.autopilot)}, outside Autopilot ${pct(shown.outside)}, not told apart ${pct(shown.unclear)} of a week's limit`
          : "Point at a day to read it"}
      </p>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
        {dayTicks(top).map((tick) => (
          <g key={tick}>
            <line className="chart-grid" x1={room.left} x2={width - room.right} y1={y(tick)} y2={y(tick)} />
            <text className="chart-tick" x={room.left - 8} y={y(tick) + 4} textAnchor="end">
              {pct(tick)}
            </text>
          </g>
        ))}
        {all.map((one, index) => {
          const left = room.left + index * band + (band - thick) / 2;
          let base = 0;
          const parts = (["autopilot", "outside", "unclear"] as const).filter((kind) => one[kind] > 0.0005);
          return (
            <g key={one.day}>
              {parts.map((kind, i) => {
                const lo = base;
                base += one[kind];
                const last = i === parts.length - 1;
                return (
                  <path
                    key={kind}
                    className="chart-part"
                    data-kind={kind}
                    data-on={at === index || undefined}
                    d={barPath(left, y(base), thick, Math.max(0, y(lo) - y(base) - (last ? 0 : 1)), last ? "top" : "none")}
                  />
                );
              })}
              {index % nameEvery === 0 && (
                <text className="chart-tick" x={left + thick / 2} y={height - 6} textAnchor="middle">
                  {dayText(one.day)}
                </text>
              )}
              <rect
                className="chart-hit"
                x={room.left + index * band}
                y={room.top}
                width={band}
                height={height - room.top - room.bottom}
                onPointerEnter={() => setAt(index)}
                onPointerLeave={() => setAt(null)}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
}

/** Round steps of 1, 2 and 5 from `least` up: a scale's choices. */
export const steps125 = (least: number): number[] => Array.from({ length: 30 }, (_, i) => [1, 2, 5][i % 3]! * least * 10 ** Math.floor(i / 3));

/**
 * One figure day by day, as columns, each cut into parts that are stacked: the people on
 * Everyone, or one person alone. The parts are coloured by their `kind`, the same on every chart
 * of the page; the words are in the text colours.
 */
export function StackedDays({
  days,
  series,
  valueText,
  least,
  label,
}: {
  /** Every day shown, oldest first, YYYY-MM-DD. */
  days: readonly string[];
  series: readonly { key: string; kind: string; name: string; values: readonly number[] }[];
  valueText: (value: number) => string;
  /** The smallest step the scale may take. */
  least: number;
  label: string;
}) {
  const [box, width] = useWidth();
  const [at, setAt] = useState<number | null>(null);
  const height = 150;
  const room = { top: 12, bottom: 22, left: 48, right: 8 };
  const totals = days.map((_, i) => series.reduce((sum, one) => sum + (one.values[i] ?? 0), 0));
  const { top, step } = niceScale(Math.max(least, ...totals), steps125(least));
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
  const plotWidth = Math.max(1, width - room.left - room.right);
  const band = plotWidth / Math.max(1, days.length);
  const thick = Math.min(24, Math.max(2, band - 2));
  const y = (value: number) => height - room.bottom - (value / top) * (height - room.top - room.bottom);
  const nameEvery = Math.max(1, Math.ceil(56 / band));
  const readout =
    at === null
      ? "Point at a day to read it"
      : `${dayText(days[at]!)}: ${
          totals[at] === 0
            ? "none"
            : series
                .filter((one) => (one.values[at] ?? 0) > 0)
                .map((one) => (series.length > 1 ? `${one.name} ${valueText(one.values[at]!)}` : valueText(one.values[at]!)))
                .join(", ")
        }`;
  return (
    <div className="chart-columns" ref={box}>
      <p className="chart-readout" aria-live="polite">
        {readout}
      </p>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
        {ticks.map((tick) => (
          <g key={tick}>
            <line className="chart-grid" x1={room.left} x2={width - room.right} y1={y(tick)} y2={y(tick)} />
            <text className="chart-tick" x={room.left - 8} y={y(tick) + 4} textAnchor="end">
              {valueText(tick)}
            </text>
          </g>
        ))}
        {days.map((day, index) => {
          const left = room.left + index * band + (band - thick) / 2;
          let base = 0;
          const parts = series.filter((one) => (one.values[index] ?? 0) > 0);
          return (
            <g key={day}>
              {parts.map((one, i) => {
                const lo = base;
                base += one.values[index]!;
                const last = i === parts.length - 1;
                return (
                  <path
                    key={one.key}
                    className="chart-part"
                    data-kind={one.kind}
                    data-on={at === index || undefined}
                    d={barPath(left, y(base), thick, Math.max(0, y(lo) - y(base) - (last ? 0 : 1)), last ? "top" : "none")}
                  />
                );
              })}
              {index % nameEvery === 0 && (
                <text className="chart-tick" x={left + thick / 2} y={height - 6} textAnchor="middle">
                  {dayText(day)}
                </text>
              )}
              <rect
                className="chart-hit"
                x={room.left + index * band}
                y={room.top}
                width={band}
                height={height - room.top - room.bottom}
                onPointerEnter={() => setAt(index)}
                onPointerLeave={() => setAt(null)}
              />
            </g>
          );
        })}
      </svg>
    </div>
  );
}
