import { SEVERITIES } from "@autopilot/core/screens";
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import type { TrendPoint } from "../../api/types";
import { Button } from "../../components/Button";
import { Card } from "../../components/Card";
import { dayText, shortDay } from "./labels";

/** The room around the plot for the axes' words, in the chart's own units, which are the screen's. */
const ROOM = { top: 12, right: 40, bottom: 24, left: 32 };
/** What the chart is drawn at before its box is measured, and where there is nothing to measure. */
const START = { width: 640, height: 176 };
/** A marker's radius, and how close two end labels may come before they would run into each other. */
const DOT = 4;
const LABEL_GAP = 16;

const urgentOf = (point: TrendPoint): number => point.open.critical + point.open.high;
const allOf = (point: TrendPoint): number => SEVERITIES.reduce((sum, severity) => sum + point.open[severity], 0);

/** The top of the scale and the step between its lines: round numbers, four steps at most. */
export function scaleFor(most: number): { top: number; step: number } {
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000].find((size) => most / size <= 4) ?? Math.ceil(most / 4);
  return { top: Math.max(step, Math.ceil(most / step) * step), step };
}

/** "down 5 since 28 Oct", "up 2 since 28 Oct", "unchanged since 28 Oct". */
function changeWords(from: number, to: number, since: string): string {
  const change = to - from;
  const moved = change === 0 ? "unchanged" : change < 0 ? `down ${-change}` : `up ${change}`;
  return `${moved} since ${shortDay(since)}`;
}

