import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import { CHECK_MODEL } from "../claude-access";
import { UsageTally, withUsage } from "../usage";
import { failed, tryClaude } from "./connector-test";
import type { TaskContext } from "./index";

/**
 * The read of the plan (the Usage page's fresh read, task kind plan-read): the test's own call to
 * Claude, the same code, on the cheapest model at low effort, recorded as its own step. A plan
 * reading comes with Claude Code's first answer on a subscription; it goes back in the call's use,
 * with how Claude signed in. When none came, one plain line says why.
 */
export async function runPlanRead(ctx: TaskContext): Promise<number> {
  const { log, events } = ctx;
  events.emit({ kind: "run", title: "Started a read of the plan's limit", doing: "Asking Claude for one word" });
  await ctx.control.input();
  await chmod(ctx.workDir, 0o755);
  const folder = path.join(ctx.workDir, "claude");
  await mkdir(folder, { mode: 0o755 });
  const usage = new UsageTally();
  const claude = await tryClaude(ctx, folder, usage, { step: "plan_read", model: CHECK_MODEL, effort: "low" }).catch((error: unknown) => failed(ctx, error));
  const read = usage.all().some((one) => (one.limits ?? []).length > 0);
  const why = read ? null : claude.ok ? "Claude answered, but the plan sent no reading." : claude.detail;
  log.step(read ? "The plan's limit was read" : `The plan's limit was not read: ${why}`);
  await ctx.control.result(withUsage(why === null ? {} : { failed: why }, usage));
  events.emit({
    kind: "end",
    title: read ? "Read the plan's limit" : "The plan's limit was not read",
    ...(why === null ? {} : { note: why }),
    status: read ? "done" : "failed",
    ...(read ? {} : { bad: true }),
    doing: "",
  });
  return read ? 0 : 1;
}
