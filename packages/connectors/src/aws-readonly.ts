import { AmplifyClient, ListJobsCommand } from "@aws-sdk/client-amplify";
import { CloudWatchClient, GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { CloudWatchLogsClient, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { DescribeImagesCommand, ECRClient } from "@aws-sdk/client-ecr";
import { DescribeServicesCommand, DescribeTasksCommand, ECSClient, ListTasksCommand } from "@aws-sdk/client-ecs";
import {
  DescribeTargetHealthCommand,
  ElasticLoadBalancingV2Client,
} from "@aws-sdk/client-elastic-load-balancing-v2";
import { GetHealthCheckStatusCommand, Route53Client } from "@aws-sdk/client-route-53";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";

/**
 * Autopilot's read-only look at AWS, for Runners, Releases and Environments.
 *
 * Production is read through the read-only role (READONLY_ROLE_ARN), which the control
 * function assumes for an hour at a time. That role may only describe: ECS in the shared
 * cluster, the API's images in ECR, the load balancer's target health, CloudWatch metrics,
 * Amplify's branches and jobs, and the status of two Route 53 health checks. It has no
 * DescribeTaskDefinition, GetApp or ListApps, because each of those returns plain environment
 * variables, and nothing here may ever ask for them.
 *
 * The worker's own log group is read with the function's own role, which may read it: see
 * WorkerLogReader at the end.
 */

/** Credentials of the assumed role, as the AWS SDK's clients take them. */
export interface RoleCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
}

/** New credentials are asked for this long before the old ones expire. */
const ROLE_MARGIN_MS = 5 * 60_000;
const ROLE_SECONDS = 3600;

/**
 * Credentials for the read-only role, assumed on first use and again shortly before they
 * expire. Calls that come at once share one AssumeRole. They are never written anywhere.
 */
export function assumedRole(
  roleArn: string,
  sts: Pick<STSClient, "send"> = new STSClient({}),
  now: () => number = Date.now,
): () => Promise<RoleCredentials> {
  let kept: RoleCredentials | undefined;
  let asking: Promise<RoleCredentials> | undefined;
  return async () => {
    const until = kept?.expiration ? kept.expiration.getTime() - ROLE_MARGIN_MS : 0;
    if (kept && now() < until) return kept;
    asking ??= sts
      .send(
        new AssumeRoleCommand({
          RoleArn: roleArn,
          RoleSessionName: "autopilot-production-read",
          DurationSeconds: ROLE_SECONDS,
        }),
      )
      .then((answer) => {
        const c = answer.Credentials;
        if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) {
          throw new Error("AWS gave no credentials for the read-only role");
        }
        kept = {
          accessKeyId: c.AccessKeyId,
          secretAccessKey: c.SecretAccessKey,
          sessionToken: c.SessionToken,
          expiration: c.Expiration ?? new Date(now() + ROLE_SECONDS * 1000),
        };
        return kept;
      })
      .finally(() => {
        asking = undefined;
      });
    return await asking;
  };
}

/** Where production's parts are. Each one is optional: a read whose part is not set says so. */
export interface ProductionPlaces {
  cluster: string;
  apiService?: string;
  apiTargetGroupArn?: string;
  /** The ECR repository the API's images are in. */
  apiRepository?: string;
  amplifyAppId?: string;
  healthChecks: { api?: string; web?: string };
}

export interface ProductionClients {
  ecs: Pick<ECSClient, "send">;
  ecr: Pick<ECRClient, "send">;
  elb: Pick<ElasticLoadBalancingV2Client, "send">;
  cloudwatch: Pick<CloudWatchClient, "send">;
  amplify: Pick<AmplifyClient, "send">;
  route53: Pick<Route53Client, "send">;
}

/** Route 53's metrics are kept in this region only. */
const ROUTE53_METRICS_REGION = "us-east-1";

/** Clients that all speak as the read-only role. */
export function readOnlyClients(roleArn: string): ProductionClients {
  const credentials = assumedRole(roleArn);
  return {
    ecs: new ECSClient({ credentials }),
    ecr: new ECRClient({ credentials }),
    elb: new ElasticLoadBalancingV2Client({ credentials }),
    cloudwatch: new CloudWatchClient({ credentials, region: ROUTE53_METRICS_REGION }),
    amplify: new AmplifyClient({ credentials }),
    route53: new Route53Client({ credentials, region: ROUTE53_METRICS_REGION }),
  };
}

