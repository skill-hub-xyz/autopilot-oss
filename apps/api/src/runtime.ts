import { hkdfSync, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { DockerEngine, DockerRunner, type EngineLike } from "@autopilot/connectors/docker";
import { InClusterKube, KubernetesRunner, podNamespace, type KubeLike, type WorkerPodExtras } from "@autopilot/connectors/kubernetes";
import { FileSecrets, installSecretKey, type SecretsClient } from "@autopilot/connectors/file-secrets";
import { FileStore } from "@autopilot/connectors/file-store";
import { KeyedSecret } from "@autopilot/connectors/aws-sm";
import { loadSecretJson } from "@autopilot/connectors/aws";
import { readUiEnv, type EnvConfig, type WebSetting } from "./config";
import type { LauncherPort } from "./ports";
import type { RunLogsPort, RunTasksPort } from "./web/runs/port";
import type { WorkerLogsPort } from "./web/ops/port";

/**
 * Where Autopilot runs, chosen by one setting, AUTOPILOT_RUNTIME:
 *
 * - `aws` (and unset): the control function on Lambda, its bucket on S3, its secrets in Secrets
 *   Manager, each run an ECS task whose log is in CloudWatch. Production's install, unchanged.
 * - `docker`: one API server (server.ts) and the web app in containers, as docker compose starts
 *   them. The bucket is files on a volume, the secrets are encrypted on the same volume, and each
 *   run is a fresh container started through the Docker socket.
 * - `kubernetes`: the same API server and web app, as the Helm chart starts them
 *   (deploy/helm/autopilot), with the same files and secrets on a volume claim; each run is a Job
 *   in the API's own namespace, made through the Kubernetes API.
 *
 * Each piece of a runtime answers the interface its AWS piece answers (the bucket's, Secrets
 * Manager's, ECS's, CloudWatch Logs'), so a new runtime adds siblings, not branches in the code.
 */
export type RuntimeName = "aws" | "docker" | "kubernetes";
/** The runtimes the API server runs: every one but AWS's Lambda. */
export type SelfHostName = Exclude<RuntimeName, "aws">;

export function runtimeOf(env: NodeJS.ProcessEnv): RuntimeName {
  const set = (env.AUTOPILOT_RUNTIME ?? "").trim().toLowerCase();
  if (set === "" || set === "aws") return "aws";
  if (set === "docker") return "docker";
  if (set === "kubernetes") return "kubernetes";
  throw new Error(`AUTOPILOT_RUNTIME must be aws, docker or kubernetes, not ${JSON.stringify(set)}`);
}

/**
 * What a runtime other than AWS gives the UI's areas in place of an AWS client. Each part left out
 * is AWS's own: production's install passes none of them.
 */
export interface PortRuntime {
  /** In Secrets Manager's place: the secrets on the data volume. */
  secrets?: SecretsClient;
  /** In ECS's and CloudWatch Logs' place: the workers' logs, stopping one, and searching their logs. */
  workers?: { logs: RunLogsPort; tasks: RunTasksPort; search: WorkerLogsPort };
  /** False when no AWS credentials are present: production on AWS is then not read, and its pages say so. */
  awsCredentials?: boolean;
}

/** The secrets' names on the volume: the same parts as the AWS install's three secrets. */
export const DOCKER_SECRETS = {
  control: "autopilot/control",
  worker: "autopilot/worker",
  mcp: "autopilot/mcp",
  people: "autopilot/people/",
} as const;

/** The worker secret's keys, handed to each worker as ECS hands them to a task. */
export const WORKER_SECRET_KEYS = ["CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY"] as const;

/** Settings of the docker runtime, from the environment, with their defaults (.env.example lists them). */
export interface DockerSettings {
  /** Where the bucket's files, the secrets and the workers' logs are kept. */
  dataDir: string;
  /** Autopilot's address as people open it: GitHub's sign-in comes back to it. */
  publicUrl: string;
  /** The API's address on the install's network, as a worker calls it. */
  controlUrl: string;
  /** The port the API listens on inside its container. */
  port: number;
  socketPath: string;
  workerImage: string;
  /** The network workers join. */
  network?: string;
  /** The volume mounted in each worker as its shared saves. */
  savesVolume?: string;
  /** AUTOPILOT_SECRET_KEY, when set. */
  secretKey?: string;
  /** Linear's team key, as the AWS install's LINEAR_TEAM_KEY: Settings may set it instead. */
  teamKey: string;
  /** The GitHub accounts, by number, that may sign in as admins before any other rule. */
  adminIds: number[];
}

/** What both runtimes without AWS read alike: where things are, the addresses, the admins. */
type CommonSettings = Pick<DockerSettings, "dataDir" | "publicUrl" | "controlUrl" | "port" | "workerImage" | "secretKey" | "teamKey" | "adminIds">;

/**
 * Settings of the kubernetes runtime, from the environment the Helm chart gives the API
 * (deploy/helm/autopilot/templates/api.yaml), with their defaults.
 */
export interface KubernetesSettings extends CommonSettings {
  /** The API's own namespace, where every worker's Job is made. */
  namespace: string;
  /** Tells this install's Jobs from another's in the same namespace: the release's name. */
  install: string;
  pullPolicy: "Always" | "IfNotPresent" | "Never";
  /** The ReadWriteMany claim each worker mounts as its shared saves. Left out: no saves. */
  savesClaim?: string;
  /** The worker's container's requests and limits. */
  resources?: Record<string, Record<string, string>>;
  /** Where a worker's pod may run, and how (WorkerPodExtras). */
  pod?: WorkerPodExtras;
  /** How long Kubernetes keeps a finished Job the API did not tidy. */
  ttlSeconds: number;
}

const ADDRESS = /^https?:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?$/;
/** A label value, as Kubernetes takes one. */
const LABEL_VALUE = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/;
const NAME = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;

const trimmed = (value: string | undefined) => (value ?? "").trim();

function commonSettings(env: NodeJS.ProcessEnv, controlHost: string): CommonSettings {
  const publicUrl = (trimmed(env.AUTOPILOT_URL) || "http://localhost:8080").replace(/\/+$/, "");
  if (!ADDRESS.test(publicUrl)) throw new Error("AUTOPILOT_URL must be a scheme and a host, such as http://localhost:8080");
  const port = Number(trimmed(env.PORT) || "8080");
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) throw new Error("PORT must be a port number");
  const controlUrl = (trimmed(env.AUTOPILOT_CONTROL_URL) || `http://${controlHost}:${port}`).replace(/\/+$/, "");
  if (!ADDRESS.test(controlUrl)) throw new Error("AUTOPILOT_CONTROL_URL must be a scheme and a host, such as http://api:8080");
  const ids = trimmed(env.WEB_ADMIN_IDS)
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (!ids.every((id) => /^[1-9]\d{0,14}$/.test(id))) throw new Error("WEB_ADMIN_IDS must be GitHub account numbers, separated by commas");
  return {
    dataDir: trimmed(env.AUTOPILOT_DATA_DIR) || "/data",
    publicUrl,
    controlUrl,
    port,
    workerImage: trimmed(env.AUTOPILOT_WORKER_IMAGE) || "ghcr.io/skill-hub-xyz/autopilot-worker:latest",
    ...(trimmed(env.AUTOPILOT_SECRET_KEY) ? { secretKey: trimmed(env.AUTOPILOT_SECRET_KEY) } : {}),
    teamKey: trimmed(env.LINEAR_TEAM_KEY),
    adminIds: ids.map(Number),
  };
}

