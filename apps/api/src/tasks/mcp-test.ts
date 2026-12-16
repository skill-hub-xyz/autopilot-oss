import { isFigmaApi, type ToolTestClaims } from "@autopilot/core";
import { safeReason } from "../errors";
import { json, type HttpResponse } from "../http";
import {
  NO_BUCKET,
  designToTry,
  isoTime,
  readReport,
  readServers,
  readTest,
  tokenKeyOf,
  updateTest,
  upstreamAws,
  type StoredServer,
  type TestRecord,
} from "../web/settings/tools";
import type { TaskCall } from "./index";

/**
 * One MCP server tried in a worker: the worker's calls to the control function.
 *
 * The worker asks which server (its address, its access, the key of its token in the
 * worker's own environment, which names the origin the token was saved for), tries it, and
 * reports what it found. Only the test the record
 * names may do either: a test that a newer one replaced, or whose server is gone, is refused.
 * A tool test needs no GitHub token and uploads nothing. For Figma's server, the worker is also
 * given a design an open ticket links, to try the token on what a run would read.
 */
export async function handleToolTestTask(call: TaskCall<ToolTestClaims>): Promise<HttpResponse> {
  const { route, claims, body, deps } = call;
  if (route === "/runs/token") return json(403, { error: "a tool test needs no GitHub token" });
  if (route === "/runs/upload") return json(404, { error: "a tool test uploads nothing" });

  const { store, objects } = deps.ui;
  const writes = deps.ui.settings.writes;
  if (!store || !objects || !writes) return json(409, { error: NO_BUCKET });
  let server: StoredServer | undefined;
  let record: TestRecord;
  try {
    server = (await readServers(store)).find((one) => one.id === claims.server);
    record = server ? await readTest(objects, server.id) : {};
  } catch (error) {
    deps.recent.note("tool test", `the MCP server could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
  if (!server) return json(404, { error: "the server was removed" });
  const testing = record.testing;
  if (!testing || testing.runId !== claims.runId) return json(409, { error: "another test took this one's place" });

  if (route === "/runs/input") {
    if (testing.rev !== server.rev) return json(409, { error: "the server changed since the test started" });
    const design = isFigmaApi(server.url) ? await designToTry(deps) : null;
    return json(200, {
      server: {
        id: server.id,
        name: server.name,
        url: server.url,
        access: server.access,
        tokenKey: server.token ? tokenKeyOf(server) : null,
      },
      ...(design === null ? {} : { design }),
    });
  }

  const report = readReport(body);
  if (!report) return json(400, { error: "the report is not one" });
  // Recorded for the setup the test was started for: if the server changed since, the
  // screen does not show it. Only while the record is still this test's: a newer test that
  // took its place meanwhile keeps it.
  const last = { ...report, runId: testing.runId, rev: testing.rev, at: isoTime(deps.now()) };
  let recorded: boolean;
  try {
    recorded = await updateTest(writes, server.id, testing.runId, () => ({ last }));
  } catch (error) {
    deps.recent.note("tool test", `the report could not be recorded: ${safeReason(error)}`);
    return upstreamAws();
  }
  if (!recorded) return json(409, { error: "another test took this one's place" });
  deps.recent.note(
    "tool test",
    `${server.id} ${report.ok ? `passed, ${report.total} tools` : "failed"} (${testing.runId})`,
  );
  return json(200, { ok: true });
}