/** One of the API's deployments, as ECS has it. */
export interface ApiDeployment {
  /** PRIMARY is the newest; ACTIVE ones still have tasks while they are replaced. */
  status: string;
  /** COMPLETED, IN_PROGRESS or FAILED. Null when ECS does not say. */
  rollout: string | null;
  rolloutReason: string | null;
  /** The task definition's revision number. */
  revision: number | null;
  desired: number;
  running: number;
  failedTasks: number;
  /** ISO 8601 */
  createdAt: string | null;
  updatedAt: string | null;
}

/** The API service now: its counts, its deployments, and the images its tasks run. */
export interface ApiService {
  status: string;
  desired: number;
  running: number;
  pending: number;
  deployments: ApiDeployment[];
  /** The image tag each running task's API container was started from, where one is known. */
  tags: string[];
}

export interface TargetCounts {
  healthy: number;
  total: number;
  /** Target states other than healthy, by name, such as "unhealthy" or "draining". */
  others: Record<string, number>;
}

export interface CheckerCounts {
  /** Route 53's checkers that found the address answering, of all that reported. */
  healthy: number;
  total: number;
}

/** A health check's metric over a span: the share of the time it was healthy. */
export interface UptimeRead {
  /** 0 to 100. Null when the metric has no data in the span. */
  percent: number | null;
  /** The hours of the span that have data. Fewer than the span while the check is new. */
  hours: number;
}

export interface AmplifyJob {
  id: string;
  commitId: string | null;
  commitMessage: string | null;
  /** ISO 8601 */
  commitTime: string | null;
  startTime: string | null;
  endTime: string | null;
  /** PENDING, PROVISIONING, RUNNING, FAILED, SUCCEED, CANCELLING, CANCELLED. */
  status: string;
  /** RELEASE, RETRY, MANUAL or WEB_HOOK (a push). */
  type: string;
}

const iso = (date: Date | undefined | null) => (date instanceof Date ? date.toISOString() : null);

/** "…:task-definition/acme-production-api-service:57" gives 57. */
export function revisionOf(taskDefinitionArn: string | undefined): number | null {
  const match = /:(\d+)$/.exec(taskDefinitionArn ?? "");
  return match ? Number(match[1]) : null;
}

/** The tag of an image reference such as "…/acme-services:gateway-service-abc1234-17", if it has one. */
export function tagOf(image: string | undefined): string | null {
  if (!image) return null;
  const name = image.split("@")[0]!;
  const slash = name.lastIndexOf("/");
  const colon = name.lastIndexOf(":");
  return colon > slash ? name.slice(colon + 1) : null;
}

const HOUR_MS = 3_600_000;

/** Production's state, read through the read-only role. */
export class ProductionReader {
  constructor(
    private readonly places: ProductionPlaces,
    private readonly clients: ProductionClients,
  ) {}

