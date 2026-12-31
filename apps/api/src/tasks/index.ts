import type { TaskClaims } from "@autopilot/core";
import { json, type HttpRequest, type HttpResponse } from "../http";
import type { Deps } from "../ports";
import { handleAdvisoriesTask } from "./advisories";
import { handleConflictsTask } from "./conflicts";
import { handleDraftTask } from "./draft";
import { handleExplainTask } from "./explain";
import { handleCredentialTestTask } from "./connector-test";
import { handleToolTestTask } from "./mcp-test";
import { handleModelCheckTask } from "./model-check";
import { handleReviewTask } from "./review";
import { handleScanTask } from "./scan";
import { handleSkillReadingTask } from "./skill-reading";
import { handlePlanReadTask } from "./plan-read";
import { handleRunnerCheckTask } from "./runner-check";
import { handleQueueOrderTask } from "./queue-order";

/**
 * The worker calls of the tasks that belong to no ticket: a draft, a review, an explanation of
 * a fix, a fix of a pull request's merge conflicts, a tool test, and Security's scan and its
 * gathering of the vulnerability data.
 * The token is checked before this; each kind's handler decides the rest, in a file of its
 * own.
 */

export type TaskRoute = "/runs/input" | "/runs/token" | "/runs/result" | "/runs/upload";

/**
 * What Security's tasks may call besides: /runs/security, where a task says something that is
 * neither its input nor its result (packages/core/src/security/tasks.ts). No other task has it.
 */
export type SecurityTaskRoute = TaskRoute | "/runs/security";

export interface TaskCall<C extends TaskClaims = TaskClaims, R extends string = TaskRoute> {
  route: R;
  claims: C;
  /** The task's own token, to keep out of anything that is written down. */
  token: string;
  /** The body, read as JSON. Undefined when there is none. */
  body: unknown;
  deps: Deps;
}

export async function handleTaskRoute(
  route: SecurityTaskRoute,
  claims: TaskClaims,
  token: string,
  request: HttpRequest,
  deps: Deps,
): Promise<HttpResponse> {
  let body: unknown;
  const text = request.rawBody.toString("utf8");
  if (text.trim() !== "") {
    try {
      body = JSON.parse(text);
    } catch {
      return json(400, { error: "the body is not JSON" });
    }
  }
  // Security's two have a call of their own, and the others never see it.
  if (claims.kind === "scan") return handleScanTask({ route, claims, token, body, deps });
  if (claims.kind === "advisories") return handleAdvisoriesTask({ route, claims, token, body, deps });
  if (route === "/runs/security") return json(404, { error: "not found" });
  switch (claims.kind) {
    case "draft":
      return handleDraftTask({ route, claims, token, body, deps });
    case "review":
      return handleReviewTask({ route, claims, token, body, deps });
    case "explain":
      return handleExplainTask({ route, claims, token, body, deps });
    case "conflicts":
      return handleConflictsTask({ route, claims, token, body, deps });
    case "mcp-test":
      return handleToolTestTask({ route, claims, token, body, deps });
    case "connector-test":
      return handleCredentialTestTask({ route, claims, token, body, deps });
    case "skill-reading":
      return handleSkillReadingTask({ route, claims, token, body, deps });
    case "plan-read":
      return handlePlanReadTask({ route, claims, token, body, deps });
    case "runner-check":
      return handleRunnerCheckTask({ route, claims, token, body, deps });
    case "model-check":
      return handleModelCheckTask({ route, claims, token, body, deps });
    case "queue-order":
      return handleQueueOrderTask({ route, claims, token, body, deps });
  }
}
