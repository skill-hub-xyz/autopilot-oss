import { isRecord, redact, type ConnectorChange, type CredentialTestClaims, type CredentialTry } from "@autopilot/core";
import { safeReason } from "../errors";
import { keepTaskUsage } from "../usage-rollup";
import { json, type HttpResponse } from "../http";
import { TEST_LOST_MS, readDoc, updateDoc, withChange, type ConnectorsDoc } from "../web/settings/connector-config";
import { NO_BUCKET, upstreamAws } from "../web/settings/tools";
import { keepOwnTest } from "../web/team/claude-token";
import { readPeople } from "../web/team/people";
import type { TaskCall } from "./index";

/**
 * Claude's token and Codex's key tried in a worker: the worker's calls to the control function.
 *
 * The worker asks for its input (there is none to give), asks Claude and Codex for one word
 * with what ECS gave it, and reports what each said. Only the test the record names may report.
 * A credential whose last change came before the test started is marked proven, or failed, by
 * it: one saved after the task started was not what the worker had.
 */

const NOTE = "Settings, Connectors, test";
/** The most of a provider's reason that is kept. */
const DETAIL_MAX = 600;

function tryOf(value: unknown): CredentialTry | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || typeof value.ok !== "boolean" || typeof value.detail !== "string") return undefined;
  // The worker cleaned it already; it is cleaned again here, as it is kept and shown.
  const detail = redact(value.detail).replace(/\s+/g, " ").trim().slice(0, DETAIL_MAX);
  return { ok: value.ok, detail };
}

export async function handleCredentialTestTask(call: TaskCall<CredentialTestClaims>): Promise<HttpResponse> {
  const { route, claims, body, deps } = call;
  if (route === "/runs/token") return json(403, { error: "a credential test needs no GitHub token" });
  if (route === "/runs/upload") return json(404, { error: "a credential test uploads nothing" });
  if (claims.person !== undefined) return await ownTokenTest(call, claims.person);
  const writes = deps.ui.connectors.writes;
  if (!writes) return json(409, { error: NO_BUCKET });

  let doc: ConnectorsDoc;
  try {
    doc = (await readDoc(writes)).doc;
  } catch (error) {
    deps.recent.note(NOTE, `the record could not be read: ${safeReason(error)}`);
    return upstreamAws();
  }
  if (doc.test?.runId !== claims.runId || doc.test.last?.runId === claims.runId) {
    return json(409, { error: "another test took this one's place" });
  }
  // A test that has not reported in its time is settled as failed: a late word does not undo that.
  if (deps.now() - Date.parse(doc.test.startedAt) > TEST_LOST_MS) return json(409, { error: "this test ran out of time" });
  if (route === "/runs/input") return json(200, {});
  // What the two used is added up once.
  await keepTaskUsage(deps, claims.runId, body, { ticket: null, repo: null });

  const claude = isRecord(body) ? tryOf(body.claude) : undefined;
  const codex = isRecord(body) ? tryOf(body.codex) : undefined;
  if (claude === undefined || codex === undefined) return json(400, { error: "the report is not one" });

  const at = new Date(deps.now()).toISOString();
  let recorded: boolean;
  try {
    recorded = await updateDoc(writes, (now) => {
      const test = now.test;
      if (test?.runId !== claims.runId || test.last?.runId === claims.runId) return null;
      const started = Date.parse(test.startedAt);
      let next: ConnectorsDoc = { ...now, fields: { ...now.fields }, test: { ...test, last: { runId: claims.runId, at, claude, codex } } };
      for (const [field, tried] of [["claude-token", claude], ["codex-key", codex]] as const) {
        if (tried === null) continue;
        const kept = next.fields[field];
        if (kept && Date.parse(kept.at) <= started) {
          next.fields[field] = { ...kept, proof: tried.ok ? "proven" : "failed" };
        }
        const change: ConnectorChange = { at, by: test.by, field, action: "tested", checked: false, proven: tried.ok };
        next = withChange(next, change);
      }
      return next;
    });
  } catch (error) {
    deps.recent.note(NOTE, `the report could not be recorded: ${safeReason(error)}`);
    return upstreamAws();
  }
  if (!recorded) return upstreamAws();
  const said = (tried: CredentialTry | null) => (tried === null ? "not tried" : tried.ok ? "worked" : "failed");
  deps.recent.note(NOTE, `Claude ${said(claude)}, Codex ${said(codex)} (${claims.runId})`);
  return json(200, { ok: true });
}

/**
 * A test of a person's own Claude token (Settings, Your account): its worker read their secret by
 * name, as their runs do, and asked Claude for one word. What Claude said is kept with them; Codex
 * is not theirs, and what it said is not kept. Only the test their record names may report.
 */
async function ownTokenTest(call: TaskCall<CredentialTestClaims>, person: number): Promise<HttpResponse> {
  const { route, claims, body, deps } = call;
  if (route === "/runs/input") {
    const people = await readPeople(deps).catch(() => null);
    if (people === null) return upstreamAws();
    const test = people.people[String(person)]?.claude?.test;
    return test?.runId === claims.runId && test.last === undefined ? json(200, {}) : json(409, { error: "another test took this one's place" });
  }
  await keepTaskUsage(deps, claims.runId, body, { ticket: null, repo: null });
  const claude = isRecord(body) ? tryOf(body.claude) : undefined;
  if (claude === undefined || claude === null) return json(400, { error: "the report is not one" });
  let kept: Awaited<ReturnType<typeof keepOwnTest>>;
  try {
    kept = await keepOwnTest(deps, person, claims.runId, claude);
  } catch (error) {
    deps.recent.note(NOTE, `a person's test could not be recorded: ${safeReason(error)}`);
    return upstreamAws();
  }
  if (kept === "not this test") return json(409, { error: "another test took this one's place" });
  if (kept === "lost") return json(409, { error: "this test ran out of time" });
  deps.recent.note(NOTE, `a person's own Claude token ${claude.ok ? "worked" : "failed"} (${claims.runId})`);
  return json(200, { ok: true });
}
