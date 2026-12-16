import {
  repositories,
  type ConnectorState,
  type ConnectorStatus,
  type ConnectorsData,
  type SetupItem,
  type SignInKind,
} from "@autopilot/core";
import { HttpError } from "@autopilot/connectors/http";
import { safeReason } from "../../errors";
import { runnerOf } from "../../setup";
import { loadHome } from "../../home";
import type { Deps, WebMemory } from "../../ports";
import { sinceChange } from "../../stamp";
import { claudeKindNow } from "../../usage-status";

/**
 * The connections Autopilot itself runs on, each asked live: Linear (the key, and whether a
 * webhook reaches Autopilot), GitHub (the app, and the repositories it is on), AWS (ECS).
 * Claude and Codex are used by the worker alone, with a token and a key this function cannot
 * read: they count once a run has shown them working (Home's notes), and Secrets Manager says
 * when the worker's secret that holds them last changed. It says nothing of an expiry, so
 * none is shown.
 *
 * One connection that cannot be asked is "unknown"; the others are still told.
 */

/** How long an answer is reused, so that a page opened twice asks once. */
export const CONNECTORS_TTL_MS = 30_000;
const kept = new WeakMap<WebMemory, { at: number; data: ConnectorsData }>();

/** The last answer this copy of the function gave, if any. */
export function keptConnectors(memory: WebMemory): { at: number; data: ConnectorsData } | undefined {
  return kept.get(memory);
}

const NOTE = "GET /api/settings/connectors";

/** A refusal of the credential, as opposed to a service that did not answer. */
function refused(error: unknown): boolean {
  if (error instanceof HttpError && (error.status === 401 || error.status === 403)) return true;
  return error instanceof Error && /authenticat|unauthori[sz]ed|forbidden|bad credentials|invalid api key/i.test(error.message);
}

