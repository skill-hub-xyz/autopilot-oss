import { memo, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import type { LogMark } from "../../api/types";
import { ChevronDownIcon } from "../../components/icons";
import { LogText, type TextMark } from "../../components/LogText";
import { chunksOf, clockOf, lineAnchor, lineKey, shownRows, type LogRow, type StepRows } from "./derive";

/** A long step is drawn this many lines at a time, each part once it comes near the view. */
export const CHUNK_LINES = 100;

/** What a line's own mark says before its words, as GitHub's page says it. */
const LABEL: Partial<Record<LogMark, string>> = { error: "Error", warning: "Warning", notice: "Notice" };

/** What the lines of a step do when they are pressed. One object for the whole job, made once. */
export interface LineActions {
  /** Opens or closes the fold whose first line is at `index`. */
  toggleFold: (step: number, index: number) => void;
  /** A line's number was pressed: the line is the one the address names now. */
  pickLine: (step: number, n: number) => void;
  /** The address of a line: this page, this job, that line. */
  hrefOf: (step: number, n: number) => string;
}

const LineRow = memo(function LineRow({
  step,
  row,
  open,
  marks,
  targeted,
  times,
  actions,
}: {
  step: number;
  row: LogRow;
  /** For a fold's first line: whether the fold is open. */
  open: boolean;
  marks: TextMark[] | undefined;
  targeted: boolean;
  times: boolean;
  actions: LineActions;
}) {
  const { line } = row;
  const href = actions.hrefOf(step, line.n);
  const label = line.mark === undefined ? undefined : LABEL[line.mark];
  const onNumber = (event: MouseEvent<HTMLAnchorElement>) => {
    // A press with a modifier key is the browser's: a new tab, a new window.
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    actions.pickLine(step, line.n);
  };
  return (
    <div
      className="log-line"
      id={lineAnchor(step, line.n)}
      data-mark={line.mark}
      data-folded={row.fold === null ? undefined : ""}
      data-target={targeted ? "" : undefined}
    >
      {/* Out of the tab order: a step can have 2,000 lines. Screen readers still list them as links. */}
      <a className="log-line__n" href={href} tabIndex={-1} aria-label={`Line ${line.n}`} onClick={onNumber}>
        {line.n}
      </a>
      {times && (
        <span className="log-line__time">
          {line.at === undefined ? "" : <time dateTime={line.at}>{clockOf(line.at)}</time>}
        </span>
      )}
      {row.opens ? (
        <button
          type="button"
          className="log-line__fold"
          aria-expanded={open}
          onClick={() => actions.toggleFold(step, row.index)}
        >
          <ChevronDownIcon />
          <span className="log-line__text">
            <LogText text={line.text} marks={marks} />
          </span>
        </button>
      ) : (
        <span className="log-line__text">
          {label !== undefined && <span className="log-line__label">{label}: </span>}
          <LogText text={line.text} marks={marks} />
        </span>
      )}
      {line.meta !== undefined && line.meta !== "" && <span className="log-line__meta">{line.meta}</span>}
    </div>
  );
});

/**
 * A part of a long step. It is drawn at once when asked to be (`eager`), and otherwise once it
 * comes within a screen's height of the view: until then it stands as tall as its lines will.
 * A part once drawn stays drawn.
 */
function Chunk({ eager, root, children }: { eager: boolean; root: Element | null; children: () => ReactNode }) {
  const [seen, setSeen] = useState(eager);
  const box = useRef<HTMLDivElement>(null);
  const shown = seen || eager;
  useEffect(() => {
    if (shown) return;
    const element = box.current;
    if (element === null || typeof IntersectionObserver === "undefined") {
      setSeen(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setSeen(true);
          observer.disconnect();
        }
      },
      { root, rootMargin: "100% 0%" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [shown, root]);
  if (!shown) return <div ref={box} className="log-chunk" data-waiting="" aria-hidden="true" />;
  return <div className="log-chunk">{children()}</div>;
}

/**
 * The lines of one open step: numbered from 1 as GitHub numbers them, coloured as the log
 * colours them, with GitHub's groups as folds. A long step is drawn a part at a time, and
 * again only when what it shows changes: not on each tick of a running run's clock.
 */
export const StepLines = memo(function StepLines({
  step,
  rows,
  isOpen,
  marks,
  hitIndex,
  target,
  times,
  actions,
  root,
}: {
  step: number;
  rows: StepRows;
  /** Whether the fold whose first line is at an index is open. */
  isOpen: (index: number) => boolean;
  /** The search's marks, by line. */
  marks: ReadonlyMap<string, TextMark[]>;
  /** The line the search is on, by its index, when it is in this step. */
  hitIndex: number | null;
  /** The line the address names, by its number, when it is in this step. */
  target: number | null;
  times: boolean;
  actions: LineActions;
  /** What the lines scroll in. */
  root: Element | null;
}) {
  const shown = useMemo(() => shownRows(rows.rows, isOpen), [rows, isOpen]);
  const chunks = useMemo(() => chunksOf(shown, CHUNK_LINES), [shown]);
  const at = (find: (row: LogRow) => boolean) => {
    const position = shown.findIndex(find);
    return position === -1 ? -1 : Math.floor(position / CHUNK_LINES);
  };
  const targetChunk = target === null ? -1 : at((row) => row.line.n === target);
  const hitChunk = hitIndex === null ? -1 : at((row) => row.index === hitIndex);
  return (
    <>
      {chunks.map((chunk, index) => (
        <Chunk
          key={index}
          eager={index === 0 || index === chunks.length - 1 || index === targetChunk || index === hitChunk}
          root={root}
        >
          {() =>
            chunk.map((row) => (
              <LineRow
                key={row.index}
                step={step}
                row={row}
                open={row.opens && isOpen(row.index)}
                marks={marks.get(lineKey(step, row.index))}
                targeted={target === row.line.n}
                times={times}
                actions={actions}
              />
            ))
          }
        </Chunk>
      ))}
    </>
  );
});
