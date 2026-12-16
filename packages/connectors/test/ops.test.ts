import { describe, expect, it } from "vitest";
import { ListJobsCommand } from "@aws-sdk/client-amplify";
import { GetMetricDataCommand } from "@aws-sdk/client-cloudwatch";
import { FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { DescribeImagesCommand } from "@aws-sdk/client-ecr";
import { DescribeServicesCommand, DescribeTasksCommand, ListTasksCommand } from "@aws-sdk/client-ecs";
import { DescribeTargetHealthCommand } from "@aws-sdk/client-elastic-load-balancing-v2";
import { GetHealthCheckStatusCommand } from "@aws-sdk/client-route-53";
import { AssumeRoleCommand } from "@aws-sdk/client-sts";
import {
  ProductionReader,
  WorkerLogReader,
  assumedRole,
  revisionOf,
  tagOf,
  type ProductionClients,
} from "../src/aws-readonly";
import { GitHubActions, GitHubShipped, LOG_TAIL_BYTES, readTail } from "../src/github-actions";
import type { FetchLike } from "../src/http";

/**
 * Runners, Releases and Environments: what their two connectors send to GitHub and AWS, and
 * what they make of the answers. Nothing here reaches a real service.
 */

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  redirect?: string;
}

function fakeFetch(answer: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      redirect: init?.redirect,
    };
    calls.push(call);
    return answer(call);
  };
  return { fetchImpl, calls };
}

const jsonAnswer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const RAW_RUN = {
  id: 101,
  workflow_id: 7,
  name: "Test",
  path: ".github/workflows/test.yml",
  event: "pull_request",
  head_branch: "autopilot/eng-611-project-hub",
  head_sha: "a".repeat(40),
  status: "completed",
  conclusion: "failure",
  run_number: 12,
  run_attempt: 2,
  created_at: "2026-12-05T10:00:00Z",
  run_started_at: "2026-12-05T10:01:00Z",
  updated_at: "2026-12-05T10:05:00Z",
  html_url: "https://github.com/acme/app/actions/runs/101",
  display_title: "Project hub",
  head_commit: { timestamp: "2026-12-05T09:59:00Z" },
};