const pathOf = (url: string) => {
  try {
    return new URL(url).pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
};

async function linearState(deps: Deps): Promise<ConnectorState> {
  const team = deps.env.teamKey;
  try {
    await (await deps.linear()).viewer();
  } catch (error) {
    deps.recent.note(NOTE, `Linear did not answer: ${safeReason(error)}`);
    return refused(error)
      ? { key: "linear", state: "attention", detail: "The API key was refused" }
      : { key: "linear", state: "unknown", detail: "Could not be reached" };
  }
  let state: ConnectorStatus = "connected";
  let hook: string;
  try {
    const hooks = (await deps.ui.settings.linearWebhooks()).filter(
      (one) => pathOf(one.url) === "/webhooks/linear" && (one.allPublicTeams || one.teamKey === team),
    );
    if (hooks.some((one) => one.enabled)) hook = "webhook on";
    else {
      state = "attention";
      hook = hooks.length > 0 ? "webhook turned off" : "no webhook reaches Autopilot";
    }
  } catch (error) {
    // The key works, but whether events reach Autopilot is not known: not checked in full.
    deps.recent.note(NOTE, `Linear did not list its webhooks: ${safeReason(error)}`);
    state = "unknown";
    hook = "webhook not checked";
  }
  return { key: "linear", state, detail: `Team ${team} · ${hook}` };
}

async function githubState(deps: Deps): Promise<ConnectorState> {
  try {
    const app = await deps.githubApp();
    const { slug } = await app.describe();
    const installed = await Promise.all(
      repositories().map(async (target) => (await app.repoInstallationId(target.owner, target.name)) !== null),
    );
    const missing = repositories().filter((_, i) => !installed[i]).map((target) => target.name);
    if (missing.length === 0) {
      return { key: "github", state: "connected", detail: `App ${slug} · ${repositories().length} repositories` };
    }
    return { key: "github", state: "attention", detail: `App ${slug} · not installed on ${missing.join(", ")}` };
  } catch (error) {
    deps.recent.note(NOTE, `GitHub did not answer: ${safeReason(error)}`);
    return refused(error)
      ? { key: "github", state: "attention", detail: "The app's key was refused" }
      : { key: "github", state: "unknown", detail: "Could not be reached" };
  }
}

/** The region, from the cluster's ARN: arn:aws:ecs:<region>:<account>:cluster/<name>. */
const regionOf = (arn: string) => /^arn:aws[\w-]*:ecs:([a-z0-9-]+):/.exec(arn)?.[1] ?? null;

async function awsState(deps: Deps): Promise<ConnectorState> {
  // Without AWS (runtime.ts) the card is the install's own runner, named so: containers on Docker,
  // or Jobs on Kubernetes.
  const runner = runnerOf(deps.env.runtime);
  const named = runner ? { name: runner } : {};
  try {
    await deps.launcher.countRunning();
  } catch (error) {
    deps.recent.note(NOTE, `${runner ?? "ECS"} did not answer: ${safeReason(error)}`);
    return { key: "aws", ...named, state: "unknown", detail: `${runner ?? "ECS"} could not be reached` };
  }
  if (runner === "Docker") return { key: "aws", ...named, state: "connected", detail: "Workers in containers on this machine's Docker" };
  if (runner === "Kubernetes") return { key: "aws", ...named, state: "connected", detail: "Workers as Kubernetes jobs in Autopilot's namespace" };
  const parts = [
    "Workers on ECS",
    regionOf(deps.env.clusterArn),
    deps.env.ui.readonlyRoleArn ? "read-only role set" : null,
  ].filter((part): part is string => part !== null);
  return { key: "aws", state: "connected", detail: parts.join(" · ") };
}

/** When the worker's secret last changed. Null when that could not be read. */
async function workerSecretChanged(deps: Deps): Promise<string | null> {
  try {
    return (await deps.ui.settings.workerSecret())?.changedAt ?? null;
  } catch (error) {
    deps.recent.note(NOTE, `Secrets Manager did not describe the worker's secret: ${safeReason(error)}`);
    return null;
  }
}

/**
 * Claude or Codex, from what runs showed. `setup` is null when Home's notes could not be read.
 * Claude's credential is named by its kind as Usage knows it (seen in a run, else as saved): a
 * subscription token, or an API key; a subscription token when neither says.
 */
function workerState(
  key: "claude" | "codex",
  setup: readonly SetupItem[] | null,
  changedAt: string | null,
  claudeKind: SignInKind | null = null,
): ConnectorState {
  const what = key === "claude" && claudeKind !== "api_key" ? "Subscription token" : "API key";
  const item = setup?.find((one) => one.key === key);
  const base = { key, secretChangedAt: changedAt } as const;
  if (!item) return { ...base, state: "unknown", detail: `${what} · runs could not be read` };
  if (item.state === "connected") return { ...base, state: "connected", detail: `${what} · ${lower(item.detail)}`, seenAt: item.at ?? null };
  if (item.state === "missing") return { ...base, state: "attention", detail: `${what} · ${lower(item.detail)}`, seenAt: item.at ?? null };
  return { ...base, state: "unknown", detail: `${what} · ${lower(item.detail)}` };
}

const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** Every connector, asked now, or as asked a few seconds ago. */
export async function connectorsData(deps: Deps): Promise<ConnectorsData> {
  const last = kept.get(deps.webMemory);
  // Not from before a change, such as a credential saved in Settings.
  if (last && deps.now() - last.at < CONNECTORS_TTL_MS && sinceChange(deps, last.at)) return last.data;
  const [linear, github, aws, home, changedAt, claudeKind] = await Promise.all([
    linearState(deps),
    githubState(deps),
    awsState(deps),
    loadHome(deps).catch((error: unknown) => {
      deps.recent.note(NOTE, `Home's notes could not be read: ${safeReason(error)}`);
      return null;
    }),
    workerSecretChanged(deps),
    claudeKindNow(deps),
  ]);
  const setup = home?.setup ?? null;
  const data: ConnectorsData = {
    connectors: [
      linear,
      github,
      aws,
      workerState("claude", setup, changedAt, claudeKind),
      workerState("codex", setup, changedAt),
    ],
    generatedAt: new Date(deps.now()).toISOString(),
  };
  kept.set(deps.webMemory, { at: deps.now(), data });
  return data;
}
