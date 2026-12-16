import {
  limitWindowPhrase,
  nearlyUsed,
  readPlanLimitView,
  shareWords,
  shownWindows,
  type PlanLimitView,
  type ShownWindow,
} from "@autopilot/core/screens";
import { apiGet } from "../../api/client";
import { useResource } from "../../api/resource";
import { Card } from "../../components/Card";
import { ageText } from "../../components/DataAge";
import { useNow } from "../../lib/hooks";

/**
 * The Claude plan's limit as the latest run read it (core's plan-limit.ts): Runners' "Claude
 * plan's limit" card, one meter per window the reading has, and the Send sheet's one calm line
 * when a window is nearly used up. Only on a subscription: paid by the token, there is no plan
 * window, and neither shows. Between runs nothing asks the plan, so the card says how old the
 * reading is, and a window whose reset has passed since says "Reset", never a stale share.
 * No budget, no cap, no warning: what the plan said, nothing more.
 */

export const PLAN_LIMIT_PATH = "/api/usage/limit";

/** The limit changes only when a run ends: read again every few minutes, and after every action. */
const REFRESH_MS = 5 * 60_000;

const isView = (body: unknown): body is PlanLimitView => readPlanLimitView(body) !== null;

export function usePlanLimit() {
  return useResource(PLAN_LIMIT_PATH, async (signal) => readPlanLimitView(await apiGet(PLAN_LIMIT_PATH, isView, signal))!, {
    refreshMs: REFRESH_MS,
  });
}

const HOUR = 3_600_000;

/** "today at 3 PM", "tomorrow at 9:30 AM", "Tuesday 9 AM": in the reader's own clock. */
export function whenWords(ms: number, now: number): string {
  const at = new Date(ms);
  const clock = at.toLocaleTimeString("en-US", { hour: "numeric", minute: at.getMinutes() === 0 ? undefined : "2-digit" });
  const day = (t: number) => new Date(t).toDateString();
  if (day(ms) === day(now)) return `today at ${clock}`;
  if (day(ms) === day(now + 24 * HOUR)) return `tomorrow at ${clock}`;
  if (day(ms) === day(now - 24 * HOUR)) return `yesterday at ${clock}`;
  if (Math.abs(ms - now) < 6 * 24 * HOUR) return `${at.toLocaleDateString("en-US", { weekday: "long" })} ${clock}`;
  return `${at.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${clock}`;
}

/** "As of the last run, 20 min ago". */
export function readingAgeWords(at: number, now: number): string {
  const age = ageText(now - at);
  return `As of the last run, ${age === "just now" ? age : `${age} ago`}`;
}

function Meter({ window: w, now }: { window: ShownWindow; now: number }) {
  const shown = w.resetSince || w.share === null ? 0 : Math.max(0, Math.min(1, w.share));
  const value = w.resetSince ? "Reset" : w.share === null ? "Share not given" : `${shareWords(w.share)} used`;
  const reset =
    w.resetsAt === null
      ? "Its reset time was not given"
      : w.resetSince
        ? `Reset ${whenWords(w.resetsAt, now)}: the next run reads it afresh`
        : `Resets ${whenWords(w.resetsAt, now)}`;
  return (
    <div className="plan-meter__window">
      <div className="plan-meter__head">
        <span className="plan-meter__name">{w.label}</span>
        <strong className="plan-meter__value">{value}</strong>
      </div>
      <span
        className="plan-meter__track"
        role="meter"
        aria-label={`${w.label} limit`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(shown * 100)}
      >
        <svg viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true">
          <rect className="plan-meter__rail" x={0} y={0} width={100} height={8} rx={4} ry={4} />
          {shown > 0 && <rect className="plan-meter__fill" x={0} y={0} width={Math.max(2, shown * 100)} height={8} rx={4} ry={4} />}
        </svg>
      </span>
      <span className="caption">{reset}</span>
    </div>
  );
}

const CARRIES_ON = "A run that reaches the limit waits and carries on by itself at the reset.";

/** The card's body for a view: null when there is no card (paid by the token). */
export function PlanLimitBody({ view, now }: { view: PlanLimitView; now: number }) {
  if (view.billing !== "subscription") return null;
  if (!view.read) return <p className="caption">The plan's limit could not be read. It shows again with the page's next read.</p>;
  const { reading } = view;
  if (reading === null) {
    return <p className="caption">{`No run has read the plan's limit yet. Each run reads it as it works, and it shows here once the run ends. ${CARRIES_ON}`}</p>;
  }
  const windows = shownWindows(reading, now);
  return (
    <div className="plan-meter">
      {windows.length === 0 ? (
        <p className="caption">The last run's reading named no window of the plan.</p>
      ) : (
        windows.map((one) => <Meter key={one.name} window={one} now={now} />)
      )}
      <p className="caption">{`${readingAgeWords(reading.at, now)}. ${CARRIES_ON}`}</p>
    </div>
  );
}

/** Runners' side column: nothing until read, and nothing when paid by the token. */
export function PlanLimitCard() {
  const limit = usePlanLimit();
  const now = useNow();
  const view = limit.data;
  if (view === null) {
    if (limit.error === null) return null;
    return (
      <Card title="Claude plan's limit">
        <p className="caption">The plan's limit could not be read. It shows again with the page's next read.</p>
      </Card>
    );
  }
  if (view.billing !== "subscription") return null;
  return (
    <Card title="Claude plan's limit">
      <PlanLimitBody view={view} now={now} />
    </Card>
  );
}

/** The Send sheet's one line: only on a subscription, and only when a window is at least 90% used. */
export function nearLimitWords(view: PlanLimitView | null, now: number): string | null {
  if (view === null || view.billing !== "subscription") return null;
  const near = nearlyUsed(view.reading, now);
  if (near === null || near.share === null) return null;
  const resets = near.resetsAt === null ? "" : ` and resets ${whenWords(near.resetsAt, now)}`;
  return `The plan's ${limitWindowPhrase(near.name)} limit is ${shareWords(near.share)} used${resets}. A run that reaches it waits and carries on by itself.`;
}

export function NearLimitLine() {
  const limit = usePlanLimit();
  const now = useNow();
  const line = nearLimitWords(limit.data, now);
  return line === null ? null : <p className="send-sheet__limit">{line}</p>;
}
