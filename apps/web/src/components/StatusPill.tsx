import type { Status } from "../api/types";
import { statusLabel, statusPulses, statusTone } from "../lib/labels";
import type { Tone } from "../lib/labels";
import "./status-pill.css";

/**
 * A state as a dot and a label, never as colour alone.
 * "pill" is the design system's tag: the state's light colour behind them. "dot" leaves it out, for
 * dense tables.
 */
export function StatusMark({
  tone,
  label,
  variant = "dot",
  pulse = false,
  count,
}: {
  tone: Tone;
  label: string;
  variant?: "pill" | "dot";
  pulse?: boolean;
  /** A number to show after the label, such as how many are waiting. */
  count?: number;
}) {
  return (
    <span className="status" data-tone={tone} data-variant={variant}>
      <span className="status__dot" data-pulse={pulse ? "" : undefined} aria-hidden="true" />
      <span className="status__label">{label}</span>
      {count !== undefined && <span className="status__count">{count}</span>}
    </span>
  );
}

/** A ticket's status. The dot pulses only while the agent is working. */
export function StatusPill({
  status,
  variant = "pill",
}: {
  status: Status;
  variant?: "pill" | "dot";
}) {
  return (
    <StatusMark
      tone={statusTone(status)}
      label={statusLabel(status)}
      variant={variant}
      pulse={statusPulses(status)}
    />
  );
}
