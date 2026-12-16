/** Settings the API gets from its environment: docker-compose.yml, the Helm chart, or the AWS install's own. */
export interface EnvConfig {
  /**
   * Where Autopilot runs (runtime.ts): left out on AWS, as production's install has always run.
   * "docker": the API server and its runner on the Docker socket, without AWS.
   * "kubernetes": the API server and its runner on the Kubernetes API (the Helm chart).
   */
  runtime?: "aws" | "docker" | "kubernetes";
  /**
   * True when workers mount no saves disk because the install chose none (the Helm chart's
   * saves.enabled=false): runs work, and Test the runner says so as a note, not a failure.
   */
  noSaves?: boolean;
  clusterArn: string;
  taskDefinition: string;
  containerName: string;
  subnetIds: string[];
  securityGroupId: string;
  controlSecretId: string;
  /**
   * The Linear team whose tickets may start runs: as a person set it in Settings, or else the
   * environment's LINEAR_TEAM_KEY. Empty until one of the two names a team.
   */
  teamKey: string;
  /** This function's own name, set by Lambda. Used to hand work to itself. */
  functionName: string;
  /** Git commit of the deployed build. */
  build: string;
  /** The web app: off until its two settings are there. */
  web: WebSetting;
  /** What the web app's screens read and write. Each is unset until the infrastructure has made it. */
  ui: UiEnv;
}

/**
 * The parts the UI's screens use (the README's Prerequisites). Every one is optional: a
 * screen whose part is not there says so, and nothing else is affected.
 */
export interface UiEnv {
  /** The worker's CloudWatch Logs log group: the live run screen reads it. */
  workerLogGroup?: string;
  /**
   * Autopilot's S3 bucket: settings (config/), drafts (drafts/), transcripts (transcripts/), and
   * each coding run's session (transcripts/sessions/).
   */
  bucket?: string;
  /** The secret that holds the MCP servers' tokens. */
  mcpSecretId?: string;
  /** The worker's secret: only its dates are read, for when the Claude token runs out. */
  workerSecretId?: string;
  /**
   * Where each person's own Claude token is kept (Team, step 3): one secret per person, named this
   * and their GitHub id. Left out, it is the worker secret's own path with "people/" in place of
   * its last part (peopleSecretPrefix).
   */
  peopleSecretPrefix?: string;
  /** The read-only role for production's state. */
  readonlyRoleArn?: string;
  healthCheckApiId?: string;
  healthCheckWebId?: string;
  /**
   * The ECS cluster production's API runs in, by name or ARN, when it is not the workers' cluster.
   * Left out: the workers' (ECS_CLUSTER_ARN), as when Autopilot shares production's cluster.
   */
  prodCluster?: string;
  prodApiService?: string;
  prodApiTargetGroupArn?: string;
  prodApiEcrRepository?: string;
  prodWebAmplifyAppId?: string;
  /** The addresses production serves, as Environments names them, such as api.example.com and example.com. */
  prodApiHost?: string;
  prodWebHost?: string;
}

const UI_ENV: Readonly<Record<keyof UiEnv, string>> = {
  workerLogGroup: "WORKER_LOG_GROUP",
  bucket: "AUTOPILOT_BUCKET",
  mcpSecretId: "MCP_SECRET_ID",
  workerSecretId: "WORKER_SECRET_ID",
  peopleSecretPrefix: "PEOPLE_SECRET_PREFIX",
  readonlyRoleArn: "READONLY_ROLE_ARN",
  healthCheckApiId: "HEALTH_CHECK_API_ID",
  healthCheckWebId: "HEALTH_CHECK_WEB_ID",
  prodCluster: "PROD_ECS_CLUSTER",
  prodApiService: "PROD_API_SERVICE",
  prodApiTargetGroupArn: "PROD_API_TARGET_GROUP_ARN",
  prodApiEcrRepository: "PROD_API_ECR_REPOSITORY",
  prodWebAmplifyAppId: "PROD_WEB_AMPLIFY_APP_ID",
  prodApiHost: "PROD_API_HOST",
  prodWebHost: "PROD_WEB_HOST",
};

export function readUiEnv(env: NodeJS.ProcessEnv): UiEnv {
  const ui: UiEnv = {};
  for (const [key, name] of Object.entries(UI_ENV) as [keyof UiEnv, string][]) {
    const value = (env[name] ?? "").trim();
    if (value) ui[key] = value;
  }
  return ui;
}

/** What a secret's name may hold, as Secrets Manager allows it. */
const SECRET_PATH = /^[\w/+=.@-]{1,400}$/;