/** The size of the chart's box, kept as it changes. */
function useSize(): [RefObject<HTMLDivElement | null>, { width: number; height: number }] {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState(START);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => {
      const { clientWidth: width, clientHeight: height } = element;
      if (width > 0 && height > 0) setSize((was) => (was.width === width && was.height === height ? was : { width, height }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [box, size];
}

/**
 * The findings open at the end of each day: the critical and high ones, which are the point,
 * in the main colour, and all of them in grey behind. The line over the chart is its legend
 * and its readout at once: it gives the newest day's numbers, or those of the day under the
 * pointer or reached with the arrow keys. The same numbers are a table on request.
 */
export function Trend({ points }: { points: readonly TrendPoint[] }) {
  const [table, setTable] = useState(false);
  const [at, setAt] = useState<number | null>(null);
  const [box, size] = useSize();

  const first = points[0];
  const last = points[points.length - 1];
  if (first === undefined || last === undefined || points.length < 2) {
    return (
      <Card title="Open findings over time">
        <p className="caption">The trend shows once scans have run on two days.</p>
      </Card>
    );
  }

  const count = points.length;
  const urgent = points.map(urgentOf);
  const all = points.map(allOf);
  const { top, step } = scaleFor(Math.max(...all, 1));
  const ticks = Array.from({ length: Math.round(top / step) + 1 }, (_, index) => index * step);

  const plot = {
    left: ROOM.left,
    right: Math.max(ROOM.left + 1, size.width - ROOM.right),
    top: ROOM.top,
    bottom: Math.max(ROOM.top + 1, size.height - ROOM.bottom),
  };
  const x = (index: number) => plot.left + (index * (plot.right - plot.left)) / (count - 1);
  const y = (value: number) => plot.bottom - (value * (plot.bottom - plot.top)) / top;
  const path = (values: readonly number[]) =>
    values.map((value, index) => `${index === 0 ? "M" : "L"}${x(index).toFixed(1)} ${y(value).toFixed(1)}`).join(" ");
  const wash = `${path(urgent)} L${x(count - 1).toFixed(1)} ${y(0).toFixed(1)} L${x(0).toFixed(1)} ${y(0).toFixed(1)} Z`;

  const shown = at === null ? count - 1 : Math.min(count - 1, Math.max(0, at));
  const point = points[shown] ?? last;
  const urgentEnd = urgent[count - 1] ?? 0;
  const allEnd = all[count - 1] ?? 0;
  // Two end labels that would touch are left out: the line over the chart has both numbers.
  const endLabels = Math.abs(y(urgentEnd) - y(allEnd)) >= LABEL_GAP;
  const middle = points[Math.floor((count - 1) / 2)] ?? first;

  const follow = (event: PointerEvent<SVGRectElement>) => {
    const area = event.currentTarget.getBoundingClientRect();
    if (area.width <= 0) return;
    const share = Math.min(1, Math.max(0, (event.clientX - area.left) / area.width));
    setAt(Math.round(share * (count - 1)));
  };
  const read = (event: KeyboardEvent<HTMLDivElement>) => {
    const to =
      event.key === "ArrowLeft"
        ? shown - 1
        : event.key === "ArrowRight"
          ? shown + 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? count - 1
              : null;
    if (event.key === "Escape") setAt(null);
    if (to === null) return;
    event.preventDefault();
    setAt(Math.min(count - 1, Math.max(0, to)));
  };

  const summary =
    `Open findings from ${dayText(first.day)} to ${dayText(last.day)}. ` +
    `Critical and high went from ${urgent[0] ?? 0} to ${urgentEnd}, all open from ${all[0] ?? 0} to ${allEnd}.`;

  return (
    <Card
      title="Open findings over time"
      end={
        <>
          <p className="caption">Critical and high: {changeWords(urgent[0] ?? 0, urgentEnd, first.day)}</p>
          <Button variant="ghost" size="compact" aria-pressed={table} onClick={() => setTable((on) => !on)}>
            {table ? "Show the chart" : "Show as a table"}
          </Button>
        </>
      }
    >
      {table ? (
        <div className="sec-trend__table-box">
          <table className="sec-trend__table">
            <caption className="visually-hidden">Open findings at the end of each day, newest first</caption>
            <thead>
              <tr>
                <th scope="col">Day</th>
                <th scope="col">Critical and high</th>
                <th scope="col">All open</th>
                <th scope="col">Found</th>
                <th scope="col">Fixed</th>
              </tr>
            </thead>
            <tbody>
              {[...points].reverse().map((each) => (
                <tr key={each.day}>
                  <th scope="row">{dayText(each.day)}</th>
                  <td>{urgentOf(each)}</td>
                  <td>{allOf(each)}</td>
                  <td>{each.found}</td>
                  <td>{each.fixed}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="sec-trend">
          <ul className="sec-trend__legend" aria-live="polite" aria-atomic="true">
            <li className="sec-trend__item">
              <span className="sec-trend__key" data-series="urgent" aria-hidden="true" />
              <strong className="sec-trend__value">{urgent[shown] ?? 0}</strong> critical and high
            </li>
            <li className="sec-trend__item">
              <span className="sec-trend__key" data-series="all" aria-hidden="true" />
              <strong className="sec-trend__value">{all[shown] ?? 0}</strong> open in all
            </li>
            <li className="sec-trend__day">
              {dayText(point.day)} · {point.found} found · {point.fixed} fixed
            </li>
          </ul>
          <div
            ref={box}
            className="sec-trend__plot"
            role="group"
            tabIndex={0}
            aria-label="The trend, day by day. The left and right arrow keys read a day."
            onKeyDown={read}
            onBlur={() => setAt(null)}
          >
            <svg
              className="sec-trend__svg"
              viewBox={`0 0 ${size.width} ${size.height}`}
              width={size.width}
              height={size.height}
              role="img"
              aria-label={summary}
            >
              {ticks.map((tick) => (
                <g key={tick}>
                  <line className="sec-trend__grid" x1={plot.left} x2={plot.right} y1={y(tick)} y2={y(tick)} />
                  <text className="sec-trend__tick" x={plot.left - 8} y={y(tick) + 4} textAnchor="end">
                    {tick}
                  </text>
                </g>
              ))}
              <text className="sec-trend__tick" x={plot.left} y={size.height - 6} textAnchor="start">
                {shortDay(first.day)}
              </text>
              {count >= 5 && (
                <text className="sec-trend__tick" x={x(Math.floor((count - 1) / 2))} y={size.height - 6} textAnchor="middle">
                  {shortDay(middle.day)}
                </text>
              )}
              <text className="sec-trend__tick" x={plot.right} y={size.height - 6} textAnchor="end">
                {shortDay(last.day)}
              </text>

              <path className="sec-trend__line" data-series="all" d={path(all)} />
              <path className="sec-trend__wash" d={wash} />
              <path className="sec-trend__line" data-series="urgent" d={path(urgent)} />

              {at !== null && <line className="sec-trend__cross" x1={x(shown)} x2={x(shown)} y1={plot.top} y2={plot.bottom} />}
              <circle className="sec-trend__dot" data-series="all" cx={x(shown)} cy={y(all[shown] ?? 0)} r={DOT} />
              <circle className="sec-trend__dot" data-series="urgent" cx={x(shown)} cy={y(urgent[shown] ?? 0)} r={DOT} />
              {endLabels && at === null && (
                <>
                  <text className="sec-trend__end" x={plot.right + DOT + 6} y={y(allEnd) + 4}>
                    {allEnd}
                  </text>
                  <text className="sec-trend__end" x={plot.right + DOT + 6} y={y(urgentEnd) + 4}>
                    {urgentEnd}
                  </text>
                </>
              )}
              <rect
                className="sec-trend__hit"
                x={plot.left}
                y={0}
                width={plot.right - plot.left}
                height={size.height}
                onPointerDown={follow}
                onPointerMove={follow}
                onPointerLeave={() => setAt(null)}
              />
            </svg>
          </div>
        </div>
      )}
    </Card>
  );
}
