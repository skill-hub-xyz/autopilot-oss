import { describe, expect, it, vi } from "vitest";
import { signTaskToken, type TaskClaims } from "@autopilot/core";
import { NOW, RUN_KEY, http, httpEvent, setup } from "./world";

/**
 * The run door, given the token of a task that belongs to no ticket (a draft, a review, an
 * explanation of a fix, a tool test). Each kind's handler has tests of its own, so here
 * every one is a stand-in that says who answered. What is checked is the door's part: each
 * call reaches its own kind's handler, and none reaches anything of a ticket's.
 */

const stand = vi.hoisted(() => {
  const answered: string[] = [];
  const handler =
    (name: string) =>
    async ({ route, claims }: { route: string; claims: { kind: string } }) => {
      answered.push(`${name} took ${claims.kind} ${route}`);
      return { statusCode: 299, headers: { "content-type": "text/plain" }, body: name };
    };
  return { answered, handler };
});

vi.mock("../src/tasks/draft", () => ({ handleDraftTask: stand.handler("draft") }));
vi.mock("../src/tasks/review", () => ({ handleReviewTask: stand.handler("review") }));
vi.mock("../src/tasks/explain", () => ({ handleExplainTask: stand.handler("explain") }));
vi.mock("../src/tasks/mcp-test", () => ({ handleToolTestTask: stand.handler("mcp-test") }));

const ROUTES = ["/runs/input", "/runs/token", "/runs/result", "/runs/upload"] as const;
const exp = NOW / 1000 + 600;
const TASKS: TaskClaims[] = [
  { v: 1, kind: "draft", runId: "0123456789ab", repos: ["acme/site"], exp },
  { v: 1, kind: "review", runId: "0123456789ac", repo: "acme/site", pull: 7, exp },
  { v: 1, kind: "explain", runId: "0123456789ae", repo: "acme/site", pull: 7, exp },
  { v: 1, kind: "mcp-test", runId: "0123456789ad", server: "sentry", exp },
];

const call = (path: string, token: string, deps: Parameters<typeof http>[1]) =>
  http(httpEvent("POST", path, "", { authorization: `Bearer ${token}` }), deps);

describe("the run door, given a task's token", () => {
  it("hands every call to the task's own kind, and nothing to a ticket", async () => {
    const { deps, comments } = setup();
    stand.answered.length = 0;
    for (const task of TASKS) {
      const token = signTaskToken(task, RUN_KEY);
      for (const path of ROUTES) {
        const response = await call(path, token, deps);
        expect(response.statusCode, `${task.kind} ${path}`).toBe(299);
        expect(response.body).toBe(task.kind);
      }
    }
    expect(stand.answered).toEqual(
      TASKS.flatMap((task) => ROUTES.map((path) => `${task.kind} took ${task.kind} ${path}`)),
    );
    expect(comments).toEqual([]);
  });

  it("opens nothing with a task's token past its time", async () => {
    const { deps, comments } = setup();
    stand.answered.length = 0;
    const token = signTaskToken({ ...TASKS[0]!, exp: NOW / 1000 - 1 }, RUN_KEY);
    for (const path of ROUTES) {
      expect((await call(path, token, deps)).statusCode, path).toBe(401);
    }
    expect(stand.answered).toEqual([]);
    expect(comments).toEqual([]);
  });
});