describe("GitHub Actions", () => {
  it("lists the runs created since a day, 100 to a page, and reads what Runners needs of each", async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonAnswer({ total_count: 1, workflow_runs: [RAW_RUN] }));
    const actions = new GitHubActions("actions-token", "acme", "app", fetchImpl);
    const read = await actions.runs(Date.parse("2026-11-05T12:00:00Z"));
    expect(read).toEqual({
      more: false,
      runs: [
        {
          id: 101,
          workflowId: 7,
          name: "Test",
          path: ".github/workflows/test.yml",
          event: "pull_request",
          branch: "autopilot/eng-611-project-hub",
          sha: "a".repeat(40),
          status: "completed",
          conclusion: "failure",
          runNumber: 12,
          runAttempt: 2,
          createdAt: "2026-12-05T10:00:00Z",
          startedAt: "2026-12-05T10:01:00Z",
          updatedAt: "2026-12-05T10:05:00Z",
          url: RAW_RUN.html_url,
          title: "Project hub",
          commitAt: "2026-12-05T09:59:00Z",
          pulls: [],
        },
      ],
    });
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/repos/acme/app/actions/runs");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      created: ">=2026-11-05",
      per_page: "100",
      page: "1",
      exclude_pull_requests: "true",
    });
    expect(calls[0]!.headers.authorization).toBe("Bearer actions-token");
  });

  it("reads one workflow's newest runs on one branch", async () => {
    const { fetchImpl, calls } = fakeFetch(() => jsonAnswer({ workflow_runs: [RAW_RUN] }));
    const runs = await new GitHubActions("t", "acme", "app", fetchImpl).workflowRuns(7, 1, "feature/a b");
    expect(runs.map((one) => one.id)).toEqual([RAW_RUN.id]);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/repos/acme/app/actions/workflows/7/runs");
    expect(Object.fromEntries(url.searchParams)).toEqual({ per_page: "1", branch: "feature/a b" });
  });

  it("reads page after page until one is short, and says when the pages ran out first", async () => {
    const page = (n: number, count: number) =>
      Array.from({ length: count }, (_, i) => ({ ...RAW_RUN, id: n * 1000 + i }));
    const short = fakeFetch((call) => {
      const n = Number(new URL(call.url).searchParams.get("page"));
      return jsonAnswer({ total_count: 150, workflow_runs: page(n, n === 1 ? 100 : 50) });
    });
    const read = await new GitHubActions("t", "o", "r", short.fetchImpl).runs(0);
    expect(read.runs).toHaveLength(150);
    expect(read.more).toBe(false);
    expect(short.calls).toHaveLength(2);

    const full = fakeFetch((call) => {
      const n = Number(new URL(call.url).searchParams.get("page"));
      return jsonAnswer({ total_count: 900, workflow_runs: page(n, 100) });
    });
    const capped = await new GitHubActions("t", "o", "r", full.fetchImpl).runs(0, 2);
    expect(capped.runs).toHaveLength(200);
    expect(capped.more).toBe(true);
    expect(full.calls).toHaveLength(2);
  });

  it("reads one attempt's jobs, a run's timing, and a run that is not there as null", async () => {
    const { fetchImpl, calls } = fakeFetch((call) => {
      if (call.url.includes("/attempts/2/jobs")) {
        return jsonAnswer({
          jobs: [
            {
              id: 9,
              name: "test",
              status: "completed",
              conclusion: "failure",
              started_at: "2026-12-05T10:01:02Z",
              completed_at: "2026-12-05T10:03:00Z",
              html_url: "https://github.com/acme/site/actions/runs/101/job/9",
              steps: [
                {
                  name: "Install",
                  number: 1,
                  status: "completed",
                  conclusion: "success",
                  started_at: "2026-12-05T10:01:02Z",
                  completed_at: "2026-12-05T10:01:40Z",
                },
                { name: "Run tests", number: 2, status: "in_progress", conclusion: null, started_at: "2026-12-05T10:01:40Z" },
              ],
            },
          ],
        });
      }
      if (call.url.endsWith("/timing")) return jsonAnswer({ run_duration_ms: 125_400 });
      return jsonAnswer({ message: "Not Found" }, 404);
    });
    const actions = new GitHubActions("t", "acme", "site", fetchImpl);
    expect(await actions.jobs(101, 2)).toEqual({
      jobs: [
        {
          id: 9,
          name: "test",
          status: "completed",
          conclusion: "failure",
          startedAt: "2026-12-05T10:01:02Z",
          completedAt: "2026-12-05T10:03:00Z",
          url: "https://github.com/acme/site/actions/runs/101/job/9",
          steps: [
            {
              name: "Install",
              number: 1,
              status: "completed",
              conclusion: "success",
              startedAt: "2026-12-05T10:01:02Z",
              completedAt: "2026-12-05T10:01:40Z",
            },
            { name: "Run tests", number: 2, status: "in_progress", conclusion: null, startedAt: "2026-12-05T10:01:40Z", completedAt: null },
          ],
        },
      ],
      more: false,
    });
    expect(await actions.durationSeconds(101)).toBe(125);
    expect(await actions.run(5)).toBeNull();
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual([
      "/repos/acme/site/actions/runs/101/attempts/2/jobs",
      "/repos/acme/site/actions/runs/101/timing",
      "/repos/acme/site/actions/runs/5",
    ]);
  });

  it("reads every page of an attempt's jobs, and says when it has more than are read", async () => {
    const rawJob = (id: number, name = `test (${id})`) => ({ id, name, status: "completed", conclusion: "success", steps: [] });
    const jobsPage = (n: number, count: number) => Array.from({ length: count }, (_, i) => rawJob(n * 1000 + i));
    // A big matrix, and the deploy job after it, on the second page.
    const two = fakeFetch((call) => {
      const n = Number(new URL(call.url).searchParams.get("page"));
      return jsonAnswer({ total_count: 150, jobs: n === 1 ? jobsPage(1, 100) : [...jobsPage(2, 49), rawJob(9999, "Deploy to production")] });
    });
    const read = await new GitHubActions("t", "o", "r", two.fetchImpl).jobs(101, 1);
    expect(read.jobs).toHaveLength(150);
    expect(read.jobs.at(-1)?.name).toBe("Deploy to production");
    expect(read.more).toBe(false);
    expect(two.calls.map((call) => new URL(call.url).searchParams.get("page"))).toEqual(["1", "2"]);

    const huge = fakeFetch((call) => {
      const n = Number(new URL(call.url).searchParams.get("page"));
      return jsonAnswer({ total_count: 900, jobs: jobsPage(n, 100) });
    });
    const capped = await new GitHubActions("t", "o", "r", huge.fetchImpl).jobs(101, 1);
    expect(capped.jobs).toHaveLength(500);
    expect(capped.more).toBe(true);
    expect(huge.calls).toHaveLength(5);
  });

  it("reads a workflow's runs that have not finished, of each kind GitHub has, once each", async () => {
    const { fetchImpl, calls } = fakeFetch((call) => {
      const status = new URL(call.url).searchParams.get("status");
      const running = { ...RAW_RUN, id: 1, status: "in_progress", conclusion: null };
      if (status === "in_progress") return jsonAnswer({ workflow_runs: [running] });
      if (status === "waiting") return jsonAnswer({ workflow_runs: [{ ...RAW_RUN, id: 2, status: "waiting", conclusion: null }, running] });
      return jsonAnswer({ workflow_runs: [] });
    });
    const runs = await new GitHubActions("t", "o", "r", fetchImpl).unfinishedRuns(7);
    expect(runs.map((one) => one.id).sort()).toEqual([1, 2]);
    expect(calls.map((call) => new URL(call.url).searchParams.get("status")).sort()).toEqual([
      "in_progress",
      "pending",
      "queued",
      "requested",
      "waiting",
    ]);
    expect(new Set(calls.map((call) => new URL(call.url).pathname))).toEqual(new Set(["/repos/o/r/actions/workflows/7/runs"]));
  });

  it("follows a log's redirect by hand, without the token, and keeps only the end", async () => {
    const storage = "https://pipelines.example.com/logs/9?sig=abc";
    const { fetchImpl, calls } = fakeFetch((call) =>
      call.url === storage
        ? new Response("line one\nline two\n##[error]Process completed with exit code 1.\n")
        : new Response(null, { status: 302, headers: { location: storage } }),
    );
    const log = await new GitHubActions("secret-token", "o", "r", fetchImpl).jobLog(9);
    expect(log).toBe("line one\nline two\n##[error]Process completed with exit code 1.\n");
    expect(calls[0]!.redirect).toBe("manual");
    expect(calls[0]!.headers.authorization).toBe("Bearer secret-token");
    expect(calls[1]!.url).toBe(storage);
    expect(JSON.stringify(calls[1]!.headers)).not.toContain("secret-token");
  });

  it("reads the pull requests GitHub ties to a run read alone", async () => {
    const { fetchImpl } = fakeFetch(() =>
      jsonAnswer({ ...RAW_RUN, pull_requests: [{ number: 45, url: "x" }, { number: "46" }, { number: 0 }, null] }),
    );
    expect((await new GitHubActions("t", "o", "r", fetchImpl).run(101))?.pulls).toEqual([45]);
  });

  it("gives a whole log in pieces as they arrive, a character split between two pieces whole", async () => {
    const storage = "https://pipelines.example.com/logs/9?sig=abc";
    const bytes = new TextEncoder().encode("line one\nein Lächeln\n");
    // The two bytes of "ä" fall into two pieces.
    const at = bytes.indexOf(0xc3) + 1;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, at));
        controller.enqueue(bytes.slice(at));
        controller.close();
      },
    });
    const { fetchImpl, calls } = fakeFetch((call) =>
      call.url === storage ? new Response(body) : new Response(null, { status: 302, headers: { location: storage } }),
    );
    const pieces = await new GitHubActions("secret-token", "o", "r", fetchImpl).jobLogPieces(9);
    let text = "";
    for await (const piece of pieces!) text += piece;
    expect(text).toBe("line one\nein Lächeln\n");
    expect(JSON.stringify(calls[1]!.headers)).not.toContain("secret-token");
    const gone = fakeFetch(() => new Response("", { status: 404 }));
    expect(await new GitHubActions("t", "o", "r", gone.fetchImpl).jobLogPieces(1)).toBeNull();
  });

  it("says a log that GitHub no longer keeps is gone, and refuses a redirect that is not https", async () => {
    const gone = fakeFetch(() => new Response("", { status: 410 }));
    expect(await new GitHubActions("t", "o", "r", gone.fetchImpl).jobLog(1)).toBeNull();
    const plain = fakeFetch(() => new Response(null, { status: 302, headers: { location: "http://example.com/x" } }));
    await expect(new GitHubActions("t", "o", "r", plain.fetchImpl).jobLog(1)).rejects.toThrow(/address/);
  });

  it("re-runs one job with a POST and nothing else", async () => {
    const { fetchImpl, calls } = fakeFetch(() => new Response(null, { status: 201 }));
    await new GitHubActions("rerun-token", "acme", "api", fetchImpl).rerunJob(9);
    expect(calls).toEqual([
      expect.objectContaining({
        method: "POST",
        url: "https://api.github.com/repos/acme/api/actions/jobs/9/rerun",
      }),
    ]);
  });
});

