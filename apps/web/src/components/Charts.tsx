import { useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import "./charts.css";

/**
 * The small pieces the Usage and Insights pages draw their charts with: plain SVG, sized to
 * their box. One piece for one form, whichever page uses it. Marks follow the dataviz rules: thin bars with 4 px rounded data-ends, a 2 px gap between touching parts,
 * hairline grid, words in the text colours and never a mark's.
 */

/** The width of a box, kept as it changes. Starts at `start` where nothing can be measured. */
export function useWidth(start = 640): [RefObject<HTMLDivElement | null>, number] {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(start);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => {
      if (element.clientWidth > 0) setWidth(element.clientWidth);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return [box, width];
}

/** A rectangle with its right end rounded (a bar's data-end), or both ends, or none. */
export function barPath(x: number, y: number, width: number, height: number, ends: "right" | "both" | "none" | "top"): string {
  const w = Math.max(0, width);
  const h = Math.max(0, height);
  if (ends === "top") {
    const r = Math.min(4, w / 2, h);
    return `M${x} ${y + h}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + h}Z`;
  }
  const r = ends === "none" ? 0 : Math.min(4, w / 2, h / 2);
  const left = ends === "both" ? r : 0;
  return [
    `M${x + left} ${y}`,
    `H${x + w - r}`,
    r > 0 ? `Q${x + w} ${y} ${x + w} ${y + r}` : "",
    `V${y + h - r}`,
    r > 0 ? `Q${x + w} ${y + h} ${x + w - r} ${y + h}` : "",
    `H${x + left}`,
    left > 0 ? `Q${x} ${y + h} ${x} ${y + h - left}V${y + left}Q${x} ${y} ${x + left} ${y}` : `V${y}`,
    "Z",
  ].join("");
}

/** Round steps for a scale that starts at 0: four steps at most. */
export function niceScale(most: number, steps: readonly number[]): { top: number; step: number } {
  const step = steps.find((size) => most / size <= 4) ?? Math.ceil(most / 4);
  return { top: Math.max(step, Math.ceil(most / step) * step), step };
}

/**
 * Columns from a baseline, one series: the waits on the limit by day and by hour, first-time approvals by week. `label` says a column's value in words; `marked` columns carry their value
 * on the cap (the few worth reading at once), the rest are read on hover or in the table.
 * A keyboard reads them too: the chart is one stop for Tab, starting at the first column (or the
 * one pointed at); the left and right arrows, Home and End move between columns, Escape and
 * leaving clear the readout. The readout is a live region, so a screen reader is told it.
 */
export function Columns({
  values,
  top,
  ticks,
  names,
  tickText,
  label,
  marked = [],
  readout = "",
  height = 160,
  every = 1,
  summary,
}: {
  /** Null: nothing to show for it, such as a week with no review. */
  values: readonly (number | null)[];
  top: number;
  ticks: readonly number[];
  /** Under each column; `every` shows one name in so many. */
  names: readonly string[];
  tickText: (value: number) => string;
  label: (index: number) => string;
  marked?: readonly number[];
  /** The readout's words while no column is pointed at. */
  readout?: string;
  height?: number;
  every?: number;
  summary: string;
}) {
  const [box, width] = useWidth();
  const [at, setAt] = useState<number | null>(null);
  const room = { top: 20, bottom: 22, left: 40, right: 8 };
  const plotWidth = Math.max(1, width - room.left - room.right);
  const band = plotWidth / Math.max(1, values.length);
  const thick = Math.min(24, Math.max(2, band - 2));
  const y = (value: number) => height - room.bottom - (value / top) * (height - room.top - room.bottom);
  // Names at least 48 px apart, however narrow the chart.
  const nameEvery = Math.max(every, Math.ceil(48 / band));
  const last = values.length - 1;
  const move = (event: KeyboardEvent<SVGSVGElement>) => {
    const keys: Record<string, number | null> = {
      ArrowRight: at === null ? 0 : Math.min(last, at + 1),
      ArrowLeft: at === null ? last : Math.max(0, at - 1),
      Home: 0,
      End: last,
      Escape: null,
    };
    if (!Object.hasOwn(keys, event.key)) return;
    event.preventDefault();
    setAt(keys[event.key] ?? null);
  };
  return (
    <div className="chart-columns" ref={box}>
      <p className="chart-readout" aria-live="polite">
        {at === null ? readout : label(at)}
      </p>
      <svg
        width={width}
        height={height}
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={summary}
        tabIndex={values.length > 0 ? 0 : undefined}
        onFocus={() => setAt((now) => now ?? 0)}
        onBlur={() => setAt(null)}
        onKeyDown={move}
      >
        {ticks.map((tick) => (
          <g key={tick}>
            <line className="chart-grid" x1={room.left} x2={width - room.right} y1={y(tick)} y2={y(tick)} />
            <text className="chart-tick" x={room.left - 8} y={y(tick) + 4} textAnchor="end">
              {tickText(tick)}
            </text>
          </g>
        ))}
        {values.map((value, index) => {
          const x = room.left + index * band + (band - thick) / 2;
          const name = names[index] ?? "";
          return (
            <g key={index}>
              {value === null && (
                <text className="chart-tick" x={x + thick / 2} y={y(0) - 6} textAnchor="middle">
                  –
                </text>
              )}
              {value !== null && value > 0 && (
                <path
                  className="chart-column"
                  data-on={at === index ? "true" : undefined}
                  d={barPath(x, y(value), thick, y(0) - y(value), "top")}
                />
              )}
              {marked.includes(index) && value !== null && (
                <text className="chart-cap" x={x + thick / 2} y={y(value) - 6} textAnchor="middle">
                  {tickText(value)}
                </text>
              )}
              {index % nameEvery === 0 && (
                <text className="chart-tick" x={x + thick / 2} y={height - 6} textAnchor="middle">
                  {name}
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

/**
 * One whole cut into parts, as a tall bar (28 px): each part its own block with its amount
 * printed inside when it fits. The legend under it names the parts in the same order.
 */
export function SplitBar({
  parts,
  label,
  whole,
  mark,
}: {
  parts: readonly { key: string; value: number; text: string; name: string }[];
  label: string;
  /** What the bar's whole width stands for; the parts' sum when not given. The rest of the track is left empty. */
  whole?: number;
  /** A line across the bar at a value, as where a limit was passed. */
  mark?: { at: number; text: string };
}) {
  const [box, width] = useWidth();
  const sum = parts.reduce((total, part) => total + part.value, 0);
  const total = whole === undefined ? sum : Math.max(whole, sum);
  const height = 28;
  let x = 0;
  return (
    <div className="chart-split" ref={box}>
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
        {whole !== undefined && <path className="chart-split__track" d={barPath(0, 0, Math.max(1, width), height, "both")} />}
        {total > 0 &&
          parts.map((part) => {
            const w = (part.value / total) * width;
            const at = x;
            x += w;
            if (w < 1) return null;
            const fits = w - 2 >= part.text.length * 7 + 12;
            return (
              <g key={part.key}>
                <title>{`${part.name}: ${part.text}`}</title>
                <path className="chart-part" data-kind={part.key} d={barPath(at, 0, Math.max(1, w - 2), height, "both")} />
                {fits && (
                  <text className="chart-part__text" data-kind={part.key} x={at + 8} y={height / 2 + 4}>
                    {part.text}
                  </text>
                )}
              </g>
            );
          })}
        {mark !== undefined && total > 0 && (
          <line className="chart-split__mark" x1={(mark.at / total) * width} x2={(mark.at / total) * width} y1={-2} y2={height + 2}>
            <title>{mark.text}</title>
          </line>
        )}
      </svg>
    </div>
  );
}

/** A key in a legend: a short swatch of a mark's colour, beside words in the text colour. */
export function Swatch({ kind }: { kind: string }) {
  return <span className="chart-swatch" data-kind={kind} aria-hidden="true" />;
}

/** One value as a thin bar on a track, for ranked rows: use by repository, by step, rounds of fixes. */
export function Meterline({ value, most }: { value: number; most: number }) {
  const share = most <= 0 ? 0 : Math.max(0, Math.min(1, value / most));
  return (
    <span className="chart-meterline" aria-hidden="true">
      <svg viewBox="0 0 100 8" preserveAspectRatio="none">
        <rect className="chart-meterline__track" x={0} y={0} width={100} height={8} rx={4} ry={4} />
        {share > 0 && <rect className="chart-meterline__fill" x={0} y={0} width={Math.max(2, share * 100)} height={8} rx={4} ry={4} />}
      </svg>
    </span>
  );
}
