/**
 * The Usage page's words for its figures. A number and its unit never part at the end of a line.
 */

const HOUR = 3_600_000;

/** "74%", of a share from 0 to 1. Under 1% but not none: "under 1%". */
export function pct(share: number): string {
  if (share > 0 && share < 0.005) return "under 1%";
  return `${Math.round(share * 100)}%`;
}

/**
 * Shares said together so their whole points add up to what they add up to (100 for a week's
 * parts): rounded down, the largest remainders get the points left. A part above zero and under
 * half a point says "under 1%".
 */
export function pctTogether(shares: readonly number[]): string[] {
  const points = shares.map((one) => Math.max(0, one) * 100);
  const whole = points.map(Math.floor);
  let left = Math.round(points.reduce((sum, one) => sum + one, 0)) - whole.reduce((sum, one) => sum + one, 0);
  const order = points.map((one, i) => ({ i, rest: one - Math.floor(one) })).sort((a, b) => b.rest - a.rest || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    whole[i]! += 1;
    left -= 1;
  }
  return shares.map((one, i) => (one > 0 && one < 0.005 ? "under 1%" : `${whole[i]}%`));
}

/** "45 m", "6.5 h", "31 h", "2 d 4 h". */
export function hoursText(hours: number): string {
  if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} m`;
  if (hours < 10) return `${Math.round(hours * 10) / 10} h`;
  if (hours < 48) return `${Math.round(hours)} h`;
  const days = Math.floor(hours / 24);
  const rest = Math.round(hours - days * 24);
  return rest === 0 ? `${days} d` : `${days} d ${rest} h`;
}

/** "11 Nov", from an ISO day or time. */
export const dayText = (iso: string) =>
  new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** "today at 3 PM", "tomorrow at 9 AM", "Saturday 7 PM": a time this week, in the reader's clock. */
export function whenText(ms: number, now: number): string {
  const at = new Date(ms);
  const clock = at.toLocaleTimeString("en-US", { hour: "numeric", minute: at.getMinutes() === 0 ? undefined : "2-digit" });
  const day = (t: number) => new Date(t).toDateString();
  if (day(ms) === day(now)) return `today at ${clock}`;
  if (day(ms) === day(now + 24 * HOUR)) return `tomorrow at ${clock}`;
  if (day(ms) === day(now - 24 * HOUR)) return `yesterday at ${clock}`;
  return `${at.toLocaleDateString("en-US", { weekday: "long" })} ${clock}`;
}

/** "8 PM", "12 AM": an hour of the day. */
export const hourText = (h: number) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? "AM" : "PM"}`;

/**
 * The waits by hour of the day, from UTC to the reader's own hours. A zone off the hour (such as
 * UTC+5:30) is taken to the hour it starts in.
 */
export function localHours(byHourUtc: readonly number[], offsetMinutes: number): number[] {
  const shift = Math.floor(-offsetMinutes / 60);
  return Array.from({ length: 24 }, (_, local) => byHourUtc[(((local - shift) % 24) + 24) % 24] ?? 0);
}

/**
 * The waits by hour of the day in the reader's own hours, each day's hours by that day's own
 * clock, so a clock change in the period moves no day but those after it. An answer from an
 * older control function has no hours by day: then all by today's clock (localHours).
 * `offsetAt` is the reader's offset at a time, in minutes, as Date's getTimezoneOffset.
 */
export function localWaitHours(
  waits: { byHourUtc: readonly number[]; byDay: readonly { day: string; byHour?: readonly number[] }[] },
  now: number,
  offsetAt: (ms: number) => number = (ms) => new Date(ms).getTimezoneOffset(),
): number[] {
  const byDay = waits.byDay;
  const whole = byDay.length > 0 && byDay.every((one) => Array.isArray(one.byHour) && one.byHour.length === 24);
  if (!whole) return localHours(waits.byHourUtc, offsetAt(now));
  const hours = Array.from({ length: 24 }, () => 0);
  for (const one of byDay) {
    const midnight = Date.parse(`${one.day}T00:00:00Z`);
    one.byHour!.forEach((ms, hour) => {
      if (typeof ms !== "number" || !(ms > 0)) return;
      const shift = Math.floor(-offsetAt(midnight + hour * HOUR) / 60);
      hours[(((hour + shift) % 24) + 24) % 24]! += ms;
    });
  }
  return hours;
}
