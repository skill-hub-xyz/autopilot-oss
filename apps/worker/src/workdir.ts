import { mkdtemp } from "node:fs/promises";
import path from "node:path";

/**
 * A task's own work folder, as every task gets it: a new folder under AUTOPILOT_WORK_DIR (/work
 * in the image), the runner's, and closed to everybody else (mkdtemp makes it 0700). A step
 * that has another user work in it opens it for that user to pass through: a coding run for the
 * agent and the reviewer (runner.ts), a scan for the scanners' user (modes/scan.ts).
 */
export async function makeWorkDir(env: Readonly<Record<string, string | undefined>>): Promise<string> {
  return await mkdtemp(path.join(env.AUTOPILOT_WORK_DIR ?? "/work", "run-"));
}
