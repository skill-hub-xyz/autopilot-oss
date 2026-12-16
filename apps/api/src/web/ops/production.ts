import type { SourceState } from "@autopilot/core";
import type {
  AmplifyJob,
  ApiService,
  CheckerCounts,
  TargetCounts,
  UptimeRead,
} from "@autopilot/connectors/aws-readonly";
import { safeReason } from "../../errors";
import type { Deps } from "../../ports";
import { applyProductionSeed } from "../settings/install-seed";

/**
 * Production, read through the read-only role: the API on ECS, its targets and its health
 * check, and the website on Amplify with its own health check. Each part is read on its own:
 * one that fails keeps its last answer, and the rest are still shown.
 */

export const PRODUCTION_TTL_MS = 60_000;
export const UPTIME_DAYS = 7;
/** The branch Amplify builds production from. */
export const WEB_BRANCH = "main";
const AMPLIFY_JOBS = 25;

export interface ProductionRead {
  apiService: ApiService | null;
  apiTargets: TargetCounts | null;
  apiCheckers: CheckerCounts | null;
  apiUptime: UptimeRead | null;
  webJobs: AmplifyJob[] | null;
  webCheckers: CheckerCounts | null;
  webUptime: UptimeRead | null;
  /** The parts whose last read failed: what is shown for them is older. */
  failedParts: string[];
  /** When each part's answer was read, in ms: a part whose read failed keeps its older one. */
  readAt: Partial<Record<Part, number>>;
}

export type Part = Exclude<keyof ProductionRead, "failedParts" | "readAt">;

/**
 * Production as it is now, or as it was a minute ago. Off until the read-only role is set.
 * `lastFailed`: the last read failed as a whole, so all that is shown is from before.
 */
export async function readProduction(
  deps: Deps,
  what: string,
): Promise<{ value: ProductionRead | null; state: SourceState; lastFailed: boolean }> {
  const ops = deps.ui.ops;
  const reader = ops.production;
  // Without AWS credentials nothing on AWS is read, and the page says so (runtime.ts).
  if (ops.awsCredentials === false) return { value: null, state: { at: null, failed: false, off: true, why: "no-aws-credentials" }, lastFailed: false };
  if (!reader) return { value: null, state: { at: null, failed: false, off: true }, lastFailed: false };
  const slot = ops.memory.production;
  const now = deps.now();
  await slot.read(
    now,
    PRODUCTION_TTL_MS,
    async () => {
      // Production's cluster, from the install seed when the install sets no variable for it.
      await applyProductionSeed(deps);
      const reads: Record<Part, () => Promise<unknown>> = {
        apiService: () => reader.apiService(),
        apiTargets: () => reader.apiTargets(),
        apiCheckers: () => reader.checkersNow("api"),
        apiUptime: () => reader.uptime("api", UPTIME_DAYS, now),
        webJobs: () => reader.amplifyJobs(WEB_BRANCH, AMPLIFY_JOBS),
        webCheckers: () => reader.checkersNow("web"),
        webUptime: () => reader.uptime("web", UPTIME_DAYS, now),
      };
      const parts = Object.keys(reads) as Part[];
      const answers = await Promise.allSettled(parts.map((part) => reads[part]()));
      if (answers.every((answer) => answer.status === "rejected")) {
        throw (answers[0] as PromiseRejectedResult).reason;
      }
      const prior = slot.value;
      const failedParts: string[] = [];
      const readAt: Partial<Record<Part, number>> = {};
      const read: Record<string, unknown> = { failedParts, readAt };
      parts.forEach((part, index) => {
        const answer = answers[index]!;
        if (answer.status === "fulfilled") {
          read[part] = answer.value;
          readAt[part] = now;
          return;
        }
        failedParts.push(part);
        read[part] = prior?.[part] ?? null;
        const before = prior?.readAt[part];
        if (before !== undefined) readAt[part] = before;
        deps.recent.note(what, `Production's ${part} could not be read: ${safeReason(answer.reason)}`);
      });
      return read as unknown as ProductionRead;
    },
    (error) => deps.recent.note(what, `Production could not be read: ${safeReason(error)}`),
  );
  const state = slot.state();
  return {
    value: slot.value,
    state: { ...state, failed: state.failed || (slot.value?.failedParts.length ?? 0) > 0 },
    lastFailed: slot.failedAt !== null,
  };
}
