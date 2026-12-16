import { DescribeTasksCommand, ECSClient, StopTaskCommand, type Task } from "@aws-sdk/client-ecs";

/**
 * Stop run: ECS's view of one worker task, and the call that stops it.
 *
 * The control function's role may stop only tasks in the cluster that carry the tag
 * Project=autopilot (the AWS install's policy). That rule was proven in the IAM simulator
 * only, so the same check is made here first, with the run's id beside it: a task is stopped
 * only when it is Autopilot's and was started for the run the person is looking at.
 */

/** The tag every task Autopilot starts carries, and the only tasks it may stop. */
export const PROJECT_TAG = { key: "Project", value: "autopilot" } as const;

export interface WorkerTask {
  taskId: string;
  /** PROVISIONING, PENDING, RUNNING, STOPPED and the steps between. */
  lastStatus: string;
  /** STOPPED once a stop has been asked for, by anyone. */
  desiredStatus: string;
  /** It carries Project=autopilot. */
  tagged: boolean;
  /** For example autopilot/eng-42. */
  startedBy?: string;
  /** The run it was started for, read back from what the launch passed in. */
  runId?: string;
  /** ISO 8601 */
  stoppedAt?: string;
}

export type StopOutcome =
  /** ECS took the stop. The worker hears SIGTERM, and is killed about 30 seconds later. */
  | { kind: "stopped"; task: WorkerTask }
  /** A stop had been asked for already. */
  | { kind: "stopping"; task: WorkerTask }
  /** The task has stopped, or ECS no longer knows it (it forgets a task about an hour after). */
  | { kind: "over"; task: WorkerTask | null }
  /** Not Autopilot's task, or not this run's: it is never stopped. */
  | { kind: "refused"; why: "not_autopilot" | "other_run" };

type EcsLike = Pick<ECSClient, "send">;

export class WorkerTasks {
  constructor(
    private readonly cluster: string,
    /** The worker's container: what the launch passed in is read from its overrides. */
    private readonly containerName: string,
    private readonly ecs: EcsLike = new ECSClient({}),
  ) {}

  /** Null when ECS does not know the task. */
  async describe(taskId: string): Promise<WorkerTask | null> {
    const answer = await this.ecs.send(
      new DescribeTasksCommand({ cluster: this.cluster, tasks: [taskId], include: ["TAGS"] }),
    );
    const task = answer.tasks?.[0];
    return task ? this.read(task, taskId) : null;
  }

  /**
   * Stops a run's task, after checking that it is Autopilot's and the run's. Throws what ECS
   * throws: AccessDeniedException when its role may not, which callers should show as such.
   */
  async stopRun(taskId: string, runId: string, reason: string): Promise<StopOutcome> {
    const task = await this.describe(taskId);
    if (!task) return { kind: "over", task: null };
    if (!task.tagged || !task.startedBy?.startsWith("autopilot/")) return { kind: "refused", why: "not_autopilot" };
    if (task.runId !== runId) return { kind: "refused", why: "other_run" };
    if (task.lastStatus === "STOPPED") return { kind: "over", task };
    if (task.desiredStatus === "STOPPED") return { kind: "stopping", task };
    await this.ecs.send(
      // ECS shows the reason beside the stopped task. Kept short, as its console shows it.
      new StopTaskCommand({ cluster: this.cluster, task: taskId, reason: reason.slice(0, 255) }),
    );
    return { kind: "stopped", task };
  }

  /** Of everything the launch passed in, only the run's id is read back. */
  private read(task: Task, taskId: string): WorkerTask {
    const passedIn = task.overrides?.containerOverrides
      ?.find((container) => container.name === this.containerName)
      ?.environment?.find((variable) => variable.name === "AUTOPILOT_RUN_ID");
    return {
      taskId: task.taskArn?.split("/").pop() ?? taskId,
      lastStatus: task.lastStatus ?? "UNKNOWN",
      desiredStatus: task.desiredStatus ?? "UNKNOWN",
      tagged: (task.tags ?? []).some((tag) => tag.key === PROJECT_TAG.key && tag.value === PROJECT_TAG.value),
      startedBy: task.startedBy,
      runId: passedIn?.value,
      stoppedAt: task.stoppedAt?.toISOString(),
    };
  }
}

/** True when AWS refused a call for want of permission. */
export function isAccessDenied(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
  return /AccessDenied|UnauthorizedOperation|NotAuthorized/.test(error.name) || status === 403;
}