describe("a log's end", () => {
  const streamOf = (chunks: string[]) =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
          controller.close();
        },
      }),
    );

  it("keeps the whole log when it is short", async () => {
    expect(await readTail(streamOf(["a\n", "b\n"]), 100)).toBe("a\nb\n");
  });

  it("keeps the last bytes of a long one, from the start of a line", async () => {
    const chunks = Array.from({ length: 50 }, (_, i) => `line ${i}\n`);
    const tail = await readTail(streamOf(chunks), 30);
    expect(tail.length).toBeLessThanOrEqual(30);
    expect(tail.endsWith("line 49\n")).toBe(true);
    expect(tail.startsWith("line ")).toBe(true);
    expect(LOG_TAIL_BYTES).toBeGreaterThan(10_000);
  });
});

describe("merged pull requests and branch heads", () => {
  const pull = (number: number, merged: string | null, updated: string, body = "") => ({
    number,
    title: `Part of ENG-${number}: thing`,
    html_url: `https://github.com/acme/site/pull/${number}`,
    merged_at: merged,
    updated_at: updated,
    merge_commit_sha: "b".repeat(40),
    user: { login: "someone" },
    head: { ref: `ENG-${number}-thing` },
    body,
  });

  it("reads the closed pull requests by when they changed, keeps the merged ones, and stops once it is past", async () => {
    const since = Date.parse("2026-11-01T00:00:00Z");
    const { fetchImpl, calls } = fakeFetch(() =>
      jsonAnswer([
        pull(3, "2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z", "## Summary\nDoes it."),
        pull(2, null, "2026-11-20T00:00:00Z"),
        pull(1, "2026-10-01T00:00:00Z", "2026-10-30T00:00:00Z"),
      ]),
    );
    const read = await new GitHubShipped("pulls-token", "acme", "site", fetchImpl).mergedPulls(since);
    expect(read).toEqual({
      more: false,
      pulls: [
        {
          number: 3,
          title: "Part of ENG-3: thing",
          url: "https://github.com/acme/site/pull/3",
          mergedAt: "2026-12-01T00:00:00Z",
          mergeSha: "b".repeat(40),
          author: "someone",
          branch: "ENG-3-thing",
          body: "## Summary\nDoes it.",
        },
      ],
    });
    expect(Object.fromEntries(new URL(calls[0]!.url).searchParams)).toEqual({
      state: "closed",
      sort: "updated",
      direction: "desc",
      per_page: "100",
      page: "1",
    });
  });

  it("asks for a branch's newest commit as a bare sha, and says null for a branch that is not there", async () => {
    const sha = "c".repeat(40);
    const { fetchImpl, calls } = fakeFetch((call) =>
      call.url.endsWith("/commits/main") ? new Response(sha) : new Response("{}", { status: 404 }),
    );
    const shipped = new GitHubShipped("read-token", "o", "r", fetchImpl);
    expect(await shipped.headSha("main")).toBe(sha);
    expect(await shipped.headSha("gone")).toBeNull();
    expect(calls[0]!.headers.accept).toBe("application/vnd.github.sha");
  });
});

