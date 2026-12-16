import {
  ProductionReader,
  WorkerLogReader,
  readOnlyClients,
  type AmplifyJob,
  type ApiService,
  type CheckerCounts,
  type LogSearch,
  type LogSearchResult,
  type TargetCounts,
  type UptimeRead,
} from "@autopilot/connectors/aws-readonly";
import {
  GitHubActions,
  GitHubShipped,
  type JobList,
  type ShippedPull,
  type Workflow,
  type WorkflowRun,
} from "@autopilot/connectors/github-actions";
import { wholeBucket, type BucketObjects } from "@autopilot/connectors/file-store";
import type { PortBase } from "../../ports";
import { linearTickets } from "./linear-tickets";
import { emptyOpsMemory, type OpsMemory } from "./memory";
import { transcriptReader } from "./transcripts";

/**
 * Runners, Releases and Environments: what this area needs from outside that Deps does not
 * already give. GitHub Actions and merged pull requests, with tokens the handlers bring; the
 * read-only role for production; the worker's log group; and one way to make a ticket.
 * Change the interface and the factory together, here. Tests replace the whole port.
 */

/** One repository's Actions. "actions" tokens read; only rerunJob needs a "rerun" token. */
export interface ActionsPort {
  runs(since: number, maxPages?: number): Promise<{ runs: WorkflowRun[]; more: boolean }>;
  workflows(): Promise<Workflow[]>;
  workflowRuns(workflowId: number, count?: number, branch?: string): Promise<WorkflowRun[]>;
  run(id: number): Promise<WorkflowRun | null>;
  jobs(runId: number, attempt: number): Promise<JobList>;
  unfinishedRuns(workflowId: number): Promise<WorkflowRun[]>;
  durationSeconds(runId: number): Promise<number | null>;
  jobLog(jobId: number): Promise<string | null>;
  /** A job's whole log in pieces of text as they arrive. Null when GitHub has it no more. */
  jobLogPieces(jobId: number): Promise<AsyncIterable<string> | null>;
  rerunJob(jobId: number): Promise<void>;
}

/** One repository's merged pull requests ("pulls" token) and branch heads ("read" token). */
export interface ShippedPort {
  mergedPulls(since: number, maxPages?: number): Promise<{ pulls: ShippedPull[]; more: boolean }>;
  headSha(branch: string): Promise<string | null>;
}

/** Production, through the read-only role. A read whose part is not set answers null. */
export interface ProductionPort {
  apiService(): Promise<ApiService | null>;
  apiTargets(): Promise<TargetCounts | null>;
  checkersNow(which: "api" | "web"): Promise<CheckerCounts | null>;
  uptime(which: "api" | "web", days: number, now: number): Promise<UptimeRead | null>;
  amplifyJobs(branchName: string, max?: number): Promise<AmplifyJob[] | null>;
}

export interface WorkerLogsPort {
  search(input: LogSearch): Promise<LogSearchResult>;
}

/** Claude Code's transcript of a run, as its worker saved it (runs/transcript.ts). */
export interface TranscriptsPort {
  /** The whole transcript, one JSON message a line. Null when there is none. Throws when it cannot be read. */
  read(runId: string): Promise<string | null>;
}

/**
 * The bucket's conditional reads and writes, for the flaky marks: a write that lands only on
 * the version read, so two marks made at once both stay. ObjectStore in @autopilot/connectors
 * has them.
 */
export interface TaggedObjects {
  /** The JSON at a key and its ETag. Null when there is nothing there. `signal` stops the request. */
  getJsonTagged(key: string, options?: { signal?: AbortSignal }): Promise<{ value: unknown; etag: string } | null>;
  /** Writes only when the condition holds, and gives the new ETag. Null when it does not. */
  putJsonIf(
    key: string,
    value: unknown,
    condition: { ifNoneMatch: "*" } | { ifMatch: string },
    options?: { signal?: AbortSignal },
  ): Promise<string | null>;
}

/** Makes a ticket in Linear, with no label: nothing starts on it. */
export interface TicketMaker {
  /**
   * `id` is the ticket's own id, made from what it is for: a second call with it makes no
   * second ticket, and answers with the first one.
   */
  create(input: {
    id: string;
    teamKey: string;
    title: string;
    description: string;
  }): Promise<{ key: string; url: string; made: boolean }>;
}

export interface OpsPort {
  /** What this area keeps between calls while Lambda keeps this copy warm. */
  memory: OpsMemory;
  actions(token: string, owner: string, name: string): ActionsPort;
  shipped(token: string, owner: string, name: string): ShippedPort;
  /** Null until the read-only role is set, and while no AWS credentials are present. */
  production: ProductionPort | null;
  /**
   * Test the runner's record, the upload its worker makes, and reading that back (runner-check.ts).
   * Null until the bucket exists. Left out: none.
   */
  checks?: Pick<BucketObjects, "getJsonTagged" | "putJsonIf" | "putJson" | "uploadUrl" | "getBytes"> | null;
  /** False when no AWS credentials are present (runtime.ts): production on AWS is not read, and the pages say so. Left out: they are. */
  awsCredentials?: boolean;
  /** Null until the worker's log group is set. */
  workerLogs: WorkerLogsPort | null;
  /** Null until the bucket exists. */
  writes: TaggedObjects | null;
  /** Null until the bucket exists. Left out by tests that read no run log. */
  transcripts?: TranscriptsPort | null;
  tickets: TicketMaker;
}

export function opsPort(base: PortBase): OpsPort {
  const ui = base.env.ui;
  // Production on AWS is read only with credentials to read it: the docker runtime may have none.
  const credentials = base.runtime?.awsCredentials !== false;
  return {
    ...(credentials ? {} : { awsCredentials: false }),
    memory: emptyOpsMemory(),
    actions: (token, owner, name) => new GitHubActions(token, owner, name),
    shipped: (token, owner, name) => new GitHubShipped(token, owner, name),
    production: ui.readonlyRoleArn && credentials
      ? new ProductionReader(
          {
            // Production's own cluster when it has one of its own, else the workers'. Read at
            // each use: the install seed may give it after this is built (install-seed.ts).
            get cluster() {
              return ui.prodCluster ?? base.env.clusterArn;
            },
            apiService: ui.prodApiService,
            apiTargetGroupArn: ui.prodApiTargetGroupArn,
            apiRepository: ui.prodApiEcrRepository,
            amplifyAppId: ui.prodWebAmplifyAppId,
            healthChecks: { api: ui.healthCheckApiId, web: ui.healthCheckWebId },
          },
          readOnlyClients(ui.readonlyRoleArn),
        )
      : null,
    workerLogs: base.runtime?.workers?.search ?? (ui.workerLogGroup ? new WorkerLogReader(ui.workerLogGroup) : null),
    writes: wholeBucket(base.objects),
    checks: wholeBucket(base.objects),
    transcripts: base.objects ? transcriptReader(base.objects) : null,
    tickets: linearTickets(async () => (await base.secrets()).linearApiKey),
  };
}
