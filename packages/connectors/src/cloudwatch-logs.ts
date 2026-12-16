import {
  CloudWatchLogsClient,
  FilterLogEventsCommand,
  GetLogEventsCommand,
} from "@aws-sdk/client-cloudwatch-logs";

/**
 * The worker's log group, read back for the live run screen.
 *
 * ECS hands what each worker task prints to CloudWatch Logs, one stream per task, named
 * `run/worker/<task id>`: the task definition's stream prefix is `run` and its container is
 * `worker` (the AWS install's task definition). The control function's role may read the group with
 * GetLogEvents, FilterLogEvents and DescribeLogStreams. Nothing here writes.
 *
 * What a task prints is not all events: the worker's own log lines are there too. Telling them
 * apart is the reader's job (parseRunEventLine in @autopilot/core).
 */

/** An ECS task's id: the last part of its ARN. */
export const TASK_ID = /^[0-9a-f]{32}$/;

export const WORKER_STREAM_PREFIX = "run/worker/";

const RUN_ID = /^[0-9a-f]{12}$/;

/** The stream a worker task prints to. */
export function workerStream(taskId: string): string {
  if (!TASK_ID.test(taskId)) throw new Error("Not an ECS task id");
  return `${WORKER_STREAM_PREFIX}${taskId}`;
}

export interface LogLine {
  message: string;
  /** When CloudWatch took the line, in ms. */
  at: number;
}

export interface LogPage {
  /** Oldest first. */
  lines: LogLine[];
  /** Where the next read starts. Reading from it gives only lines that came after these. */
  next: string;
}

type LogsLike = Pick<CloudWatchLogsClient, "send">;

/** Lines asked for per page. CloudWatch gives at most 1 MB a page, whatever is asked. */
const PAGE_LINES = 1_000;
/** Pages read per call. Whoever asks comes back for the rest. Three pages stay under Lambda's 6 MB answer. */
const MAX_PAGES = 3;
/** Pages searched for a run's stream before giving up. */
const MAX_SEARCH_PAGES = 10;

export class WorkerLogs {
  constructor(
    readonly group: string,
    private readonly logs: LogsLike = new CloudWatchLogsClient({}),
  ) {}

  /**
   * What a task printed: from the start of its stream, or from where an earlier read stopped.
   * Null when the stream does not exist: the task has not printed yet, or its log is gone.
   */
  async read(taskId: string, after?: string): Promise<LogPage | null> {
    const lines: LogLine[] = [];
    let token = after || undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      let answer;
      try {
        answer = await this.logs.send(
          new GetLogEventsCommand({
            logGroupName: this.group,
            logStreamName: workerStream(taskId),
            startFromHead: true,
            limit: PAGE_LINES,
            ...(token === undefined ? {} : { nextToken: token }),
          }),
        );
      } catch (error) {
        if (errorName(error) === "ResourceNotFoundException" && page === 0) return null;
        throw error;
      }
      for (const event of answer.events ?? []) {
        if (typeof event.message === "string") lines.push({ message: event.message, at: event.timestamp ?? 0 });
      }
      const next = answer.nextForwardToken;
      // At the end of the stream CloudWatch hands back the token it was given. A page can come
      // back empty with a new token while there is more, so an empty page alone ends nothing.
      if (!next || next === token) break;
      token = next;
    }
    return { lines, next: token ?? "" };
  }

  /**
   * The task whose stream holds a run's events, found by searching the group for them. For a
   * run that ECS no longer lists. Null when no stream since `since` (ms) has one.
   */
  async findTask(runId: string, since: number): Promise<string | null> {
    if (!RUN_ID.test(runId)) return null;
    let token: string | undefined;
    for (let page = 0; page < MAX_SEARCH_PAGES; page++) {
      const answer = await this.logs.send(
        new FilterLogEventsCommand({
          logGroupName: this.group,
          logStreamNamePrefix: WORKER_STREAM_PREFIX,
          // Every event is one JSON object and names its run.
          filterPattern: `{ $.runId = "${runId}" }`,
          startTime: since,
          limit: 1,
          ...(token === undefined ? {} : { nextToken: token }),
        }),
      );
      for (const event of answer.events ?? []) {
        const stream = event.logStreamName ?? "";
        const taskId = stream.startsWith(WORKER_STREAM_PREFIX) ? stream.slice(WORKER_STREAM_PREFIX.length) : "";
        if (TASK_ID.test(taskId)) return taskId;
      }
      token = answer.nextToken;
      if (!token) break;
    }
    return null;
  }
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "";
}
