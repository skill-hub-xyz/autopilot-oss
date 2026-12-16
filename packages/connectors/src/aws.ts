import {
  DescribeTasksCommand,
  ECSClient,
  ListTasksCommand,
  RunTaskCommand,
  type Task,
} from "@aws-sdk/client-ecs";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { startedByFor, startedByForTask } from "@autopilot/core";

export interface WorkerPlacement {
  clusterArn: string;
  /** Task definition family. */
  taskDefinition: string;
  containerName: string;
  subnetIds: string[];
  securityGroupId: string;
}

/** What ECS says about one task. */
export interface TaskState {
  /** PROVISIONING, PENDING, RUNNING, STOPPED and the steps between. */
  lastStatus: string;
  /** For example TaskFailedToStart or EssentialContainerExited. */
  stopCode?: string;
  stoppedReason?: string;
  /** The worker container's own reason, for example an image that could not be pulled. */
  containerReason?: string;
  exitCode?: number;
  /** The run the task was started for, read back from what the launch passed in. */
  runId?: string;
  /**
   * Where the run calls back: the control function's address, as the launch passed it in. A run
   * found stopped starts again calling back there when the function knows no better (watch.ts).
   */
  controlUrl?: string;
}

/** One line about a task, for the self-check. */
export interface TaskSummary extends TaskState {
  /** The last part of the task's ARN. */
  taskId: string;
  /** For example autopilot/eng-42. */
  startedBy?: string;
  createdAt?: string;
  stoppedAt?: string;
}

/** What a task's status reads when the function is not allowed to describe it. */
export const UNREADABLE = "UNREADABLE";

/**
 * ECS already holds another request under this client token, so it started nothing for
 * this one. ECS names the tasks that request started, when it has any.
 */
/** The most tasks of one status read in one listing: far more than ever run, or stop within the hour ECS remembers them. */
const MAX_LISTED_TASKS = 1_000;

export class LaunchConflict extends Error {
  constructor(readonly taskArns: readonly string[]) {
    super("ECS already has another request under this client token");
    this.name = "LaunchConflict";
  }
}

type EcsLike = Pick<ECSClient, "send">;

/**
 * Starts worker tasks. Where a task runs is fixed here, from the function's own
 * configuration: IAM cannot limit the subnets, the security group or the launch type of
 * RunTask, so nothing in a request may choose them.
 */
export class WorkerLauncher {
  constructor(
    private readonly placement: WorkerPlacement,
    private readonly ecs: EcsLike = new ECSClient({}),
  ) {}

  /** Worker tasks that are running or about to. */
  async countRunning(): Promise<number> {
    let count = 0;
    let nextToken: string | undefined;
    do {
      const page = await this.ecs.send(
        new ListTasksCommand({
          cluster: this.placement.clusterArn,
          family: this.placement.taskDefinition,
          desiredStatus: "RUNNING",
          nextToken,
        }),
      );
      count += page.taskArns?.length ?? 0;
      nextToken = page.nextToken;
    } while (nextToken);
    return count;
  }

  /** Running tasks started for this ticket. ECS allows no other filter beside startedBy. */
  async findForIssue(issueKey: string): Promise<string[]> {
    const page = await this.ecs.send(
      new ListTasksCommand({
        cluster: this.placement.clusterArn,
        startedBy: startedByFor(issueKey),
      }),
    );
    return page.taskArns ?? [];
  }

  /** Null when ECS does not know the task (yet). */
  async describe(taskArn: string): Promise<TaskState | null> {
    const result = await this.ecs.send(
      new DescribeTasksCommand({ cluster: this.placement.clusterArn, tasks: [taskArn] }),
    );
    const task = result.tasks?.[0];
    return task ? this.stateOf(task) : null;
  }

  /**
   * Of everything the launch passed in, only the run's id and the address it calls back are
   * read back. The run token sits beside them and is never copied anywhere.
   */
  private stateOf(task: Task): TaskState {
    const container = task.containers?.find((c) => c.name === this.placement.containerName);
    const passedIn = (name: string) =>
      task.overrides?.containerOverrides
        ?.find((c) => c.name === this.placement.containerName)
        ?.environment?.find((variable) => variable.name === name)?.value;
    const controlUrl = passedIn("AUTOPILOT_CONTROL_URL");
    return {
      lastStatus: task.lastStatus ?? "UNKNOWN",
      stopCode: task.stopCode,
      stoppedReason: task.stoppedReason,
      containerReason: container?.reason,
      exitCode: container?.exitCode,
      runId: passedIn("AUTOPILOT_RUN_ID"),
      ...(controlUrl ? { controlUrl } : {}),
    };
  }

