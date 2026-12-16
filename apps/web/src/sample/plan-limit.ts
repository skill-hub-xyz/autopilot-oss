import type { LimitReading, PlanLimitView } from "@autopilot/core/screens";
import type { SampleRoute } from "./registry";

/**
 * The Claude plan's limit as the latest run read it (GET /api/usage/limit), made up. Every figure
 * here is invented: a real reading is the owner's own. `?sample=` picks a case:
 * - none: a five-hour and a weekly window, read 37 minutes ago;
 * - `near`: the weekly window 92% used, so the Send sheet says so;
 * - `weekly`: a plan that reports the weekly window only;
 * - `reset`: the five-hour window has reset since the reading;
 * - `empty`: no run has read the limit yet;
 * - `unread`: the kept readings could not be read;
 * - `tokens`: Claude Code paid by the token: no card, no line.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function sampleReading(scenario: string | null, now: number): LimitReading {
  const at = now - 37 * MINUTE;
  const fiveHour = {
    name: "five_hour",
    share: scenario === "near" ? 0.41 : 0.65,
    resetsAt: scenario === "reset" ? now - 12 * MINUTE : now + 3 * HOUR + 20 * MINUTE,
    status: "allowed",
  };
  const weekly = {
    name: "seven_day",
    share: scenario === "near" ? 0.92 : 0.69,
    resetsAt: now + 3 * 24 * HOUR + 5 * HOUR,
    status: scenario === "near" ? "allowed_warning" : "allowed",
  };
  return {
    at,
    status: "allowed",
    limiting: scenario === "near" ? "seven_day" : "five_hour",
    windows: scenario === "weekly" ? [weekly] : [fiveHour, weekly],
  };
}

export function samplePlanLimit(scenario: string | null, now = Date.now()): PlanLimitView {
  if (scenario === "tokens") return { billing: "tokens", reading: null, read: true, from: null, fresh: { state: "idle", at: null, failed: null } };
  if (scenario === "unread") return { billing: "subscription", reading: null, read: false, from: null, fresh: { state: "idle", at: null, failed: null } };
  if (scenario === "empty") return { billing: "subscription", reading: null, read: true, from: null, fresh: { state: "idle", at: null, failed: null } };
  return { billing: "subscription", reading: sampleReading(scenario, now), read: true, from: null, fresh: { state: "idle", at: null, failed: null } };
}

export const PLAN_LIMIT_SAMPLES: readonly SampleRoute[] = [
  { method: "GET", path: "/api/usage/limit", answer: ({ scenario }) => ({ status: 200, body: samplePlanLimit(scenario) }) },
];
