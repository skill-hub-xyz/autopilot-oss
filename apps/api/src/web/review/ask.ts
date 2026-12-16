import { randomBytes } from "node:crypto";
import { repositories, isRecord, repoFullName } from "@autopilot/core";
import type { PullState } from "@autopilot/connectors/github";
import { safeReason } from "../../errors";
import { UpstreamError } from "../../home";
import { json, type HttpResponse } from "../../http";
import { launchTask } from "../../launch";
import { keptRepoToken } from "../../repo-tokens";
import type { WebCall } from "../route";
import { ticketOf } from "../../github-mirror";
import { refuseOthers } from "../team/mine";

/**
 * POST /api/pulls/review, body { repo: "owner/name", number }: Ask Codex.
 *
 * Starts a review task for one open pull request of a repository Autopilot works on, any
 * author's. The task changes no code, so a pause does not hold it back; it takes an agent slot
 * like any run. Codex's verdict arrives later, as a comment on the pull request: see
 * tasks/review.ts.
 *
 * 200 { runId }; 400 when no pull request is named; 404 when there is none; 409 when it is not
 * open, or every slot is taken ({ error: "busy", running, limit }); 502 when GitHub or AWS
 * could not be asked.
 */
export async function askCodex(call: WebCall): Promise<HttpResponse> {
  const { deps } = call;
  const asked = isRecord(call.body) ? call.body : {};
  const repo = typeof asked.repo === "string" ? asked.repo.toLowerCase() : "";
  const target = repositories().find((t) => repoFullName(t).toLowerCase() === repo);
  const { number } = asked;
  if (!target || typeof number !== "number" || !Number.isInteger(number) || number < 1 || number > 999_999_999) {
    return json(400, { error: "name a pull request" });
  }
  if (!deps.publicBaseUrl) return json(503, { error: "the control function does not know its own address" });

  let pull: PullState | null;
  try {
    const token = await keptRepoToken(deps, target.owner, target.name, "pulls");
    pull = await deps.repo(token, target.owner, target.name).pull(number);
  } catch (error) {
    throw new UpstreamError("GitHub", error);
  }
  if (!pull) return json(404, { error: "no such pull request" });
  // Another person's ticket's pull request: a member is told whose it is (web/team/mine.ts).
  const refused = await refuseOthers(call, ticketOf({ branch: pull.head?.ref ?? "", title: "" }, deps.env.teamKey));
  if (refused) return refused;
  if (pull.state !== "open") return json(409, { error: "the pull request is not open" });

  const name = repoFullName(target);
  let started;
  try {
    started = await launchTask({
      deps,
      claims: { v: 1, kind: "review", runId: randomBytes(6).toString("hex"), repo: name, pull: number },
      baseUrl: deps.publicBaseUrl,
    });
  } catch (error) {
    deps.recent.note("POST /api/pulls/review", `AWS failed: ${safeReason(error)}`);
    return json(502, { error: "upstream", connector: "AWS" });
  }
  if (started.outcome === "busy") {
    return json(409, { error: "busy", running: started.running, limit: started.limit });
  }
  deps.recent.note("POST /api/pulls/review", `${call.who.login} asked Codex to review ${name}#${number}`);
  return json(200, { runId: started.runId });
}
