import { describe, expect, it } from "vitest";
import { FilterLogEventsCommand, GetLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { DescribeTasksCommand, StopTaskCommand } from "@aws-sdk/client-ecs";
import { WorkerLogs, workerStream } from "../src/cloudwatch-logs";
import { WorkerTasks, isAccessDenied } from "../src/worker-tasks";

/** The live run screen's reads of the worker's log group, and Stop run's calls to ECS. */

const TASK = "0123456789abcdef0123456789abcdef";
const GROUP = "/ecs/autopilot-worker";

function awsError(name: string, status: number): Error {
  return Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
}

describe("the worker's log group", () => {
  it("names a task's stream as ECS does, and nothing else", () => {
    expect(workerStream(TASK)).toBe(`run/worker/${TASK}`);
    expect(() => workerStream("../other")).toThrow();
  });

  it("reads a stream from its start, page by page, until CloudWatch hands back the same token", async () => {
    const asked: Record<string, unknown>[] = [];
    const pages: Record<string, { events: { message: string; timestamp: number }[]; next: string }> = {
      start: { events: [{ message: "a", timestamp: 1 }], next: "f/1" },
      "f/1": { events: [], next: "f/2" },
      "f/2": { events: [{ message: "b", timestamp: 2 }], next: "f/2" },
    };
    const logs = new WorkerLogs(GROUP, {
      send: async (command: unknown) => {
        expect(command).toBeInstanceOf(GetLogEventsCommand);
        const input = (command as GetLogEventsCommand).input as unknown as Record<string, unknown>;
        asked.push(input);
        const page = pages[(input.nextToken as string | undefined) ?? "start"]!;
        return { events: page.events, nextForwardToken: page.next };
      },
    } as never);
    const page = await logs.read(TASK);
    expect(page).toEqual({ lines: [{ message: "a", at: 1 }, { message: "b", at: 2 }], next: "f/2" });
    expect(asked[0]).toMatchObject({ logGroupName: GROUP, logStreamName: `run/worker/${TASK}`, startFromHead: true });
    expect(asked[0]).not.toHaveProperty("nextToken");
    // An empty page with a new token is not the end: the next page had a line.
    expect(asked.map((input) => input.nextToken)).toEqual([undefined, "f/1", "f/2"]);
  });

  it("goes on from where a read stopped, and says when a stream does not exist", async () => {
    const tokens: unknown[] = [];
    const logs = new WorkerLogs(GROUP, {
      send: async (command: GetLogEventsCommand) => {
        tokens.push(command.input.nextToken);
        return { events: [], nextForwardToken: command.input.nextToken };
      },
    } as never);
    expect(await logs.read(TASK, "f/9")).toEqual({ lines: [], next: "f/9" });
    expect(tokens).toEqual(["f/9"]);

    const missing = new WorkerLogs(GROUP, {
      send: async () => {
        throw awsError("ResourceNotFoundException", 400);
      },
    } as never);
    expect(await missing.read(TASK)).toBeNull();

    const refused = new WorkerLogs(GROUP, {
      send: async () => {
        throw awsError("AccessDeniedException", 400);
      },
    } as never);
    await expect(refused.read(TASK)).rejects.toThrow("AccessDeniedException");
  });

  it("finds the task whose stream holds a run's events by searching the group", async () => {
    const asked: Record<string, unknown>[] = [];
    const logs = new WorkerLogs(GROUP, {
      send: async (command: unknown) => {
        expect(command).toBeInstanceOf(FilterLogEventsCommand);
        const input = (command as FilterLogEventsCommand).input as unknown as Record<string, unknown>;
        asked.push(input);
        // CloudWatch may answer a page with nothing while it searches on.
        return input.nextToken
          ? { events: [{ logStreamName: `run/worker/${TASK}`, message: "{}" }] }
          : { events: [], nextToken: "more" };
      },
    } as never);
    expect(await logs.findTask("0123456789ab", 1_000)).toBe(TASK);
    expect(asked[0]).toMatchObject({
      logGroupName: GROUP,
      logStreamNamePrefix: "run/worker/",
      filterPattern: '{ $.runId = "0123456789ab" }',
      startTime: 1_000,
    });
    // A run id that could carry anything else into the pattern is not searched for.
    expect(await logs.findTask('x" || $.v = 1', 0)).toBeNull();
    expect(asked).toHaveLength(2);
  });
});

describe("stopping a worker task", () => {
  const RUN = "0123456789ab";
  const task = (change: Record<string, unknown> = {}) => ({
    taskArn: `arn:aws:ecs:us-east-1:111111111111:task/acme-production/${TASK}`,
    lastStatus: "RUNNING",
    desiredStatus: "RUNNING",
    startedBy: "autopilot/eng-42",
    tags: [{ key: "Project", value: "autopilot" }],
    overrides: { containerOverrides: [{ name: "worker", environment: [{ name: "AUTOPILOT_RUN_ID", value: RUN }] }] },
    ...change,
  });

  function ecs(described: Record<string, unknown> | null) {
    const sent: unknown[] = [];
    const tasks = new WorkerTasks("arn:aws:ecs:us-east-1:111111111111:cluster/acme-production", "worker", {
      send: async (command: unknown) => {
        sent.push(command);
        if (command instanceof DescribeTasksCommand) return { tasks: described ? [described] : [], failures: [] };
        return {};
      },
    } as never);
    return { tasks, sent };
  }

  it("stops Autopilot's task for the run, after reading its tags", async () => {
    const { tasks, sent } = ecs(task());
    const outcome = await tasks.stopRun(TASK, RUN, "Stopped from the Autopilot web app by octo-cat");
    expect(outcome).toMatchObject({ kind: "stopped", task: { taskId: TASK, tagged: true, runId: RUN } });
    expect((sent[0] as DescribeTasksCommand).input).toMatchObject({ tasks: [TASK], include: ["TAGS"] });
    expect(sent[1]).toBeInstanceOf(StopTaskCommand);
    expect((sent[1] as StopTaskCommand).input).toMatchObject({
      cluster: "arn:aws:ecs:us-east-1:111111111111:cluster/acme-production",
      task: TASK,
      reason: "Stopped from the Autopilot web app by octo-cat",
    });
  });

  it("never stops a task that is not Autopilot's, or another run's", async () => {
    for (const other of [task({ tags: [] }), task({ startedBy: "ecs-svc/123" }), task({ tags: [{ key: "Project", value: "other-project" }] })]) {
      const { tasks, sent } = ecs(other);
      expect(await tasks.stopRun(TASK, RUN, "r")).toEqual({ kind: "refused", why: "not_autopilot" });
      expect(sent.some((command) => command instanceof StopTaskCommand)).toBe(false);
    }
    const { tasks, sent } = ecs(task({ overrides: { containerOverrides: [] } }));
    expect(await tasks.stopRun(TASK, RUN, "r")).toEqual({ kind: "refused", why: "other_run" });
    expect(sent.some((command) => command instanceof StopTaskCommand)).toBe(false);
  });

  it("stops nothing that is over or already stopping", async () => {
    expect((await ecs(null).tasks.stopRun(TASK, RUN, "r")).kind).toBe("over");
    expect((await ecs(task({ lastStatus: "STOPPED" })).tasks.stopRun(TASK, RUN, "r")).kind).toBe("over");
    const stopping = ecs(task({ desiredStatus: "STOPPED" }));
    expect((await stopping.tasks.stopRun(TASK, RUN, "r")).kind).toBe("stopping");
    expect(stopping.sent).toHaveLength(1);
  });

  it("lets ECS's refusal through, recognisably", async () => {
    const tasks = new WorkerTasks("cluster", "worker", {
      send: async (command: unknown) => {
        if (command instanceof DescribeTasksCommand) return { tasks: [task()] };
        throw awsError("AccessDeniedException", 400);
      },
    } as never);
    const refusal = await tasks.stopRun(TASK, RUN, "r").catch((error: unknown) => error);
    expect(isAccessDenied(refusal)).toBe(true);
    expect(isAccessDenied(awsError("ThrottlingException", 400))).toBe(false);
    expect(isAccessDenied(awsError("Forbidden", 403))).toBe(true);
    expect(isAccessDenied("AccessDenied")).toBe(false);
  });
});