/**
 * The prefix of each person's own Claude token secret, ending with "/": as set, else beside the
 * worker's secret ("example/autopilot/worker" gives "example/autopilot/people/"). Null when there
 * is neither, or the worker's secret is named by its ARN: then nobody can keep a token of their own.
 */
export function peopleSecretPrefix(ui: UiEnv): string | null {
  const set = ui.peopleSecretPrefix;
  if (set !== undefined) {
    const prefix = set.endsWith("/") ? set : `${set}/`;
    return SECRET_PATH.test(prefix) && !prefix.startsWith("arn:") ? prefix : null;
  }
  const worker = ui.workerSecretId;
  if (worker === undefined || worker.startsWith("arn:") || !SECRET_PATH.test(worker)) return null;
  const at = worker.lastIndexOf("/");
  return at === -1 ? `${worker}-people/` : `${worker.slice(0, at + 1)}people/`;
}

/** What the web app's sign-in needs to know. */
export interface WebConfig {
  /** Where the web app is served, for example https://autopilot.example.com. */
  origin: string;
  /**
   * The accounts that may sign in, by GitHub's number for each. A number stays with its
   * account for good; a name can be given up and taken by someone else.
   */
  adminIds: readonly number[];
}

/**
 * The web app is optional: a mistake in its settings must never stop a ticket from starting
 * a run. So a wrong setting turns the web app off and the self-check says why.
 */
export type WebSetting =
  | { state: "off" }
  | { state: "on"; config: WebConfig }
  | { state: "wrong"; problem: string };

const WEB_ORIGIN = /^https:\/\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::\d{1,5})?$/;
const ACCOUNT_NUMBER = /^[1-9]\d{0,14}$/;

/**
 * Whether this is the origin letter for letter as a browser writes it. What a browser sends
 * is compared with the setting as it stands, and a browser leaves out ":443", for one.
 */
function asABrowserWritesIt(origin: string): boolean {
  try {
    return new URL(origin).origin === origin;
  } catch {
    return false;
  }
}