  /** The API service, its deployments, and the image tags its tasks run. Null when it is not set. */
  async apiService(): Promise<ApiService | null> {
    const { cluster, apiService, apiRepository } = this.places;
    if (!apiService) return null;
    const described = await this.clients.ecs.send(
      new DescribeServicesCommand({ cluster, services: [apiService] }),
    );
    const service = described.services?.[0];
    if (!service) throw new Error(`ECS has no service ${apiService}`);
    const listed = await this.clients.ecs.send(
      new ListTasksCommand({ cluster, serviceName: apiService, desiredStatus: "RUNNING" }),
    );
    const arns = listed.taskArns ?? [];
    const tags: string[] = [];
    if (arns.length > 0) {
      const tasks = await this.clients.ecs.send(
        new DescribeTasksCommand({ cluster, tasks: arns.slice(0, 100) }),
      );
      const digests: string[] = [];
      for (const task of tasks.tasks ?? []) {
        const containers = task.containers ?? [];
        // The API's own container: the one whose image is in the API's repository.
        const own =
          containers.find((c) => apiRepository && (c.image ?? "").includes(`/${apiRepository}`)) ??
          containers[0];
        const tag = tagOf(own?.image);
        if (tag) tags.push(tag);
        else if (own?.imageDigest) digests.push(own.imageDigest);
      }
      if (digests.length > 0 && apiRepository) tags.push(...(await this.tagsOf(apiRepository, digests)));
    }
    return {
      status: service.status ?? "UNKNOWN",
      desired: service.desiredCount ?? 0,
      running: service.runningCount ?? 0,
      pending: service.pendingCount ?? 0,
      deployments: (service.deployments ?? []).map((d) => ({
        status: d.status ?? "UNKNOWN",
        rollout: d.rolloutState ?? null,
        rolloutReason: d.rolloutStateReason ?? null,
        revision: revisionOf(d.taskDefinition),
        desired: d.desiredCount ?? 0,
        running: d.runningCount ?? 0,
        failedTasks: d.failedTasks ?? 0,
        createdAt: iso(d.createdAt),
        updatedAt: iso(d.updatedAt),
      })),
      tags: [...new Set(tags)],
    };
  }

  /** The tags ECR has for images, by digest. */
  private async tagsOf(repositoryName: string, digests: string[]): Promise<string[]> {
    const answer = await this.clients.ecr.send(
      new DescribeImagesCommand({
        repositoryName,
        imageIds: [...new Set(digests)].map((imageDigest) => ({ imageDigest })),
      }),
    );
    return (answer.imageDetails ?? []).flatMap((image) => image.imageTags ?? []);
  }

  /** The API's targets behind the load balancer, by state. Null when the target group is not set. */
  async apiTargets(): Promise<TargetCounts | null> {
    const { apiTargetGroupArn } = this.places;
    if (!apiTargetGroupArn) return null;
    const answer = await this.clients.elb.send(
      new DescribeTargetHealthCommand({ TargetGroupArn: apiTargetGroupArn }),
    );
    const counts: TargetCounts = { healthy: 0, total: 0, others: {} };
    for (const target of answer.TargetHealthDescriptions ?? []) {
      const state = target.TargetHealth?.State ?? "unknown";
      counts.total += 1;
      if (state === "healthy") counts.healthy += 1;
      else counts.others[state] = (counts.others[state] ?? 0) + 1;
    }
    return counts;
  }

  /** What Route 53's checkers last found. Null when that health check is not set. */
  async checkersNow(which: "api" | "web"): Promise<CheckerCounts | null> {
    const id = this.places.healthChecks[which];
    if (!id) return null;
    const answer = await this.clients.route53.send(new GetHealthCheckStatusCommand({ HealthCheckId: id }));
    const reports = (answer.HealthCheckObservations ?? []).map((o) => o.StatusReport?.Status ?? "");
    return {
      healthy: reports.filter((status) => status.startsWith("Success")).length,
      total: reports.length,
    };
  }

  /**
   * The share of the last `days` the health check found the address healthy, from its
   * CloudWatch metric, an hour at a time. Null when that health check is not set.
   */
  async uptime(which: "api" | "web", days: number, now: number): Promise<UptimeRead | null> {
    const id = this.places.healthChecks[which];
    if (!id) return null;
    const values: number[] = [];
    let NextToken: string | undefined;
    let pages = 0;
    do {
      const answer = await this.clients.cloudwatch.send(
        new GetMetricDataCommand({
          MetricDataQueries: [
            {
              Id: "status",
              MetricStat: {
                Metric: {
                  Namespace: "AWS/Route53",
                  MetricName: "HealthCheckStatus",
                  Dimensions: [{ Name: "HealthCheckId", Value: id }],
                },
                Period: 3600,
                Stat: "Average",
              },
              ReturnData: true,
            },
          ],
          StartTime: new Date(now - days * 24 * HOUR_MS),
          EndTime: new Date(now),
          ScanBy: "TimestampAscending",
          NextToken,
        }),
      );
      for (const result of answer.MetricDataResults ?? []) {
        for (const value of result.Values ?? []) {
          if (Number.isFinite(value)) values.push(Math.min(1, Math.max(0, value)));
        }
      }
      NextToken = answer.NextToken;
      pages += 1;
    } while (NextToken && pages < 5);
    if (values.length === 0) return { percent: null, hours: 0 };
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    return { percent: mean * 100, hours: values.length };
  }

