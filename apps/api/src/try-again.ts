import type { Deps } from "./ports";

/**
 * A write that failed, tried again: the daily sums, the plan's readings and a run's record are
 * lost for good when one write fails, as a result handed in again finds itself kept elsewhere.
 * FAILED_TRIES tries in all, waiting FAILED_WAIT_MS, then twice that, between them: under 4 s of
 * waits, well inside the function's 60 s. The last failure is thrown.
 */
export const FAILED_TRIES = 3;
export const FAILED_WAIT_MS = 1_000;

export async function triedAgain<T>(deps: Pick<Deps, "sleep">, once: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await once();
    } catch (error) {
      if (attempt >= FAILED_TRIES) throw error;
      await deps.sleep(FAILED_WAIT_MS * attempt);
    }
  }
}
