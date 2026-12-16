const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * How long ago an ISO 8601 time was: "just now", "5 min", "3 h", "2 d".
 * A time in the future reads as "just now". A time that cannot be read gives "".
 */
export function formatAge(iso: string, now: number): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const elapsed = now - then;
  if (elapsed < MINUTE) return "just now";
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)} min`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)} h`;
  return `${Math.floor(elapsed / DAY)} d`;
}

/** The same age inside a sentence: "just now", "5 min ago". */
export function formatAgo(iso: string, now: number): string {
  const age = formatAge(iso, now);
  return age === "" || age === "just now" ? age : `${age} ago`;
}

/** Up to two initials from a name or a login: "Sample Person" and "sample-person" give "SP". */
export function initials(name: string | null, max = 2): string {
  if (name === null) return "";
  return name
    .split(/[\s._-]+/)
    .filter((part) => part !== "")
    .slice(0, max)
    .map((part) => (Array.from(part)[0] ?? "").toUpperCase())
    .join("");
}

/** "1 ticket", "3 tickets". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
