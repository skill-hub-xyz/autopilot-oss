import { useEffect, useRef, useState } from "react";
import { ChevronDownIcon } from "../../components/icons";
import { listedKeys } from "./Queue";
import { WaitPicker } from "./WaitPicker";
import "./queue.css";

/**
 * Start after, on the Send sheet: a pill beside Model and Effort that opens a list of the team's
 * tickets to tick. Nothing ticked, the ticket starts now, as it always has; one or more ticked,
 * it waits in the Queue until each of them has merged, then starts by itself.
 */
export function StartAfter({
  forKey,
  picked,
  onChange,
  disabled = false,
}: {
  forKey: string;
  picked: readonly string[];
  onChange(next: readonly string[]): void;
  disabled?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: PointerEvent) => {
      if (root.current !== null && !root.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  return (
    <span className="start-after" ref={root}>
      <button
        type="button"
        className="start-after__pill"
        data-set={picked.length > 0 || undefined}
        aria-expanded={open}
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => setOpen(!open)}
      >
        {picked.length === 0 ? "Start after: nothing" : `Start after ${picked.join(", ")}`}
        <ChevronDownIcon />
      </button>
      {open && (
        <WaitPicker
          forKey={forKey}
          picked={picked}
          label={`What ${forKey} starts after`}
          note={picked.length === 0 ? "Tick nothing to start it now." : `It starts once ${listedKeys(picked)} ${picked.length === 1 ? "has" : "have"} merged.`}
          onToggle={(key, on) => onChange(on ? [...picked, key] : picked.filter((one) => one !== key))}
          onClose={() => setOpen(false)}
        />
      )}
    </span>
  );
}

/** Under the pills, once something is ticked: what the ticket will do, in one line. */
export function startAfterLine(picked: readonly string[]): string | null {
  if (picked.length === 0) return null;
  return `Waits for ${listedKeys(picked)} to merge, then starts by itself. It shows in the Queue meanwhile.`;
}
