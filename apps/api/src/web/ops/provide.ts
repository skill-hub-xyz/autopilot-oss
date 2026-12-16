import { keyOfKind } from "./words";
import type { Health, ProductionSummary, ServiceRow } from "@autopilot/core";
import type { Deps } from "../../ports";
import { apiRow, iosRow, newestIosDelivery, websiteRow } from "./environments";
import { isIosWorkflow } from "./kinds";
import { readProduction, type Part, type ProductionRead } from "./production";
import { deliveryRuns } from "./releases";

/** What the ops area gives the rest of the app. Home's Production card reads it. */

/** Home does not wait longer than this for production: the card says it is not known instead. */
export const SUMMARY_WAIT_MS = 8_000;

const WHAT = "GET /api/home";

/** The parts of the production read each row's state comes from, and its health. */
const STATE_PARTS: Record<"api" | "website", Part[]> = { api: ["apiService"], website: ["webJobs"] };
const HEALTH_PARTS: Record<"api" | "website", Part[]> = {
  api: ["apiTargets", "apiCheckers"],
  website: ["webCheckers"],
};

/**
 * Whether a row's health may be shown: only as it is now. When the read it comes from failed
 * this time, what is kept is older, and the card would show it as now: it is not known instead.
 */
const healthShown = (key: "api" | "website", read: ProductionRead | null, lastFailed: boolean) =>
  !lastFailed && !HEALTH_PARTS[key].some((part) => read?.failedParts.includes(part));

function healthNow(row: ServiceRow, read: ProductionRead | null, lastFailed: boolean): Health {
  if (row.key !== "api" && row.key !== "website") return row.health;
  return healthShown(row.key, read, lastFailed) ? row.health : "unknown";
}

/**
 * When the card's answer is from: the oldest read of what it shows. Each row's state, which
 * shows a part's last answer even when its read failed this time; its health, when shown; and
 * the iOS app's deliveries as they were read, not the list of workflows, which is kept for
 * longer. Null when none of it was read.
 */
function stampOf(read: ProductionRead | null, lastFailed: boolean, iosReadAt: string | null): string | null {
  const shown = (["api", "website"] as const).flatMap((key) => [
    ...STATE_PARTS[key],
    ...(healthShown(key, read, lastFailed) ? HEALTH_PARTS[key] : []),
  ]);
  const times = shown.flatMap((part) => {
    const at = read?.readAt[part];
    return at === undefined ? [] : [at];
  });
  if (iosReadAt !== null) times.push(Date.parse(iosReadAt));
  return times.length === 0 ? null : new Date(Math.min(...times)).toISOString();
}

/**
 * Production's services, in short: the API, the website and the iOS app. Only what they need
 * is read: production through the read-only role, and the iOS workflow's newest delivery.
 * Null when none of it can be read, or the answer takes too long.
 */
export async function productionSummary(deps: Deps): Promise<ProductionSummary | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), SUMMARY_WAIT_MS);
  });
  const read = async (): Promise<ProductionSummary | null> => {
    const [production, ios] = await Promise.all([
      readProduction(deps, WHAT),
      deliveryRuns(deps, keyOfKind("mobile"), isIosWorkflow, WHAT),
    ]);
    const generatedAt = stampOf(production.value, production.lastFailed, ios.readAt);
    if (generatedAt === null) return null;
    const delivered = await newestIosDelivery(deps, ios.runs, WHAT);
    const rows = [
      apiRow(deps, production.value, production.state),
      websiteRow(deps, production.value, production.state),
      iosRow(delivered, ios.runs !== null),
    ];
    return {
      services: rows.map((row) => ({
        key: row.key,
        name: row.name,
        host: row.host,
        health: healthNow(row, production.value, production.lastFailed),
        state: row.state,
      })),
      generatedAt,
    };
  };
  try {
    return await Promise.race([read(), late]);
  } finally {
    clearTimeout(timer);
  }
}