// --- AWS --------------------------------------------------------------------------------

/** The only commands the read-only role is used for. DescribeTaskDefinition, GetApp and ListApps never. */
const ALLOWED = new Set([
  "DescribeServicesCommand",
  "ListTasksCommand",
  "DescribeTasksCommand",
  "DescribeImagesCommand",
  "DescribeTargetHealthCommand",
  "GetHealthCheckStatusCommand",
  "GetMetricDataCommand",
  "ListJobsCommand",
]);

function fakeClients(answer: (command: unknown) => unknown) {
  const sent: unknown[] = [];
  const client = {
    send: async (command: unknown) => {
      sent.push(command);
      return answer(command);
    },
  };
  const clients = {
    ecs: client,
    ecr: client,
    elb: client,
    cloudwatch: client,
    amplify: client,
    route53: client,
  } as unknown as ProductionClients;
  return { clients, sent };
}

const PLACES = {
  cluster: "arn:aws:ecs:us-east-1:1:cluster/acme-production",
  apiService: "acme-production-api-service",
  apiTargetGroupArn: "arn:aws:elasticloadbalancing:us-east-1:1:targetgroup/acme-api-tg/x",
  apiRepository: "acme-services",
  amplifyAppId: "app-1",
  healthChecks: { api: "check-api", web: "check-web" },
};

