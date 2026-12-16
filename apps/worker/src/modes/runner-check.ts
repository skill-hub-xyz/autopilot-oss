import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@autopilot/core";
import { isBucketUrl, type TaskControlPort } from "../control";
import { uploadTo, type Upload } from "../security/data-files";
import { sharedDirOf } from "../steps/shared";
import type { TaskContext } from "./index";

/**
 * Test the runner (Runners, admins only): what a run needs of the machine it is started on,
 * checked by a worker started as a run's is, then reported. It reads no repository, and runs
 * neither Claude Code nor Codex: whether Claude's token was given is said, never tried.
 *
 * - Saves disk: a file is written to the shared disk and removed again.
 * - Autopilot's files: a few known bytes uploaded to the address the input gives; the control
 *   function reads them back.
 * - Tools in the image: git, node, Claude Code and Codex on the runner's path, and the users the
 *   runner keeps them apart with.
 * - Claude Code's token: given or not.
 *
 * It is run before the worker asks for a Claude token at all (main.ts), so an install with no
 * token saved yet can still test its runner.
 */

export interface RunnerCheckInput {
  control: Pick<TaskControlPort, "input" | "result">;
  log: { step(message: string): void };
  env: Readonly<Record<string, string | undefined>>;
  /** Whether a Claude token was given, read before main.ts took it out of the environment. */
  claudeTokenGiven: boolean;
  /** The runner's path for the programs it starts. */
  path: string;
  /** Whether the image's separate users are set up, and the runner is root. */
  usersReady: boolean;
  upload?: Upload;
  /** Whether a file can be run: injected in tests. */
  canRun?: (file: string) => Promise<boolean>;
}

type Step = { id: "saves" | "files" | "tools" | "claude"; ok: boolean; detail: string };

const TOOLS = [
  ["git", "git"],
  ["node", "Node"],
  ["claude", "Claude Code"],
  ["codex", "Codex"],
] as const;

const runnable = (file: string) =>
  access(file, constants.X_OK).then(
    () => true,
    () => false,
  );

const reason = (error: unknown) => (error instanceof Error ? error.message : "unknown error").slice(0, 200);

async function checkSaves(env: RunnerCheckInput["env"]): Promise<Step> {
  const dir = sharedDirOf(env);
  if (dir === null) return { id: "saves", ok: false, detail: "No saves disk is mounted: a run's work is lost if its worker stops." };
  const file = path.join(dir, `.runner-check-${randomBytes(6).toString("hex")}`);
  try {
    await writeFile(file, "autopilot\n", { flag: "wx", mode: 0o600 });
    await rm(file, { force: true });
    return { id: "saves", ok: true, detail: `Writable at ${dir}` };
  } catch (error) {
    return { id: "saves", ok: false, detail: `Not writable at ${dir}: ${reason(error)}` };
  }
}

async function checkFiles(given: unknown, env: RunnerCheckInput["env"], upload: Upload | undefined): Promise<Step> {
  if (!isRecord(given) || typeof given.text !== "string" || !isRecord(given.upload)) {
    return { id: "files", ok: false, detail: "Autopilot gave no address to upload to." };
  }
  const { url, contentType, bytes } = given.upload;
  if (typeof url !== "string" || !isBucketUrl(url, env) || typeof contentType !== "string" || typeof bytes !== "number") {
    return { id: "files", ok: false, detail: "The upload address is not one of Autopilot's." };
  }
  const body = Buffer.from(given.text, "utf8");
  if (body.length !== bytes) return { id: "files", ok: false, detail: "The upload address is for another size." };
  try {
    await uploadTo({ url, contentType, bytes }, body, { ...(upload ? { upload } : {}), timeoutMs: 30_000 });
    return { id: "files", ok: true, detail: "An upload was taken" };
  } catch (error) {
    return { id: "files", ok: false, detail: reason(error) };
  }
}

async function checkTools(input: RunnerCheckInput): Promise<Step> {
  const canRun = input.canRun ?? runnable;
  const missing: string[] = [];
  for (const [command, name] of TOOLS) {
    const found = await Promise.all(input.path.split(":").filter(Boolean).map((dir) => canRun(path.join(dir, command))));
    if (!found.some(Boolean)) missing.push(name);
  }
  if (!input.usersReady) missing.push("the agent's and the reviewer's users");
  return missing.length === 0
    ? { id: "tools", ok: true, detail: "git, Node, Claude Code and Codex, and the users that keep them apart" }
    : { id: "tools", ok: false, detail: `Missing: ${missing.join(", ")}` };
}

export async function runRunnerCheck(input: RunnerCheckInput): Promise<number> {
  const { control, log } = input;
  log.step("Testing the runner: no repository is read, and neither Claude nor Codex is asked anything.");
  let given: unknown;
  try {
    given = await control.input();
  } catch (error) {
    log.step(`Autopilot could not be reached: ${reason(error)}`);
    return 1;
  }
  log.step("Reached Autopilot");
  const steps: Step[] = [
    await checkSaves(input.env),
    await checkFiles(given, input.env, input.upload),
    await checkTools(input),
    input.claudeTokenGiven
      ? { id: "claude", ok: true, detail: "Given to the worker, as runs get it" }
      : { id: "claude", ok: false, detail: "Not saved yet: runs need it. Add it in Settings, Connectors." },
  ];
  for (const step of steps) log.step(`${step.id}: ${step.ok ? "ok" : "not ok"}. ${step.detail}`);
  const controlUrl = (input.env.AUTOPILOT_CONTROL_URL ?? "").replace(/\/+$/, "");
  try {
    await control.result({ control: controlUrl, steps });
  } catch (error) {
    log.step(`The report could not be sent: ${reason(error)}`);
    return 1;
  }
  // On Kubernetes a saves disk is the install's choice (the Helm chart's saves.enabled): with none
  // mounted, the report says so, Autopilot shows it as a note, and the job still ends as passed.
  const savesChosenOff = input.env.AUTOPILOT_RUNTIME === "kubernetes" && sharedDirOf(input.env) === null;
  return steps.every((step) => step.ok || step.id === "claude" || (step.id === "saves" && savesChosenOff)) ? 0 : 1;
}

/** As a mode, for the list of modes: main.ts runs it before any sign-in, with what it read first. */
export const runnerCheckMode = (ctx: TaskContext) =>
  runRunnerCheck({
    control: ctx.control,
    log: ctx.log,
    env: process.env,
    claudeTokenGiven: true,
    path: ctx.path,
    usersReady: true,
  });
