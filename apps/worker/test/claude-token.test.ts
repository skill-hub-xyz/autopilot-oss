import { describe, expect, it } from "vitest";
import type { FetchLike } from "@autopilot/connectors/http";
import { claudeEnv } from "../src/claude";
import { claudeTokenOf } from "../src/claude-token";
import { askClaudeToken } from "../src/control";

/**
 * Which Claude token a task's Claude Code uses (Team, step 3): the shared one ECS hands every
 * task, or the person's own, asked for once from the control function with the run's own token.
 * The worker holds no AWS credentials. Every token here is made up; nothing leaves the test.
 */

const SHARED = "sk-ant-oat01-madeUpSharedToken000000000000000000000000000Zz99";
const OWN = "sk-ant-oat01-madeUpOwnToken11111111111111111111111111111111Ab12";
const CONTROL = "https://abc123xyz.lambda-url.us-east-1.on.aws";
const RUN_TOKEN = "made-up-run-token";
const PERSON = "person:12:backend-dev";

/** A made-up control function: what it was asked, and the answer it gives. */
function control(answer: { status: number; body: unknown }) {
  const asked: { url: string; authorization: string | null; body: string }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    asked.push({ url, authorization: new Headers(init?.headers).get("authorization"), body: String(init?.body ?? "") });
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  };
  const ask = () => askClaudeToken(CONTROL, RUN_TOKEN, { fetchImpl, sleep: async () => {} });
  return { asked, ask };
}

describe("the token a task uses", () => {
  it("is the shared one with a shared plan, or none said, and nothing is asked", async () => {
    const { asked, ask } = control({ status: 200, body: { token: OWN } });
    expect(await claudeTokenOf({ shared: SHARED, plan: "shared" }, ask)).toEqual({ ok: true, token: SHARED, plan: { whose: "shared" }, own: false });
    // A task from before Team: no plan said either.
    expect(await claudeTokenOf({ shared: SHARED, plan: undefined }, ask)).toEqual({ ok: true, token: SHARED, plan: null, own: false });
    expect(asked).toEqual([]);
  });

  it("is the person's own, asked for once with the run's token, and kept in memory only", async () => {
    const { asked, ask } = control({ status: 200, body: { token: OWN } });
    const before = JSON.stringify(process.env);
    const read = await claudeTokenOf({ shared: SHARED, plan: PERSON }, ask);
    expect(read).toEqual({ ok: true, token: OWN, plan: { whose: "person", person: 12, login: "backend-dev" }, own: true });
    expect(asked).toEqual([{ url: `${CONTROL}/runs/claude-token`, authorization: `Bearer ${RUN_TOKEN}`, body: "{}" }]);
    // Nothing went into the environment that every program the worker starts could read.
    expect(JSON.stringify(process.env)).toBe(before);
    expect(JSON.stringify(process.env)).not.toContain(OWN);
    // Claude Code is given the relay's made-up token and address, never the person's (claude-access.ts).
    const env = claudeEnv({ home: "/home/agent", path: "/usr/bin", signIn: { token: "made-up-relay-token", baseUrl: "http://127.0.0.1:4000", kind: "subscription" } });
    expect(JSON.stringify(env)).not.toContain(OWN);
  });

  it("never falls back to the shared one: a run on a person's plan fails with the reason instead", async () => {
    const cases: [{ status: number; body: unknown }, RegExp][] = [
      [{ status: 409, body: { error: "the install cannot read personal tokens yet" } }, /may not read personal tokens yet\. An admin applies/],
      [{ status: 404, body: { error: "no Claude token is kept for this person" } }, /no longer kept/],
      [{ status: 409, body: { error: "the kept Claude token is not one" } }, /not kept as Autopilot keeps it/],
      [{ status: 409, body: { error: "this run has ended" } }, /the run has ended/],
      [{ status: 401, body: { error: "invalid or expired run token" } }, /did not take the run's token/],
      [{ status: 200, body: { token: "" } }, /answer held none/],
      [{ status: 200, body: [] }, /answer held none/],
    ];
    for (const [answer, why] of cases) {
      const got = await claudeTokenOf({ shared: SHARED, plan: PERSON }, control(answer).ask);
      expect(got.ok).toBe(false);
      if (got.ok) continue;
      expect(got.why).toMatch(why);
      expect(got.why).not.toContain(SHARED);
    }
  });

  it("says so when the control function cannot be reached", async () => {
    const down: FetchLike = async () => {
      throw new TypeError("fetch failed");
    };
    const got = await claudeTokenOf({ shared: SHARED, plan: PERSON }, () => askClaudeToken(CONTROL, RUN_TOKEN, { fetchImpl: down, sleep: async () => {} }));
    expect(got).toMatchObject({ ok: false, why: expect.stringMatching(/did not answer/) });
  });
});