describe("the read-only role", () => {
  it("assumes the role once and reuses it until shortly before it expires", async () => {
    let now = 1_000_000;
    const asked: AssumeRoleCommand[] = [];
    const sts = {
      send: async (command: AssumeRoleCommand) => {
        asked.push(command);
        return {
          Credentials: {
            AccessKeyId: `key-${asked.length}`,
            SecretAccessKey: "secret",
            SessionToken: "session",
            Expiration: new Date(now + 3_600_000),
          },
        };
      },
    } as never;
    const credentials = assumedRole("arn:aws:iam::1:role/readonly", sts, () => now);
    const [first, same] = await Promise.all([credentials(), credentials()]);
    expect(first.accessKeyId).toBe("key-1");
    expect(same.accessKeyId).toBe("key-1");
    now += 50 * 60_000;
    expect((await credentials()).accessKeyId).toBe("key-1");
    now += 6 * 60_000;
    expect((await credentials()).accessKeyId).toBe("key-2");
    expect(asked).toHaveLength(2);
    expect(asked[0]!.input).toEqual({
      RoleArn: "arn:aws:iam::1:role/readonly",
      RoleSessionName: "autopilot-production-read",
      DurationSeconds: 3600,
    });
  });

  it("reads the API's service, deployments and the commit its tasks run, from the image tag or ECR", async () => {
    const { clients, sent } = fakeClients((command) => {
      if (command instanceof DescribeServicesCommand) {
        return {
          services: [
            {
              status: "ACTIVE",
              desiredCount: 2,
              runningCount: 2,
              pendingCount: 0,
              deployments: [
                {
                  status: "PRIMARY",
                  rolloutState: "COMPLETED",
                  taskDefinition: "arn:aws:ecs:us-east-1:1:task-definition/gateway:57",
                  desiredCount: 2,
                  runningCount: 2,
                  failedTasks: 0,
                  createdAt: new Date("2026-12-05T10:00:00Z"),
                  updatedAt: new Date("2026-12-05T10:04:00Z"),
                },
              ],
            },
          ],
        };
      }
      if (command instanceof ListTasksCommand) return { taskArns: ["task-1", "task-2"] };
      if (command instanceof DescribeTasksCommand) {
        return {
          tasks: [
            { containers: [{ image: "1.dkr.ecr.us-east-1.amazonaws.com/acme-services:gateway-service-abc1234-1764900000" }] },
            { containers: [{ image: "1.dkr.ecr.us-east-1.amazonaws.com/acme-services@sha256:ff", imageDigest: "sha256:ff" }] },
          ],
        };
      }
      if (command instanceof DescribeImagesCommand) {
        return { imageDetails: [{ imageTags: ["gateway-service-abc1234-1764900000"] }] };
      }
      throw new Error("not expected");
    });
    const service = await new ProductionReader(PLACES, clients).apiService();
    expect(service).toEqual({
      status: "ACTIVE",
      desired: 2,
      running: 2,
      pending: 0,
      deployments: [
        {
          status: "PRIMARY",
          rollout: "COMPLETED",
          rolloutReason: null,
          revision: 57,
          desired: 2,
          running: 2,
          failedTasks: 0,
          createdAt: "2026-12-05T10:00:00.000Z",
          updatedAt: "2026-12-05T10:04:00.000Z",
        },
      ],
      tags: ["gateway-service-abc1234-1764900000"],
    });
    const images = sent.find((command) => command instanceof DescribeImagesCommand) as DescribeImagesCommand;
    expect(images.input).toEqual({ repositoryName: "acme-services", imageIds: [{ imageDigest: "sha256:ff" }] });
  });

  it("counts targets and checkers, and makes uptime of the metric's hours", async () => {
    const { clients, sent } = fakeClients((command) => {
      if (command instanceof DescribeTargetHealthCommand) {
        return {
          TargetHealthDescriptions: [
            { TargetHealth: { State: "healthy" } },
            { TargetHealth: { State: "draining" } },
          ],
        };
      }
      if (command instanceof GetHealthCheckStatusCommand) {
        return {
          HealthCheckObservations: [
            { StatusReport: { Status: "Success: HTTP Status Code 200, OK" } },
            { StatusReport: { Status: "Failure: Connection timed out" } },
          ],
        };
      }
      if (command instanceof GetMetricDataCommand) {
        return { MetricDataResults: [{ Values: [1, 1, 0.5, 1] }] };
      }
      if (command instanceof ListJobsCommand) {
        return {
          jobSummaries: [
            {
              jobId: "12",
              commitId: "d".repeat(40),
              commitMessage: "Merge pull request #5",
              commitTime: new Date("2026-12-05T09:00:00Z"),
              startTime: new Date("2026-12-05T09:01:00Z"),
              endTime: new Date("2026-12-05T09:05:00Z"),
              status: "SUCCEED",
              jobType: "WEB_HOOK",
            },
          ],
        };
      }
      throw new Error("not expected");
    });
    const reader = new ProductionReader(PLACES, clients);
    const now = Date.parse("2026-12-06T12:00:00Z");
    expect(await reader.apiTargets()).toEqual({ healthy: 1, total: 2, others: { draining: 1 } });
    expect(await reader.checkersNow("web")).toEqual({ healthy: 1, total: 2 });
    expect(await reader.uptime("web", 7, now)).toEqual({ percent: 87.5, hours: 4 });
    expect(await reader.amplifyJobs("main")).toEqual([
      {
        id: "12",
        commitId: "d".repeat(40),
        commitMessage: "Merge pull request #5",
        commitTime: "2026-12-05T09:00:00.000Z",
        startTime: "2026-12-05T09:01:00.000Z",
        endTime: "2026-12-05T09:05:00.000Z",
        status: "SUCCEED",
        type: "WEB_HOOK",
      },
    ]);
    const metric = sent.find((command) => command instanceof GetMetricDataCommand) as GetMetricDataCommand;
    expect(metric.input.MetricDataQueries?.[0]?.MetricStat).toEqual({
      Metric: {
        Namespace: "AWS/Route53",
        MetricName: "HealthCheckStatus",
        Dimensions: [{ Name: "HealthCheckId", Value: "check-web" }],
      },
      Period: 3600,
      Stat: "Average",
    });
    expect(metric.input.StartTime?.getTime()).toBe(now - 7 * 24 * 3_600_000);
  });

  it("asks nothing for a part that is not set, and never asks for what returns environment variables", async () => {
    const { clients, sent } = fakeClients(() => ({}));
    const bare = new ProductionReader({ cluster: "c", healthChecks: {} }, clients);
    expect(await bare.apiService()).toBeNull();
    expect(await bare.apiTargets()).toBeNull();
    expect(await bare.checkersNow("api")).toBeNull();
    expect(await bare.uptime("api", 7, 0)).toBeNull();
    expect(await bare.amplifyJobs("main")).toBeNull();
    expect(sent).toEqual([]);

    const full = fakeClients((command) =>
      command instanceof DescribeServicesCommand ? { services: [{ deployments: [] }] } : {},
    );
    const reader = new ProductionReader(PLACES, full.clients);
    await reader.apiService();
    await reader.apiTargets();
    await reader.checkersNow("api");
    await reader.uptime("api", 7, Date.now());
    await reader.amplifyJobs("main");
    const names = full.sent.map((command) => (command as object).constructor.name);
    expect(names.every((name) => ALLOWED.has(name))).toBe(true);
    expect(names).not.toContain("DescribeTaskDefinitionCommand");
    expect(names).not.toContain("GetAppCommand");
    expect(names).not.toContain("ListAppsCommand");
  });

  it("reads a task definition's revision and an image's tag", () => {
    expect(revisionOf("arn:aws:ecs:us-east-1:1:task-definition/gateway:57")).toBe(57);
    expect(revisionOf(undefined)).toBeNull();
    expect(tagOf("host:5000/repo/name:gateway-service-abc1234-1")).toBe("gateway-service-abc1234-1");
    expect(tagOf("host:5000/repo/name@sha256:ff")).toBeNull();
  });
});