export function dockerSettings(env: NodeJS.ProcessEnv): DockerSettings {
  return {
    ...commonSettings(env, "api"),
    socketPath: trimmed(env.DOCKER_SOCKET) || "/var/run/docker.sock",
    ...(trimmed(env.AUTOPILOT_DOCKER_NETWORK) ? { network: trimmed(env.AUTOPILOT_DOCKER_NETWORK) } : {}),
    ...(trimmed(env.AUTOPILOT_SAVES_VOLUME) ? { savesVolume: trimmed(env.AUTOPILOT_SAVES_VOLUME) } : {}),
  };
}

const isRecordOf = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A JSON setting, or undefined when it is not set. Throws, naming the setting, when it is not JSON of that shape. */
function jsonSetting<T>(env: NodeJS.ProcessEnv, name: string, check: (value: unknown) => value is T, shape: string): T | undefined {
  const text = trimmed(env[name]);
  if (text === "" || text === "{}" || text === "null") return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${name} must be JSON: ${shape}`);
  }
  if (!check(value)) throw new Error(`${name} must be ${shape}`);
  return value;
}

/** requests and limits, each of names to quantities, as a container's resources are. */
function isResources(value: unknown): value is Record<string, Record<string, string>> {
  return (
    isRecordOf(value) &&
    Object.entries(value).every(
      ([part, amounts]) => (part === "requests" || part === "limits") && isRecordOf(amounts) && Object.values(amounts).every((amount) => typeof amount === "string" || typeof amount === "number"),
    )
  );
}

/** Only the parts of a pod spec WorkerPodExtras names, each of its shape. */
function isPodExtras(value: unknown): value is WorkerPodExtras {
  if (!isRecordOf(value)) return false;
  return Object.entries(value).every(([part, given]) => {
    switch (part) {
      case "nodeSelector":
        return isRecordOf(given) && Object.values(given).every((one) => typeof one === "string");
      case "tolerations":
        return Array.isArray(given) && given.every(isRecordOf);
      case "affinity":
        return isRecordOf(given);
      case "imagePullSecrets":
        return Array.isArray(given) && given.every((one) => isRecordOf(one) && typeof one.name === "string" && NAME.test(one.name));
      case "priorityClassName":
        return typeof given === "string" && NAME.test(given);
      default:
        return false;
    }
  });
}

/**
 * The kubernetes runtime's settings. The namespace is the pod's own (its service account says
 * it), unless AUTOPILOT_NAMESPACE names one.
 */
export function kubernetesSettings(env: NodeJS.ProcessEnv, ownNamespace: () => string | null = () => podNamespace()): KubernetesSettings {
  const namespace = trimmed(env.AUTOPILOT_NAMESPACE) || ownNamespace() || "";
  if (!NAME.test(namespace) || namespace.length > 63) throw new Error("AUTOPILOT_NAMESPACE must name the namespace the API runs in");
  const install = trimmed(env.AUTOPILOT_INSTALL) || "autopilot";
  if (!LABEL_VALUE.test(install)) throw new Error("AUTOPILOT_INSTALL must be a short name of letters, digits, dashes and dots");
  const pullPolicy = trimmed(env.AUTOPILOT_WORKER_PULL_POLICY) || "IfNotPresent";
  if (pullPolicy !== "Always" && pullPolicy !== "IfNotPresent" && pullPolicy !== "Never") throw new Error("AUTOPILOT_WORKER_PULL_POLICY must be Always, IfNotPresent or Never");
  const claim = trimmed(env.AUTOPILOT_SAVES_CLAIM);
  if (claim !== "" && !NAME.test(claim)) throw new Error("AUTOPILOT_SAVES_CLAIM must name a volume claim");
  const ttl = Number(trimmed(env.AUTOPILOT_JOB_TTL_SECONDS) || "3600");
  if (!Number.isInteger(ttl) || ttl < 60) throw new Error("AUTOPILOT_JOB_TTL_SECONDS must be a whole number of seconds, 60 or more");
  const resources = jsonSetting(env, "AUTOPILOT_WORKER_RESOURCES", isResources, 'requests and limits, such as {"requests":{"cpu":"1","memory":"4Gi"}}');
  const pod = jsonSetting(env, "AUTOPILOT_WORKER_POD", isPodExtras, "an object of nodeSelector, tolerations, affinity, imagePullSecrets or priorityClassName");
  return {
    ...commonSettings(env, "autopilot-api"),
    namespace,
    install,
    pullPolicy,
    ...(claim ? { savesClaim: claim } : {}),
    ...(resources ? { resources: Object.fromEntries(Object.entries(resources).map(([part, amounts]) => [part, Object.fromEntries(Object.entries(amounts).map(([one, amount]) => [one, String(amount)]))])) } : {}),
    ...(pod ? { pod } : {}),
    ttlSeconds: ttl,
  };
}

/**
 * The web app's sign-in on a runtime without AWS: on, at AUTOPILOT_URL, which may be plain http on
 * localhost. The admins set here come in; the first-run setup adds the first one when none is set.
 */
export function dockerWebSetting(settings: CommonSettings): WebSetting {
  return { state: "on", config: { origin: settings.publicUrl, adminIds: settings.adminIds } };
}

/** The function's settings on a runtime without AWS: no ECS, no function name, the secrets by their names on the volume. */
export function dockerEnvConfig(env: NodeJS.ProcessEnv, settings: CommonSettings, build: string, runtime: SelfHostName = "docker"): EnvConfig {
  return {
    runtime,
    clusterArn: "",
    taskDefinition: "",
    containerName: "worker",
    subnetIds: [],
    securityGroupId: "",
    controlSecretId: DOCKER_SECRETS.control,
    teamKey: settings.teamKey,
    functionName: "autopilot",
    build,
    web: dockerWebSetting(settings),
    ...(runtime === "kubernetes" && !(settings as KubernetesSettings).savesClaim ? { noSaves: true } : {}),
    ui: {
      // The team's own AWS, read only when it is named and credentials are present (awsCredentials).
      ...readUiEnv(env),
      bucket: "volume",
      mcpSecretId: DOCKER_SECRETS.mcp,
      workerSecretId: DOCKER_SECRETS.worker,
      peopleSecretPrefix: DOCKER_SECRETS.people,
      workerLogGroup: runtime,
    },
  };
}

/** Whether the AWS SDK would find credentials here: keys, a profile, a web identity, a container's role, or a credentials file. */
export function awsCredentialsPresent(env: NodeJS.ProcessEnv): boolean {
  if (trimmed(env.AWS_ACCESS_KEY_ID) && trimmed(env.AWS_SECRET_ACCESS_KEY)) return true;
  if (trimmed(env.AWS_PROFILE) || trimmed(env.AWS_WEB_IDENTITY_TOKEN_FILE)) return true;
  if (trimmed(env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI) || trimmed(env.AWS_CONTAINER_CREDENTIALS_FULL_URI)) return true;
  const file = trimmed(env.AWS_SHARED_CREDENTIALS_FILE) || path.join(homedir(), ".aws", "credentials");
  return existsSync(file);
}

/**
 * What a runner without AWS answers: ECS's launcher (LauncherPort), its task-stopping, CloudWatch
 * Logs' reads, and the tidying the tick asks of it each minute. DockerRunner and KubernetesRunner.
 */
export type SelfHostRunner = LauncherPort &
  Pick<RunTasksPort, "stopRun"> & {
    workerTask: RunTasksPort["describe"];
    read: RunLogsPort["read"];
    findTask: RunLogsPort["findTask"];
    search: WorkerLogsPort["search"];
    /** Tidies the workers that ended: what it did, in a few words, or "". */
    sweep(): Promise<string>;
    /**
     * Whether the install is being stopped (`docker compose down`, `stop`, or an upgrade's
     * recreation): the API then holds the jobs it is handed for its next start. Left out: never.
     */
    installStopping?(): Promise<boolean>;
    /** Says the API has started again: the install is no longer stopping. */
    installStarted?(): Promise<void>;
  };

/** What a runtime without AWS is made of, ready for the function's ports (index.ts). */
export interface DockerParts {
  /** docker or kubernetes. */
  runtime: SelfHostName;
  settings: CommonSettings;
  env: EnvConfig;
  objects: FileStore;
  secrets: FileSecrets;
  runner: SelfHostRunner;
  port: PortRuntime;
}

/** The same, by what it is: the parts of either runtime without AWS. */
export type SelfHostParts = DockerParts;

/** Tells this install's workers from another's on the same Docker: its network's name. */
const dockerInstall = (settings: DockerSettings): string => settings.network ?? "autopilot";

/**
 * `docker compose down` and `docker compose stop`, and an upgrade's recreation of the API, before
 * the API stops (docker-compose.yml, pre_stop: `node /app/server.js stop-workers`): stops this
 * install's workers as the install's stop, not a person's, and tidies them away, their logs kept,
 * so that Compose can remove the install's network and, with -v, the saves (DockerRunner.stopAll).
 * Each run goes on by itself once the API is back. It reads where the data and the socket are, and
 * nothing else: no key, no secret. How many were running.
 */
export function stopDockerWorkers(env: NodeJS.ProcessEnv, say: (line: string) => void, engine?: EngineLike): Promise<number> {
  const settings = dockerSettings(env);
  const runner = new DockerRunner({
    engine: engine ?? new DockerEngine(settings.socketPath),
    image: settings.workerImage,
    ...(settings.network ? { network: settings.network } : {}),
    recordsDir: path.join(settings.dataDir, "workers"),
    install: dockerInstall(settings),
    workerEnvironment: async () => ({}),
    watch: false,
    say,
  });
  return runner.stopAll();
}

/** The docker runtime's parts: see selfHostParts. */
export function dockerParts(env: NodeJS.ProcessEnv, build: string, say: (line: string) => void): Promise<DockerParts> {
  return selfHostParts("docker", env, build, say);
}

/**
 * Makes a runtime's parts without AWS: the secret key (made at first start when none is set), the
 * secrets and files on the data volume, and the runner: on the Docker socket, or on the
 * Kubernetes API from inside the cluster (`kube` stands in for it in tests). The control secret
 * gets its run token key at first start, so that sessions and runs can be signed before anything
 * else is set up. `say` is the API's own log: one line each, never a value.
 */
export async function selfHostParts(
  runtime: SelfHostName,
  env: NodeJS.ProcessEnv,
  build: string,
  say: (line: string) => void,
  options: { kube?: KubeLike; ownNamespace?: () => string | null } = {},
): Promise<DockerParts> {
  // Settings are read, and refused, before anything is written.
  const docker = runtime === "docker" ? dockerSettings(env) : null;
  const kube = runtime === "kubernetes" ? kubernetesSettings(env, options.ownNamespace) : null;
  const settings: CommonSettings = (docker ?? kube)!;
  const key = await installSecretKey(settings.secretKey, settings.dataDir, say);
  const secrets = new FileSecrets(path.join(settings.dataDir, "secrets"), key);
  await ensureRunTokenKey(secrets, say);
  const objects = new FileStore({
    root: path.join(settings.dataDir, "objects"),
    signingKey: Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), "autopilot files", 32)),
    serviceBase: settings.controlUrl,
  });
  const client = secrets as unknown as SecretsClient;
  const common = {
    image: settings.workerImage,
    recordsDir: path.join(settings.dataDir, "workers"),
    workerEnvironment: () => workerEnvironment(client),
    controlAddress: { public: settings.publicUrl, service: settings.controlUrl },
    say,
  };
  const runner: SelfHostRunner = kube
    ? new KubernetesRunner({
        ...common,
        api: options.kube ?? InClusterKube.fromEnv(env),
        namespace: kube.namespace,
        install: kube.install,
        pullPolicy: kube.pullPolicy,
        ...(kube.savesClaim ? { savesClaim: kube.savesClaim } : {}),
        ...(kube.resources ? { resources: kube.resources } : {}),
        ...(kube.pod ? { pod: kube.pod } : {}),
        ttlSeconds: kube.ttlSeconds,
      })
    : new DockerRunner({
        ...common,
        engine: new DockerEngine(docker!.socketPath),
        ...(docker!.network ? { network: docker!.network } : {}),
        ...(docker!.savesVolume ? { savesVolume: docker!.savesVolume } : {}),
        install: dockerInstall(docker!),
      });
  return {
    runtime,
    settings,
    env: dockerEnvConfig(env, settings, build, runtime),
    objects,
    secrets,
    runner,
    port: {
      secrets: client,
      workers: {
        logs: { read: (taskId, after) => runner.read(taskId, after), findTask: (runId, since) => runner.findTask(runId, since) },
        tasks: { describe: (taskId) => runner.workerTask(taskId), stopRun: (taskId, runId, reason) => runner.stopRun(taskId, runId, reason) },
        search: { search: (input) => runner.search(input) },
      },
      awsCredentials: awsCredentialsPresent(env),
    },
  };
}

/** The run token key, made once: sessions, runs and tasks are signed with it. */
async function ensureRunTokenKey(secrets: FileSecrets, say: (line: string) => void): Promise<void> {
  const control = new KeyedSecret(DOCKER_SECRETS.control, secrets as unknown as SecretsClient);
  const current = await control.current(["RUN_TOKEN_KEY"]);
  if (current?.values.RUN_TOKEN_KEY) return;
  await control.change({ RUN_TOKEN_KEY: randomBytes(48).toString("base64url") }, { required: [] });
  say("Autopilot made its key for signing sessions and runs, and saved it with its secrets.");
}

/**
 * What every worker is given from the secrets, as ECS gives a task: the worker secret's values, each
 * on its own, and the MCP servers' tokens as one JSON object. A secret not saved yet gives nothing.
 */
async function workerEnvironment(client: SecretsClient): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const worker = await new KeyedSecret(DOCKER_SECRETS.worker, client).current(WORKER_SECRET_KEYS);
  for (const key of WORKER_SECRET_KEYS) {
    const value = worker?.values[key];
    if (value) out[key] = value;
  }
  const mcp = await loadSecretJson(DOCKER_SECRETS.mcp, client).catch((error: unknown) => {
    if (error instanceof Error && error.name === "ResourceNotFoundException") return null;
    throw error;
  });
  if (mcp && Object.keys(mcp).length > 0) out.AUTOPILOT_MCP_TOKENS = JSON.stringify(mcp);
  return out;
}
