import type { HomeData, Status } from "../api/types";
import { plural } from "../lib/format";
import { statusLabel } from "../lib/labels";
import { StatusPill } from "./StatusPill";
import "./pipeline-strip.css";

/**
 * The tickets counted by status, one segment each. A segment is a filter:
 * pressing it selects its status, pressing it again clears the selection.
 */
export function PipelineStrip({
  segments,
  selected,
  onSelect,
}: {
  segments: HomeData["pipeline"];
  selected: Status | null;
  onSelect: (status: Status | null) => void;
}) {
  return (
    <div className="pipeline" role="group" aria-label="Filter tickets by status">
      {segments.map(({ status, count }) => (
        <button
          key={status}
          type="button"
          className="pipeline__segment"
          aria-label={`${statusLabel(status)}, ${plural(count, "ticket")}`}
          aria-pressed={selected === status}
          onClick={() => onSelect(selected === status ? null : status)}
        >
          <StatusPill status={status} variant="dot" />
          <span className="pipeline__count">{count}</span>
        </button>
      ))}
    </div>
  );
}

const SKELETON_SEGMENTS = 8;

/** The strip's outline, shown while the counts load. */
export function PipelineSkeleton() {
  return (
    <div className="pipeline" aria-hidden="true">
      {Array.from({ length: SKELETON_SEGMENTS }, (_, index) => (
        <div key={index} className="pipeline__placeholder">
          <span className="skeleton" />
          <span className="skeleton" />
        </div>
      ))}
    </div>
  );
}
