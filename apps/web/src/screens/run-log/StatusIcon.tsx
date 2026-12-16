import type { CiStatus } from "../../api/types";
import { ciOf } from "../runners/status";

/**
 * How a job or a step went, as GitHub marks them: a tick, a cross, a turning ring while it runs.
 * Each is its own shape, so none is told by colour alone, and each is named for screen readers.
 */
export function StatusIcon({ status }: { status: CiStatus }) {
  const label = ciOf(status).label;
  return (
    <span className="status-icon" data-status={status} role="img" aria-label={label} title={label}>
      <svg viewBox="0 0 16 16" aria-hidden="true">
        {shapeOf(status)}
      </svg>
    </span>
  );
}

function shapeOf(status: CiStatus) {
  switch (status) {
    case "passed":
    case "fixed":
      return (
        <>
          <circle className="status-icon__ground" cx="8" cy="8" r="7" />
          <path className="status-icon__mark" d="M4.8 8.3 7 10.4l4.2-4.6" />
        </>
      );
    case "failed":
      return (
        <>
          <circle className="status-icon__ground" cx="8" cy="8" r="7" />
          <path className="status-icon__mark" d="m5.6 5.6 4.8 4.8m0-4.8-4.8 4.8" />
        </>
      );
    case "running":
      return (
        <>
          <circle className="status-icon__track" cx="8" cy="8" r="6" />
          <path className="status-icon__arc" d="M8 2a6 6 0 0 1 6 6" />
        </>
      );
    case "needs_input":
      return (
        <>
          <circle className="status-icon__ground" cx="8" cy="8" r="7" />
          <path className="status-icon__mark" d="M8 4.6v4.2M8 11.2v.2" />
        </>
      );
    case "skipped":
      return (
        <>
          <circle className="status-icon__ring" cx="8" cy="8" r="6" />
          <path className="status-icon__line" d="m4 12 8-8" />
        </>
      );
    case "cancelled":
      return (
        <>
          <circle className="status-icon__ground" cx="8" cy="8" r="7" />
          <path className="status-icon__mark" d="M5.2 8h5.6" />
        </>
      );
    case "queued":
    case "unknown":
    default:
      return <circle className="status-icon__ring" cx="8" cy="8" r="6" />;
  }
}
