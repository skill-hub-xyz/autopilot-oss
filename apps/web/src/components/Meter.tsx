import "./meter.css";

/**
 * How much of something is in use: the agent slots, for one. Said in words and as a bar. A
 * `total` of null is no limit: there is nothing to fill, so it says how many are in use and that
 * nothing limits them, and draws no bar.
 */
export function Meter({ label, used, total, note }: { label: string; used: number; total: number | null; note?: string }) {
  if (total === null) {
    return (
      <div className="meter">
        <div className="meter__line">
          <span className="meter__label">{label}</span>
          <span className="meter__value">{used} · no limit</span>
        </div>
        {note !== undefined && <span className="meter__note">{note}</span>}
      </div>
    );
  }
  const share = total > 0 ? Math.min(1, Math.max(0, used / total)) : 0;
  return (
    <div className="meter">
      <div className="meter__line">
        <span className="meter__label">{label}</span>
        <span className="meter__value">
          {used} of {total}
        </span>
      </div>
      <div
        className="meter__track"
        role="meter"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={total}
        aria-valuenow={used}
        aria-valuetext={`${used} of ${total}`}
      >
        <progress className="meter__fill" max={1} value={share} aria-hidden="true" />
      </div>
      {note !== undefined && <span className="meter__note">{note}</span>}
    </div>
  );
}