  /** The newest jobs of the website's Amplify branch, newest first. Null when the app is not set. */
  async amplifyJobs(branchName: string, max = 50): Promise<AmplifyJob[] | null> {
    const { amplifyAppId } = this.places;
    if (!amplifyAppId) return null;
    const answer = await this.clients.amplify.send(
      new ListJobsCommand({ appId: amplifyAppId, branchName, maxResults: max }),
    );
    return (answer.jobSummaries ?? []).map((job) => ({
      id: job.jobId ?? "",
      commitId: job.commitId ?? null,
      commitMessage: job.commitMessage ?? null,
      commitTime: iso(job.commitTime),
      startTime: iso(job.startTime),
      endTime: iso(job.endTime),
      status: job.status ?? "UNKNOWN",
      type: job.jobType ?? "",
    }));
  }
}

// --- The worker's log group -----------------------------------------------------------

/** One line of a worker's log. */
export interface LogLine {
  /** The stream it is in: run/worker/<task id>. */
  stream: string;
  /** When CloudWatch got it, in ms. */
  at: number;
  message: string;
}

export interface LogSearch {
  /** A CloudWatch Logs filter pattern. */
  pattern: string;
  /** From this time, in ms. */
  since: number;
  until?: number;
  /** Only these streams. */
  streams?: string[];
  /** Pages to read at most. */
  maxPages?: number;
  /** Stop asking for more pages after this long, in ms. */
  budgetMs?: number;
  /** Goes on with a search that stopped, from the token it gave. The rest must be as it was. */
  startToken?: string;
}

export interface LogSearchResult {
  /** Oldest first, as CloudWatch gives them. */
  lines: LogLine[];
  /** False when the pages or the time ran out before the search did. */
  complete: boolean;
  /**
   * Where a search that stopped goes on from: CloudWatch's token, good for a day. Null once
   * the search is complete. A page may hold no line and still move the search on, so this is
   * the only sure way to go on: no line says how far it got.
   */
  nextToken: string | null;
}

/**
 * The worker's log group, read with the function's own role: ECS writes each worker task's
 * output there, one stream per task. Runners finds Autopilot's runs in it.
 */
export class WorkerLogReader {
  constructor(
    private readonly group: string,
    private readonly logs: Pick<CloudWatchLogsClient, "send"> = new CloudWatchLogsClient({}),
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * The lines that fit a pattern, oldest first as CloudWatch gives them, up to a limit on pages
   * and time. A search that stops there gives a token to go on from. A token CloudWatch no
   * longer takes starts the search again from the beginning.
   */
  async search(input: LogSearch): Promise<LogSearchResult> {
    if (input.startToken === undefined) return await this.pages(input, undefined);
    try {
      return await this.pages(input, input.startToken);
    } catch (error) {
      if (!(error instanceof Error && error.name === "InvalidParameterException")) throw error;
      return await this.pages(input, undefined);
    }
  }

  private async pages(input: LogSearch, startToken: string | undefined): Promise<LogSearchResult> {
    const started = this.now();
    const lines: LogLine[] = [];
    let nextToken = startToken;
    let pages = 0;
    const maxPages = input.maxPages ?? 20;
    do {
      const answer = await this.logs.send(
        new FilterLogEventsCommand({
          logGroupName: this.group,
          filterPattern: input.pattern,
          startTime: input.since,
          endTime: input.until,
          logStreamNames: input.streams,
          nextToken,
        }),
      );
      for (const event of answer.events ?? []) {
        if (typeof event.message !== "string" || typeof event.logStreamName !== "string") continue;
        lines.push({ stream: event.logStreamName, at: event.timestamp ?? 0, message: event.message });
      }
      nextToken = answer.nextToken || undefined;
      pages += 1;
      if (nextToken && (pages >= maxPages || this.now() - started > (input.budgetMs ?? 8_000))) {
        return { lines, complete: false, nextToken };
      }
    } while (nextToken);
    return { lines, complete: true, nextToken: null };
  }
}