describe("the worker's log group", () => {
  it("searches with the pattern, page after page, and stops at the page limit", async () => {
    const sent: FilterLogEventsCommand[] = [];
    const logs = {
      send: async (command: FilterLogEventsCommand) => {
        sent.push(command);
        return {
          events: [{ logStreamName: "run/worker/abc", timestamp: sent.length, message: `line ${sent.length}` }],
          nextToken: "more",
        };
      },
    } as never;
    const reader = new WorkerLogReader("/ecs/worker", logs, () => 0);
    const found = await reader.search({ pattern: '{ $.kind = "end" }', since: 5, maxPages: 3 });
    expect(found.complete).toBe(false);
    expect(found.lines).toEqual([
      { stream: "run/worker/abc", at: 1, message: "line 1" },
      { stream: "run/worker/abc", at: 2, message: "line 2" },
      { stream: "run/worker/abc", at: 3, message: "line 3" },
    ]);
    expect(sent[0]!.input).toEqual({
      logGroupName: "/ecs/worker",
      filterPattern: '{ $.kind = "end" }',
      startTime: 5,
      endTime: undefined,
      logStreamNames: undefined,
      nextToken: undefined,
    });
    expect(sent[1]!.input.nextToken).toBe("more");
    expect(found.nextToken).toBe("more");
  });

  it("goes on from the token a stopped search gave, and starts again when CloudWatch no longer takes it", async () => {
    const sent: FilterLogEventsCommand[] = [];
    const pages: Record<string, { events: { logStreamName: string; timestamp: number; message: string }[]; nextToken?: string }> = {
      start: { events: [], nextToken: "t1" },
      t1: { events: [], nextToken: "t2" },
      t2: { events: [{ logStreamName: "run/worker/abc", timestamp: 9, message: "found" }] },
    };
    const logs = {
      send: async (command: FilterLogEventsCommand) => {
        sent.push(command);
        const token = command.input.nextToken ?? "start";
        if (token === "expired") {
          throw Object.assign(new Error("The specified nextToken has expired"), { name: "InvalidParameterException" });
        }
        return pages[token];
      },
    } as never;
    const reader = new WorkerLogReader("/ecs/worker", logs, () => 0);
    const search = { pattern: '{ $.kind = "end" }', since: 5, until: 10 };

    // Empty pages up to the limit: no line, and the token says where it got to.
    const stopped = await reader.search({ ...search, maxPages: 1 });
    expect(stopped).toEqual({ lines: [], complete: false, nextToken: "t1" });
    const on = await reader.search({ ...search, maxPages: 5, startToken: "t1" });
    expect(on).toEqual({ lines: [{ stream: "run/worker/abc", at: 9, message: "found" }], complete: true, nextToken: null });
    expect(sent.slice(1).map((command) => command.input.nextToken)).toEqual(["t1", "t2"]);
    expect(sent[1]!.input).toMatchObject({ filterPattern: '{ $.kind = "end" }', startTime: 5, endTime: 10 });

    sent.length = 0;
    const again = await reader.search({ ...search, maxPages: 5, startToken: "expired" });
    expect(sent.map((command) => command.input.nextToken)).toEqual(["expired", undefined, "t1", "t2"]);
    expect(again.complete).toBe(true);

    // Any other failure is the search's own.
    const down = { send: async () => Promise.reject(Object.assign(new Error("down"), { name: "ServiceUnavailableException" })) } as never;
    await expect(new WorkerLogReader("/ecs/worker", down, () => 0).search({ ...search, startToken: "t1" })).rejects.toThrow("down");
  });
});