  /**
   * The worker tasks ECS still remembers, oldest first: the running ones, and those that
   * stopped within about the last hour. With no logs, this is where a run that died without
   * a word can still be seen.
   */
  async recentTasks(): Promise<TaskSummary[]> {
    // Every running task: runs have no cap on how many go at once, and one left out would be
    // taken for over. And every stopped one ECS still remembers: one left out is a lost run the
    // tick never sees, nor starts again (tick.ts).
    const arns: string[] = [];
    for (const desiredStatus of ["RUNNING", "STOPPED"] as const) {
      const listed = arns.length;
      let nextToken: string | undefined;
      do {
        const page = await this.ecs.send(
          new ListTasksCommand({
            cluster: this.placement.clusterArn,
            family: this.placement.taskDefinition,
            desiredStatus,
            maxResults: 100,
            nextToken,
          }),
        );
        arns.push(...(page.taskArns ?? []));
        nextToken = page.nextToken;
      } while (nextToken !== undefined && arns.length - listed < MAX_LISTED_TASKS);
    }
    if (arns.length === 0) return [];

    const taskId = (arn: string | undefined) => arn?.split("/").pop() ?? "unknown";
    const summaries: TaskSummary[] = [];
    const add = (tasks: Task[] | undefined) => {
      for (const task of tasks ?? []) {
        summaries.push({
          taskId: taskId(task.taskArn),
          startedBy: task.startedBy,
          createdAt: task.createdAt?.toISOString(),
          stoppedAt: task.stoppedAt?.toISOString(),
          ...this.stateOf(task),
        });
      }
    };
    const describe = (tasks: string[]) =>
      this.ecs.send(new DescribeTasksCommand({ cluster: this.placement.clusterArn, tasks }));
    // ECS describes at most 100 tasks at a time.
    for (let at = 0; at < arns.length; at += 100) {
      const batch = arns.slice(at, at + 100);
      try {
        add((await describe(batch)).tasks);
      } catch {
        // The function may describe only tasks that carry Autopilot's tag. One task of this
        // family started without it (by hand, say) can make ECS refuse the whole list. So ask
        // again one task at a time.
        for (const arn of batch) {
          try {
            add((await describe([arn])).tasks);
          } catch {
            // Shown as unreadable below.
          }
        }
      }
    }
    // A task that was listed and then not described is shown as such, never left out.
    const described = new Set(summaries.map((summary) => summary.taskId));
    for (const arn of arns) {
      if (!described.has(taskId(arn))) {
        summaries.push({ taskId: taskId(arn), lastStatus: UNREADABLE });
      }
    }
    return summaries.sort((a, b) => (a.createdAt ?? "").localeCompare(b.createdAt ?? ""));
  }

  /**
   * Starts one task. ECS keeps a client token for a day, or for an hour after its task has
   * stopped if that is sooner. The very same request under the same token gets the same
   * task back. A different request under it starts nothing: that is a LaunchConflict.
   */
  /** A run on a ticket names the ticket. A task that belongs to no ticket names its kind. */
  async launch(
    input: ({ issueKey: string } | { task: string }) & {
      /** Repeating a call with the same token does not start a second task. */
      clientToken: string;
      environment: Record<string, string>;
    },
  ): Promise<string> {
    const command = new RunTaskCommand({
      cluster: this.placement.clusterArn,
      taskDefinition: this.placement.taskDefinition,
      // Always Fargate, whatever a shared cluster's default capacity is.
      launchType: "FARGATE",
      count: 1,
      clientToken: input.clientToken,
      startedBy: "task" in input ? startedByForTask(input.task) : startedByFor(input.issueKey),
      networkConfiguration: {
        awsvpcConfiguration: {
          subnets: this.placement.subnetIds,
          securityGroups: [this.placement.securityGroupId],
          // Public subnets and no NAT: without a public IP the task has no way out.
          assignPublicIp: "ENABLED",
        },
      },
      overrides: {
        containerOverrides: [
          {
            name: this.placement.containerName,
            environment: Object.entries(input.environment).map(([name, value]) => ({
              name,
              value,
            })),
          },
        ],
      },
      tags: [{ key: "Project", value: "autopilot" }],
    });
    const result = await this.ecs.send(command).catch((error: unknown) => {
      if (error instanceof Error && error.name === "ConflictException") {
        const arns = (error as { resourceIds?: unknown }).resourceIds;
        throw new LaunchConflict(
          Array.isArray(arns) ? arns.filter((arn): arn is string => typeof arn === "string") : [],
        );
      }
      throw error;
    });
    const failure = result.failures?.[0];
    if (failure) throw new Error(`ECS did not start the task: ${failure.reason ?? "unknown"}`);
    const arn = result.tasks?.[0]?.taskArn;
    if (!arn) throw new Error("ECS did not return a task");
    return arn;
  }
}

/** Reads a Secrets Manager secret whose value is one JSON object of strings. */
export async function loadSecretJson(
  secretId: string,
  client: Pick<SecretsManagerClient, "send"> = new SecretsManagerClient({}),
): Promise<Record<string, string>> {
  const result = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
  if (!result.SecretString) throw new Error("The secret has no value yet");
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.SecretString);
  } catch {
    throw new Error("The secret is not a JSON object");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("The secret is not a JSON object");
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/** Hands a job to a Lambda function without waiting for it. */
export async function invokeAsync(
  functionName: string,
  payload: unknown,
  client: Pick<LambdaClient, "send"> = new LambdaClient({}),
): Promise<void> {
  const result = await client.send(
    new InvokeCommand({
      FunctionName: functionName,
      InvocationType: "Event",
      Payload: Buffer.from(JSON.stringify(payload), "utf8"),
    }),
  );
  if (result.StatusCode !== 202) {
    throw new Error(`Lambda did not accept the job (status ${result.StatusCode})`);
  }
}
