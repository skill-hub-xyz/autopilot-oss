import { chmod, mkdir } from "node:fs/promises";
import path from "node:path";
import { isModelId, isRecord } from "@autopilot/core";
import { UsageTally, withUsage } from "../usage";
import { failed, tryClaude, type Tried } from "./connector-test";
import type { TaskContext } from "./index";

/**
 * The check of a model an admin asked to add (Settings, Models; task kind model-check): the
 * test's own call to Claude, the same code, on that model at low effort, through the sign-in a
 * run uses. Its input is the model's id, from the control function. It asks Claude only, for one
 * word; what Claude said goes back, cleaned of every secret: when it failed, the lab's own reason.
 * Its use is handed in as the test's (connector_test).
 */
export async function runModelCheck(ctx: TaskContext): Promise<number> {
  const { log, events } = ctx;
  events.emit({ kind: "run", title: "Started the check of a model", doing: "Asking Claude for one word" });
  const input = await ctx.control.input();
  const model = isRecord(input) ? input.model : undefined;
  const usage = new UsageTally();
  let claude: Tried;
  if (!isModelId(model)) {
    claude = { ok: false, detail: "The control function named no model to check." };
  } else {
    await chmod(ctx.workDir, 0o755);
    const folder = path.join(ctx.workDir, "claude");
    await mkdir(folder, { mode: 0o755 });
    claude = await tryClaude(ctx, folder, usage, { step: "connector_test", model, effort: "low" }).catch((error: unknown) => failed(ctx, error));
  }
  log.step(`Claude on ${typeof model === "string" ? model : "no model"}: ${claude.ok ? "answered" : claude.detail}`);
  await ctx.control.result(withUsage({ claude }, usage));
  events.emit({
    kind: "end",
    title: claude.ok ? "Claude answered on the model" : "The check failed",
    ...(claude.ok ? {} : { note: claude.detail }),
    status: claude.ok ? "done" : "failed",
    ...(claude.ok ? {} : { bad: true }),
    doing: "",
  });
  return claude.ok ? 0 : 1;
}
