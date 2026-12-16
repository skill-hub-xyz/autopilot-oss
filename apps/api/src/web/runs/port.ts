import { WorkerLogs, type LogPage } from "@autopilot/connectors/cloudwatch-logs";
import { wholeBucket } from "@autopilot/connectors/file-store";
import { WorkerTasks, type StopOutcome, type WorkerTask } from "@autopilot/connectors/worker-tasks";
import type { PortBase } from "../../ports";
import type { SessionObjects } from "./sessions";

/**
 * The live run screen: what this area needs from outside that Deps does not already give.
 * CloudWatch Logs for the worker's events, ECS to stop a task, and the bucket's conditional
 * writes for a session's records. Transcripts go through the bucket every area shares
 * (`deps.ui.objects`). Change the interface and the factory together, here.
 * Tests replace the whole port.
 */
export interface RunsPort {
  /** The worker's log group. Null until WORKER_LOG_GROUP is set. */
  logs: RunLogsPort | null;
  tasks: RunTasksPort;
  /** Where a coding run's session keeps what it asks and is told (sessions.ts). Null or left out without a bucket. */
  sessions?: SessionObjects | null;
}

/** See WorkerLogs in @autopilot/connectors/cloudwatch-logs. */
export interface RunLogsPort {
  /** What a task printed, from the start or from `after`. Null when it has no stream. */
  read(taskId: string, after?: string): Promise<LogPage | null>;
  /** The task whose stream holds a run's events, searched for since `since` (ms). */
  findTask(runId: string, since: number): Promise<string | null>;
}

/** See WorkerTasks in @autopilot/connectors/worker-tasks. */
export interface RunTasksPort {
  /** Null when ECS does not know the task. */
  describe(taskId: string): Promise<WorkerTask | null>;
  /** Stops the task if it is Autopilot's and the run's. */
  stopRun(taskId: string, runId: string, reason: string): Promise<StopOutcome>;
}

export function runsPort(base: PortBase): RunsPort {
  const group = base.env.ui.workerLogGroup;
  // Another runtime's workers (runtime.ts): their logs and their stopping, in CloudWatch's and ECS's place.
  const workers = base.runtime?.workers;
  return {
    logs: workers?.logs ?? (group ? new WorkerLogs(group) : null),
    tasks: workers?.tasks ?? new WorkerTasks(base.env.clusterArn, base.env.containerName),
    sessions: wholeBucket(base.objects),
  };
}
