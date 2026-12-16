import { useEffect, useState } from "react";
import "./data-age.css";

const TICK_MS = 10_000;

/** "just now", "20 s", "3 min", "2 h", "4 d". */
export function ageText(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.round(hours / 24)} d`;
}

/**
 * How old a region's data is, kept up to date while the page is open. Every region says
 * this. When the last refresh failed, it says that too: the data shown is the last that came.
 * While the region is read again and again for a change that is on its way, as after an action
 * (api/actions.tsx), it says Updating instead of an age.
 */
export function DataAge({
  at,
  failed = false,
  updating = false,
  now = Date.now,
}: {
  /** When the data was read, in ms or as ISO 8601. Null: never. */
  at: number | string | null;
  /** The last try to refresh it failed. */
  failed?: boolean;
  /** It is being read again until a change shows. */
  updating?: boolean;
  now?: () => number;
}) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => tick((n) => n + 1), TICK_MS);
    return () => window.clearInterval(timer);
  }, []);
  const time = typeof at === "string" ? Date.parse(at) : at;
  if (time === null || Number.isNaN(time)) {
    return <span className="data-age">{failed ? "Could not load" : "Loading"}</span>;
  }
  const age = ageText(now() - time);
  return (
    <span className="data-age" data-failed={failed ? "" : undefined} data-updating={updating ? "" : undefined}>
      {updating ? "Updating" : age === "just now" ? "Data just now" : `Data ${age} old`}
      {failed && " · could not refresh"}
    </span>
  );
}