export function readWebSetting(env: NodeJS.ProcessEnv): WebSetting {
  const origin = (env.WEB_APP_ORIGIN ?? "").trim();
  const ids = (env.WEB_ADMIN_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (origin === "" && ids.length === 0) return { state: "off" };
  if (!WEB_ORIGIN.test(origin) || !asABrowserWritesIt(origin)) {
    return {
      state: "wrong",
      problem:
        "WEB_APP_ORIGIN must be the web app's address as a browser writes it, like https://autopilot.example.com",
    };
  }
  if (ids.length === 0) return { state: "wrong", problem: "WEB_ADMIN_IDS names nobody" };
  if (!ids.every((id) => ACCOUNT_NUMBER.test(id))) {
    return {
      state: "wrong",
      problem: "WEB_ADMIN_IDS must be GitHub account numbers, separated by commas",
    };
  }
  return { state: "on", config: { origin, adminIds: ids.map(Number) } };
}

export const REQUIRED_ENV = [
  "ECS_CLUSTER_ARN",
  "WORKER_TASK_DEFINITION",
  "WORKER_CONTAINER_NAME",
  "WORKER_SUBNET_IDS",
  "WORKER_SECURITY_GROUP_ID",
  "CONTROL_SECRET_ID",
  "AWS_LAMBDA_FUNCTION_NAME",
] as const;

export function missingEnv(env: NodeJS.ProcessEnv): string[] {
  return REQUIRED_ENV.filter((name) => !env[name]);
}

export function readEnv(env: NodeJS.ProcessEnv, build: string): EnvConfig {
  const missing = missingEnv(env);
  if (missing.length > 0) throw new Error(`Missing environment variables: ${missing.join(", ")}`);
  // How many runs may go at once is not read from here: a person sets it in Settings
  // (web/settings/runs-at-once.ts), and with nothing set there is no limit.
  return {
    clusterArn: env.ECS_CLUSTER_ARN!,
    taskDefinition: env.WORKER_TASK_DEFINITION!,
    containerName: env.WORKER_CONTAINER_NAME!,
    subnetIds: env
      .WORKER_SUBNET_IDS!.split(",")
      .map((id) => id.trim())
      .filter(Boolean),
    securityGroupId: env.WORKER_SECURITY_GROUP_ID!,
    controlSecretId: env.CONTROL_SECRET_ID!,
    teamKey: (env.LINEAR_TEAM_KEY ?? "").trim(),
    functionName: env.AWS_LAMBDA_FUNCTION_NAME!,
    build,
    web: readWebSetting(env),
    ui: readUiEnv(env),
  };
}

/**
 * The control secret: one JSON object in Secrets Manager. These keys it must always have: the
 * GitHub App, which every sign-in goes through, and the key that signs sessions and run tokens.
 * Linear's two are kept in it too, but may be missing: setup (first-run.ts) saves the App first,
 * the first admin then signs in and sets Linear in Settings, and an install that Linear cannot
 * reach has no webhook, so no signing secret.
 */
export const SECRET_KEYS = ["GITHUB_APP_ID", "GITHUB_APP_PRIVATE_KEY", "RUN_TOKEN_KEY"] as const;

/** Linear's keys in the control secret: empty until they are set. */
export const LINEAR_SECRET_KEYS = ["LINEAR_API_KEY", "LINEAR_WEBHOOK_SECRET"] as const;

/** The GitHub App's webhook secret: only an App setup made with its webhook on has one. */
export const GITHUB_WEBHOOK_SECRET_KEY = "GITHUB_WEBHOOK_SECRET";

/** Only the web app's sign-in needs this one. Runs work without it. */
export const WEB_SECRET_KEY = "GITHUB_APP_CLIENT_SECRET";

/** An OpenAI organization admin key: only the Usage page's read of OpenAI's billing needs it. Optional. */
export const OPENAI_ADMIN_SECRET_KEY = "OPENAI_ADMIN_KEY";

export interface ControlSecrets {
  /** Empty until a signing secret is set: then no Linear webhook is taken. */
  linearWebhookSecret: string;
  /** Empty until a Linear key is set: then every call to Linear is refused by Linear. */
  linearApiKey: string;
  githubAppId: string;
  githubAppPrivateKey: string;
  runTokenKey: string;
  /** The GitHub App's client secret. Absent until the web app's sign-in is set up. */
  githubAppClientSecret?: string;
  /** An OpenAI admin key, to read what OpenAI charged. Absent unless one is saved in Settings. */
  openaiAdminKey?: string;
  /** The GitHub App's webhook secret. Absent unless setup made the App with its webhook on. */
  githubWebhookSecret?: string;
}

/** How long a secret that was read is used before it is read again. */
export const SECRET_TTL_MS = 60_000;

/**
 * Keeps the secret for a short while, so that not every call asks Secrets Manager. A value
 * that was changed is picked up within that time, without a deploy. A read that failed is
 * never kept.
 *
 * `changedAt` says when this copy last learned that something changed (the change stamp): what
 * was read before that is read again, so a credential saved in Settings is used within moments.
 *
 * `fresh` drops what is kept and reads now. The self-check asks for it: after someone has
 * corrected a value, it has to say what is true now, not what was true a minute ago.
 */
export function keptSecrets(
  load: () => Promise<ControlSecrets>,
  now: () => number,
  ttlMs: number = SECRET_TTL_MS,
  changedAt: () => number | undefined = () => undefined,
): (options?: { fresh?: boolean }) => Promise<ControlSecrets> {
  let kept: { at: number; value: ControlSecrets } | undefined;
  return async (options = {}) => {
    // Something changed since it was read (the change stamp moved): it may be a credential.
    const stale = !kept || kept.at < (changedAt() ?? Number.NEGATIVE_INFINITY) || now() - kept.at >= ttlMs;
    if (!options.fresh && !stale) return kept!.value;
    // What was kept stays until the new value has come: a fresh read that fails (Secrets Manager
    // throttled, say) throws to its own caller, and every other call goes on with the kept one.
    const value = await load();
    kept = { at: now(), value };
    return value;
  };
}

export function missingSecretKeys(json: Record<string, string>): string[] {
  return SECRET_KEYS.filter((key) => !json[key]);
}

export function parseSecrets(json: Record<string, string>): ControlSecrets {
  const missing = missingSecretKeys(json);
  // Names only. A secret value never goes into an error message.
  if (missing.length > 0) throw new Error(`The control secret lacks: ${missing.join(", ")}`);
  return {
    linearWebhookSecret: json.LINEAR_WEBHOOK_SECRET ?? "",
    linearApiKey: json.LINEAR_API_KEY ?? "",
    githubAppId: json.GITHUB_APP_ID!.trim(),
    githubAppPrivateKey: json.GITHUB_APP_PRIVATE_KEY!,
    runTokenKey: json.RUN_TOKEN_KEY!,
    githubAppClientSecret: json[WEB_SECRET_KEY]?.trim() || undefined,
    openaiAdminKey: json[OPENAI_ADMIN_SECRET_KEY]?.trim() || undefined,
    githubWebhookSecret: json[GITHUB_WEBHOOK_SECRET_KEY]?.trim() || undefined,
  };
}
