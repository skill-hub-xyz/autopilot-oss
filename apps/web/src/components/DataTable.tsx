import { useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import { navigate } from "../lib/router";
import "./data-table.css";

export interface Column<Row> {
  /** A name for the column, unique within its table. */
  key: string;
  /** Words, as a rule; a control (a box that ticks every row) where the column is for one. */
  header: ReactNode;
  /** "fill" takes the room the other columns leave and cuts long text short. */
  width?: "fit" | "fill";
  cell: (row: Row) => ReactNode;
}

/**
 * A real table. Rows are 44 high. While the page scrolls, its header stays under the top bar.
 * When the table is wider than its place, as in a narrow window, it scrolls sideways in its own
 * box, and the header then stays at the table's top: a box that scrolls would hold a header that
 * follows the page a top bar's height down, over the first rows.
 * While the rows load, pass `skeletonRows`: grey bars stand where the text will be.
 * A row that opens a page (`rowLink`) opens it when pressed anywhere. It must hold a link to that
 * page as well: the keyboard and screen readers reach the page through it, and a new tab too.
 */
export function DataTable<Row>({
  caption,
  columns,
  rows,
  rowKey,
  emptyLine,
  skeletonRows = 0,
  rowLink,
}: {
  /** Names the table for screen readers. It is not drawn. */
  caption: string;
  columns: Column<Row>[];
  rows: Row[];
  rowKey: (row: Row) => string;
  /** Shown in place of rows when there are none. */
  emptyLine?: string;
  skeletonRows?: number;
  /** The page a row opens, as an address of this app. */
  rowLink?: (row: Row) => string;
}) {
  const loading = skeletonRows > 0;
  const box = useRef<HTMLDivElement>(null);
  const sideways = useSideways(box);
  return (
    <div ref={box} className="data-table-box" data-sideways={sideways || undefined}>
      <table className="data-table" aria-busy={loading || undefined}>
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key} scope="col" data-width={column.width}>
                {column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {loading &&
            Array.from({ length: skeletonRows }, (_, index) => (
              <tr key={index} aria-hidden="true">
                {columns.map((column) => (
                  <td key={column.key} data-width={column.width}>
                    <span className="skeleton" />
                  </td>
                ))}
              </tr>
            ))}
          {!loading && rows.length === 0 && (
            <tr>
              <td className="data-table__empty" colSpan={columns.length}>
                {emptyLine}
              </td>
            </tr>
          )}
          {!loading &&
            rows.map((row) => (
              <tr
                key={rowKey(row)}
                className="data-table__row"
                data-link={rowLink === undefined ? undefined : ""}
                onClick={rowLink === undefined ? undefined : (event) => openRow(event, rowLink(row))}
              >
                {columns.map((column) => (
                  <td key={column.key} data-width={column.width}>
                    {column.cell(row)}
                  </td>
                ))}
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}

/** What a press on a row may be meant for instead: a control of its own, or words being chosen. */
const OWN_PRESS = "a, button, input, select, textarea, label, summary, [role='button'], [tabindex]";

/** Opens a row's page, unless the press was on a control in it, or chose words to copy. */
function openRow(event: MouseEvent<HTMLTableRowElement>, path: string): void {
  if (event.defaultPrevented || event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (event.target instanceof Element && event.target.closest(OWN_PRESS) !== null) return;
  if (window.getSelection()?.isCollapsed === false) return;
  navigate(path);
}

/** Whether the table is wider than its box, as it is again whenever either changes size. */
function useSideways(box: RefObject<HTMLDivElement | null>): boolean {
  const [sideways, setSideways] = useState(false);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const measure = () => setSideways(element.scrollWidth > element.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (element.firstElementChild) observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, [box]);
  return sideways;
}
