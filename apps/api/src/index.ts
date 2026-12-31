import {
  GitHubApp,
  GitHubRepo,
  LinearClient,
  ObjectStore,
  WorkerLauncher,
  botIdentity,
  identifyPerson,
  invokeAsync,
  loadSecretJson,
} from "@autopilot/connectors";
import { wholeBucket } from "@autopilot/connectors/file-store";
import { isRecord } from "@autopilot/core";
import { keptSecrets, missingEnv, parseSecrets, readEnv } from "./config";
import { freshOnRefusal } from "./fresh-on-refusal";
import { handle } from "./handler";
import { keepingNotes, keepingPosts, ownNotes } from "./own-notes";
import { emptyWebMemory, type Deps, type PortBase } from "./ports";
import { recentDecisions } from "./recent";
import type { SelfcheckResult } from "./selfcheck";
import { configStore } from "./store";
import { developmentPort } from "./web/development/port";
import { alertsPort } from "./web/alerts/port";
import { opsPort } from "./web/ops/port";
import { reviewPort } from "./web/review/port";
import { runsPort } from "./web/runs/port";
import { securityPort } from "./web/security/port";
import { teamPort } from "./web/team/port";
import { connectorsPort } from "./web/settings/connector-port";
import type { DockerParts } from "./runtime";
import { settingsPort } from "./web/settings/port";
import { ticketsPort } from "./web/tickets/port";

/** Set to the git commit when the bundle is built. */
declare const __BUILD__: string | undefined;
const BUILD = typeof __BUILD__ === "string" ? __BUILD__ : "dev";

let deps: Deps | undefined;

/** How the function is put together beyond its environment: by the API server, on another runtime (server.ts). */
export interface BuildOptions {
  /** The parts of a runtime without AWS, docker or kubernetes (runtime.ts). Left out: AWS, production's install. */
  docker?: DockerParts;
  /** Hands a job to this same process. Left out: to Lambda, as an asynchronous call of this function. */
  enqueue?: Deps["enqueue"];
}

export function buildDeps(options: BuildOptions = {}): Deps {
  const docker = options.docker;
  const env = docker ? docker.env : readEnv(process.env, BUILD);
  // Secrets Manager, or the secrets on the data volume.
  const client = docker?.port.secrets;

  const webMemory = emptyWebMemory();
  // A change saved in Settings moves the change stamp: a copy that learns of it reads the secret again.
  const secrets = keptSecrets(
    async () => parseSecrets(await loadSecretJson(env.controlSecretId, client)),
    () => Date.now(),
    undefined,
    () => webMemory.changedAt,
  );

  const objects = docker ? docker.objects : env.ui.bucket ? new ObjectStore(env.ui.bucket) : null;
  const base: PortBase = { env, secrets, now: () => Date.now(), objects, ...(docker ? { runtime: docker.port } : {}) };
  const connectors = connectorsPort(base);
  const recent = recentDecisions(() => Date.now());
  const linear = freshOnRefusal(secrets, (s) => s.linearApiKey, (s) => new LinearClient(s.linearApiKey));
  // Autopilot's own record of each note and post it writes on a ticket, which it reads them from (own-notes.ts).
  const bucket = wholeBucket(objects);
  const notes = bucket ? ownNotes(bucket, { now: () => Date.now(), recent, linear }) : null;
  const development = developmentPort(base);

  return {
    env,
    secrets,
    // A call refused for its key reads the secret again once: it may have changed in Settings.
    linear: notes ? async () => keepingNotes(await linear(), notes) : linear,
    githubApp: freshOnRefusal(
      secrets,
      (s) => `${s.githubAppId}\n${s.githubAppPrivateKey}`,
      (s) => new GitHubApp(s.githubAppId, s.githubAppPrivateKey),
    ),
    repo: (token, owner, name) => new GitHubRepo(token, owner, name),
    botIdentity: (slug, token) => botIdentity(slug, token),
    launcher: docker
      ? docker.runner
      : new WorkerLauncher({
          clusterArn: env.clusterArn,
          taskDefinition: env.taskDefinition,
          containerName: env.containerName,
          subnetIds: env.subnetIds,
          securityGroupId: env.securityGroupId,
        }),
    enqueue: options.enqueue ?? ((job) => invokeAsync(env.functionName, job)),
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    recent,
    ...(notes ? { ownNotes: notes } : {}),
    identifyPerson: (input) => identifyPerson(input),
    webMemory,
    // On docker the function's own address is the one people open: the launcher gives workers the
    // API's address on the install's network in its place (docker.ts, controlAddress).
    ...(docker ? { publicBaseUrl: docker.settings.publicUrl } : {}),
    ui: {
      objects,
      store: objects ? configStore(objects) : null,
      development: notes ? { ...development, linear: async () => keepingPosts(await development.linear(), notes) } : development,
      runs: runsPort(base),
      review: reviewPort(base),
      tickets: ticketsPort(base),
      settings: settingsPort(base),
      // Without AWS, only Claude's token is a worker's must: Codex stays optional (first-run setup).
      connectors: docker ? { ...connectors, workerRequired: ["CLAUDE_CODE_OAUTH_TOKEN"] } : connectors,
      ops: opsPort(base),
      alerts: alertsPort(base),
      security: securityPort(base),
      team: teamPort(base),
    },
  };
}

export const handler = async (event: unknown, context?: { getRemainingTimeInMillis?: () => number }): Promise<unknown> => {
  // The self-check must be able to say that the environment is incomplete.
  if (isRecord(event) && event.kind === "selfcheck" && !isRecord(event.requestContext)) {
    const missing = missingEnv(process.env);
    if (missing.length > 0) {
      const result: SelfcheckResult = {
        ok: false,
        build: BUILD,
        checks: [{ name: "environment", ok: false, detail: `missing: ${missing.join(", ")}` }],
        tasks: [],
        recent: [],
      };
      return result;
    }
  }
  deps ??= buildDeps();
  const left = context?.getRemainingTimeInMillis;
  return handle(event, deps, typeof left === "function" ? { timeLeft: () => left.call(context) } : {});
};
