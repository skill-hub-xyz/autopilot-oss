import { ChevronDownIcon } from "./icons";
import "./pill-select.css";

export interface PillOption {
  value: string;
  label: string;
  /** Shown, and not to be picked. */
  disabled?: boolean;
}

/**
 * A small pill-shaped choice: the model, effort and skill on the Send sheet, the backlog's
 * filters. A native select, so the keyboard and screen readers work as they do everywhere;
 * `label` names it for them, as the pill shows only what is picked. The browser's own arrow
 * is replaced by the app's chevron, inside the pill's padding.
 */
export function PillSelect({
  label,
  value,
  options,
  onChange,
  disabled = false,
}: {
  label: string;
  value: string;
  options: readonly PillOption[];
  onChange(value: string): void;
  disabled?: boolean;
}) {
  return (
    <span className="pill-select">
      <select
        className="pill-select__control"
        aria-label={label}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
      <span className="pill-select__chevron" aria-hidden="true">
        <ChevronDownIcon />
      </span>
    </span>
  );
}
