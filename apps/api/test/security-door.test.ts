import { describe, expect, it, vi } from "vitest";
import { signRunToken, signTaskToken, type RunClaims, type TaskClaims } from "@autopilot/core";
import { BRANCH, ISSUE, NOW, REPO, RUN_KEY, http, httpEvent, setup } from "./world";

/**
 * The run door, given the token of one of Security's two tasks, or a coding run's for the check
 * of its pull request. The handlers have tests of their own, so here
 * each is a stand-in that says who answered. What is checked is the door's part: each call
 * reaches its own handler, and Security's own call (/runs/security) reaches nobody else's.
 */

const stand = vi.hoisted(() => {
  const answered: string[] = [];
  const handler =
    (name: string) =>
    async ({ route, claims, body }: { route?: string; claims: { kind?: string }; body: unknown }) => {
      answered.push(`${name} took ${claims.kind ?? "a run"} ${route ?? "/runs/security"} ${JSON.stringify(body ?? null)}`);
      return { statusCode: 299, headers: { "content-type": "text/plain" }, body: name };
    };
  return { answered, handler };
});

vi.mock("../src/tasks/scan", () => ({ handleScanTask: stand.handler("scan") }));
vi.mock("../src/tasks/advisories", () => ({ handleAdvisoriesTask: stand.handler("advisories") }));
vi.mock("../src/web/security/pull-check", () => ({ handlePullCheck: stand.handler("pull-check") }));

const exp = NOW / 1000 + 600;
const ROUTES = ["/runs/input", "/runs/token", "/runs/result", "/runs/upload", "/runs/security"] as const;
const SCAN: TaskClaims = { v: 1, kind: "scan", runId: "0123456789ab", repo: "acme/shop", repoId: 4711, commit: "1".repeat(40), exp };
const ADVISORIES: TaskClaims = { v: 1, kind: "advisories", runId: "0123456789ac", exp };
const RUN: RunClaims = { v: 1, runId: "aaaa11112222", issueId: ISSUE.id, issueKey: "ENG-42", repo: REPO, branch: BRANCH, exp };

const call = (path: string, token: string, deps: Parameters<typeof http>[1], body = "") =>
  http(httpEvent("POST", path, body, { authorization: `Bearer ${token}` }), deps);

describe("the run door, given a token of Security's", () => {
  it("hands every call of a scan and of the gathering to its own handler, with its body read", async () => {
    const { deps, comments } = setup();
    stand.answered.length = 0;
    for (const task of [SCAN, ADVISORIES]) {
      const token = signTaskToken(task, RUN_KEY);
      for (const path of ROUTES) {
        const response = await call(path, token, deps, path === "/runs/security" ? JSON.stringify({ what: "data" }) : "");
        expect(response.statusCode, `${task.kind} ${path}`).toBe(299);
        expect(response.body).toBe(task.kind);
      }
      // What only a coding run has stays closed to them.
      for (const path of ["/runs/explanation", "/runs/screenshots", "/runs/resume", "/runs/archive", "/runs/ask"]) {
        expect((await call(path, token, deps)).statusCode, `${task.kind} ${path}`).toBe(403);
      }
      expect((await call("/runs/security", token, deps, "{what")).statusCode).toBe(400);
    }
    expect(stand.answered).toEqual(
      [SCAN, ADVISORIES].flatMap((task) =>
        ROUTES.map((path) => `${task.kind} took ${task.kind} ${path} ${path === "/runs/security" ? '{"what":"data"}' : "null"}`),
      ),
    );
    expect(comments).toEqual([]);
  });

  it("opens nothing with a token past its time, or with none", async () => {
    const { deps } = setup();
    stand.answered.length = 0;
    const late = signTaskToken({ ...SCAN, exp: NOW / 1000 - 1 }, RUN_KEY);
    for (const path of ROUTES) expect((await call(path, late, deps)).statusCode, path).toBe(401);
    expect((await http(httpEvent("POST", "/runs/security", "{}"), deps)).statusCode).toBe(401);
    expect(stand.answered).toEqual([]);
  });

  it("keeps Security's call from every other task", async () => {
    const { deps } = setup();
    stand.answered.length = 0;
    const others: TaskClaims[] = [
      { v: 1, kind: "draft", runId: "0123456789ba", repos: [REPO], exp },
      { v: 1, kind: "review", runId: "0123456789bb", repo: REPO, pull: 7, exp },
      { v: 1, kind: "explain", runId: "0123456789bc", repo: REPO, pull: 7, exp },
      { v: 1, kind: "mcp-test", runId: "0123456789bd", server: "sentry", exp },
    ];
    for (const claims of others) {
      expect((await call("/runs/security", signTaskToken(claims, RUN_KEY), deps, "{}")).statusCode, claims.kind).toBe(404);
    }
    expect(stand.answered).toEqual([]);
  });

  it("hands a coding run's call to the check of its pull request, and a planning run's to nobody", async () => {
    const { deps } = setup();
    stand.answered.length = 0;
    const token = signRunToken(RUN, RUN_KEY);
    const checked = await call("/runs/security", token, deps, JSON.stringify({ what: "start" }));
    expect(checked.statusCode).toBe(299);
    expect(checked.body).toBe("pull-check");
    expect(stand.answered).toEqual(['pull-check took a run /runs/security {"what":"start"}']);

    expect((await call("/runs/security", token, deps, "{what")).statusCode).toBe(400);
    expect((await http(httpEvent("GET", "/runs/security", "", { authorization: `Bearer ${token}` }), deps)).statusCode).toBe(404);
    const plan = signRunToken({ v: 1, kind: "plan", runId: "bbbb11112222", issueId: ISSUE.id, issueKey: "ENG-42", exp }, RUN_KEY);
    expect((await call("/runs/security", plan, deps, "{}")).statusCode).toBe(403);
    expect(stand.answered).toHaveLength(1);
  });
});
