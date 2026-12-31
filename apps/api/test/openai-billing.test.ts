import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  BILLING_EVERY_MS,
  OPENAI_BILLING_KEY,
  OPENAI_KEY_KEY,
  readOpenAIBilling,
  readOpenAIKeyDoc,
  signSession,
  type ConnectorsConfigData,
} from "@autopilot/core";
import { KeyedSecret } from "@autopilot/connectors/aws-sm";
import { parseSecrets } from "../src/config";
import { billingTick, matchOpenAIKey } from "../src/openai-billing";
import { usagePageView } from "../src/plan-limit";
import type { Deps } from "../src/ports";
import { credentialChecks } from "../src/web/settings/connector-checks";
import { fakeOpenAI, type FakeCost, type FakeUsage } from "./openai-fake";
import { NOW, RUN_KEY, http, httpEvent, noted, setup, taggedObjects, type World } from "./world";

/**
 * What OpenAI charged Autopilot's Codex: the admin key in Settings (its shape, its check, its
 * Test), which of the account's keys is Autopilot's, the tick's reads of OpenAI's billing, and the
 * Usage page's Codex card. OpenAI is made up (openai-fake.ts), in its reference's shapes; every
 * key is made at run time from parts, and none is real.
 */

const ORIGIN = "https://autopilot.example.test";
const ADMIN = { id: 4242, login: "octo-cat", name: "Octo Cat", avatarUrl: null };
const WEB_ON: World["web"] = { state: "on", config: { origin: ORIGIN, adminIds: [4242] } };
const MINUTE = 60_000;
const DAY = 86_400_000;

const alnum = (length: number) => randomBytes(length * 2).toString("base64").replace(/[^A-Za-z0-9]/g, "").slice(0, length);
const made = {
  adminKey: () => ["sk", "admin", `test${alnum(40)}`].join("-"),
  codexKey: () => ["sk", "proj", alnum(60)].join("-"),
};

const day = (n: number) => new Date(NOW - n * DAY).toISOString().slice(0, 10);
const TODAY = day(0);

/** A secret in Secrets Manager, with versions, as the SDK's client sends to it. */
function fakeSecret(start: Record<string, string>) {
  const versions: { id: string; text: string }[] = [{ id: "v-1", text: JSON.stringify(start) }];
  const client = {
    send: async (command: { constructor: { name: string }; input: { VersionId?: string; SecretString?: string } }) => {
      const name = command.constructor.name;
      if (name === "GetSecretValueCommand") {
        const version = command.input.VersionId ? versions.find((one) => one.id === command.input.VersionId) : versions.at(-1);
        if (!version) throw Object.assign(new Error("not found"), { name: "ResourceNotFoundException" });
        return { SecretString: version.text, VersionId: version.id, CreatedDate: new Date(NOW - DAY) };
      }
      if (name === "PutSecretValueCommand") {
        const id = `v-${versions.length + 1}`;
        versions.push({ id, text: command.input.SecretString ?? "" });
        return { VersionId: id };
      }
      throw new Error(`unexpected ${name}`);
    },
  };
  return { client: client as never, versions, value: () => JSON.parse(versions.at(-1)!.text) as Record<string, string> };
}

function ready(options: { admin?: boolean } = {}) {
  const world = setup({ web: WEB_ON });
  const { deps } = world;
  let clock = NOW;
  deps.now = () => clock;
  const bucket = taggedObjects();
  const admin = made.adminKey();
  const codex = made.codexKey();
  const control = fakeSecret({
    LINEAR_WEBHOOK_SECRET: alnum(32),
    LINEAR_API_KEY: `lin_api_${alnum(40)}`,
    GITHUB_APP_ID: "123456",
    GITHUB_APP_PRIVATE_KEY: "pem",
    RUN_TOKEN_KEY: RUN_KEY,
    ...(options.admin === false ? {} : { OPENAI_ADMIN_KEY: admin }),
  });
  const worker = fakeSecret({ CLAUDE_CODE_OAUTH_TOKEN: `sk-ant-oat01-${alnum(60)}`, CODEX_API_KEY: codex });
  const openai = fakeOpenAI((key) => key.startsWith("sk-admin-test"));
  deps.fetchOpenAI = openai.fetchImpl;
  deps.secrets = async () => parseSecrets(control.value());
  (deps.ui as { development: unknown }).development = { writes: bucket };
  deps.ui = {
    ...deps.ui,
    connectors: {
      control: new KeyedSecret("control", control.client),
      worker: new KeyedSecret("worker", worker.client),
      writes: bucket,
      checks: credentialChecks(openai.fetchImpl),
    },
  };
  // The account: Autopilot's key among two others, in two projects.
  openai.state.projects = [
    { id: "proj_default", name: "Default project", keys: [{ id: "key_laptop", name: "laptop", value: made.codexKey() }] },
    {
      id: "proj_reviews",
      name: "Reviews",
      keys: [
        { id: "key_codex", name: "codex-autopilot", value: codex },
        { id: "key_eval", name: "evals", value: made.codexKey() },
      ],
    },
  ];
  const session = signSession({ v: 1, ...ADMIN, exp: NOW / 1000 + 3 * 86_400 }, RUN_KEY);
  const answers: string[] = [];
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await http(
      httpEvent(method, path, body === undefined ? "" : JSON.stringify(body), {
        origin: ORIGIN,
        authorization: `Bearer ${session}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      }),
      deps,
    );
    answers.push(JSON.stringify(response));
    return { status: response.statusCode, body: JSON.parse(response.body || "null") as Record<string, unknown> };
  };
  const config = async () => (await call("GET", "/api/settings/connectors/config")).body as unknown as ConnectorsConfigData;
  /** No key, whole or in part, anywhere the function answered, noted or kept; and OpenAI only asked with GETs. */
  const neverShown = () => {
    const everywhere = [...answers, noted(deps).join("\n"), JSON.stringify([...bucket.saved.entries()])].join("\n");
    for (const value of [admin, codex, ...openai.state.projects.flatMap((one) => one.keys.map((key) => key.value))]) {
      expect(everywhere).not.toContain(value.slice(0, 16));
      expect(everywhere).not.toContain(value.slice(-12));
    }
    // A redacted value is matched in memory, never kept.
    expect(everywhere).not.toMatch(/sk-\.\.\./);
    for (const one of openai.requests) {
      expect(one.method).toBe("GET");
      expect(one.url.startsWith("https://api.openai.com/v1/organization/")).toBe(true);
    }
  };
  return {
    ...world,
    deps,
    bucket,
    admin,
    codex,
    control,
    worker,
    openai,
    call,
    config,
    neverShown,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

type Ready = ReturnType<typeof ready>;

/** A month of charges: Autopilot's key most days, the other keys now and then, a charge of no key. */
function charges(w: Ready) {
  const costs: FakeCost[] = [];
  const usage: FakeUsage[] = [];
  for (let n = 0; n < 40; n++) {
    costs.push({ day: day(n), keyId: "key_codex", item: "gpt-5.6-sol, input", model: "gpt-5.6-sol", usd: 0.5 });
    costs.push({ day: day(n), keyId: "key_codex", item: "gpt-5.6-sol, output", model: "gpt-5.6-sol", usd: 1 });
    usage.push({ day: day(n), keyId: "key_codex", model: "gpt-5.6-sol", input: 1000, cached: 4000, cacheWrite: 0, output: 300, requests: 3 });
    usage.push({ day: day(n), keyId: "key_laptop", model: "gpt-5.6-sol", input: 9, cached: 9, cacheWrite: 9, output: 9, requests: 9 });
    if (n % 3 === 0) costs.push({ day: day(n), keyId: "key_laptop", item: "gpt-5.6-terra, input", model: "gpt-5.6-terra", usd: 2 });
  }
  costs.push({ day: day(2), keyId: null, item: "vector store", model: null, usd: 0.25 });
  w.openai.state.costs = costs;
  w.openai.state.usage = usage;
}

const startsOf = (w: Ready, path: string) =>
  w.openai.requests.filter((one) => one.url.includes(path)).map((one) => new URL(one.url).searchParams.get("start_time"));
const seconds = (d: string) => String(Date.parse(`${d}T00:00:00Z`) / 1000);

describe("the OpenAI admin key in Settings", () => {
  it("is checked for its shape: an API key is not an admin key", async () => {
    const w = ready({ admin: false });
    const answer = await w.call("POST", "/api/settings/connectors/openai-admin-key/save", { value: made.codexKey() });
    expect(answer).toEqual({ status: 400, body: { error: "not the right shape" } });
    expect(w.openai.requests).toHaveLength(0);
    expect(w.control.versions).toHaveLength(1);
  });

  it("is saved once OpenAI lets it read the costs, in the control secret, and finds Autopilot's key by its redacted value", async () => {
    const w = ready({ admin: false });
    const key = made.adminKey();
    const answer = await w.call("POST", "/api/settings/connectors/openai-admin-key/save", { value: key });
    expect(answer.status).toBe(200);
    expect(answer.body.said).toBe(
      'Saved. Autopilot uses it from now on. Autopilot\'s key on the OpenAI account is "codex-autopilot": what OpenAI charged it shows on Usage within a few minutes.',
    );
    // The control function's own secret holds it; the worker's never does.
    expect(w.control.value().OPENAI_ADMIN_KEY).toBe(key);
    expect(Object.keys(w.worker.value())).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "CODEX_API_KEY"]);
    // The check: one small read of the costs, of one day.
    const check = new URL(w.openai.requests[0]!.url);
    expect(check.pathname).toBe("/v1/organization/costs");
    expect(check.searchParams.get("limit")).toBe("1");
    expect(readOpenAIKeyDoc(w.bucket.saved.get(OPENAI_KEY_KEY))).toMatchObject({ keyId: "key_codex", name: "codex-autopilot", how: "matched", choices: [] });
    const config = await w.config();
    expect(config.fields.find((one) => one.key === "openai-admin-key")).toMatchObject({ state: "set", checked: true, proof: null });
    expect(config.openai).toEqual({ key: { id: "key_codex", name: "codex-autopilot", how: "matched" }, choices: [], failed: null, readAt: null, readFailed: null });
    w.neverShown();
  });

  it("is refused when OpenAI will not let it read the costs, and nothing changes", async () => {
    const w = ready({ admin: false });
    const answer = await w.call("POST", "/api/settings/connectors/openai-admin-key/save", { value: ["sk", "admin", alnum(40)].join("-") });
    expect(answer).toEqual({ status: 409, body: { error: "openai refused the admin key" } });
    expect(w.control.versions).toHaveLength(1);
    expect(w.bucket.saved.has(OPENAI_KEY_KEY)).toBe(false);
    w.neverShown();
  });

  it("lists the account's keys by name to choose from when none matches, and takes a person's choice", async () => {
    const w = ready();
    // The key Codex runs with is not among the account's keys as listed.
    w.openai.state.projects[1]!.keys[0]!.value = made.codexKey();
    expect(await billingTick(w.deps)).toBe("OpenAI billing: Autopilot's key is not known");
    const config = await w.config();
    expect(config.openai?.key).toBeNull();
    expect(config.openai?.choices.map((one) => [one.name, one.project])).toEqual([
      ["laptop", "Default project"],
      ["codex-autopilot", "Reviews"],
      ["evals", "Reviews"],
    ]);
    const usage = await usagePageView(w.deps, 30);
    expect(usage.charged?.state).toBe("choose");
    expect((await w.call("POST", "/api/settings/connectors/openai-admin-key/key", { id: "key_nobody" })).body).toEqual({ error: "no such key" });
    expect((await w.call("POST", "/api/settings/connectors/openai-admin-key/key", { id: "key_eval", more: 1 })).status).toBe(400);
    const chosen = await w.call("POST", "/api/settings/connectors/openai-admin-key/key", { id: "key_eval" });
    expect(chosen.status).toBe(200);
    expect((await w.config()).openai?.key).toEqual({ id: "key_eval", name: "evals", how: "chosen" });
    // The choice stays until either key is saved again.
    w.advance(BILLING_EVERY_MS);
    await billingTick(w.deps);
    expect(readOpenAIKeyDoc(w.bucket.saved.get(OPENAI_KEY_KEY))?.how).toBe("chosen");
    w.neverShown();
  });

  it("has a Test: one small read of the costs with the key kept, recorded with the changes", async () => {
    const w = ready();
    const passed = await w.call("POST", "/api/settings/connectors/openai-admin-key/test", {});
    expect(passed.body).toEqual({ ok: true, said: "OpenAI's costs for the last day were read with this key." });
    w.control.versions.push({ id: "v-2", text: JSON.stringify({ ...w.control.value(), OPENAI_ADMIN_KEY: ["sk", "admin", alnum(40)].join("-") }) });
    const failed = await w.call("POST", "/api/settings/connectors/openai-admin-key/test", {});
    expect(failed.body).toEqual({ ok: false, said: "OpenAI did not let this key read the organization's costs: it must be an admin key of this organization." });
    expect((await w.config()).history.slice(0, 2).map((one) => [one.field, one.action, one.checked])).toEqual([
      ["openai-admin-key", "tested", false],
      ["openai-admin-key", "tested", true],
    ]);
    expect((await w.call("POST", "/api/settings/connectors/codex-key/test", {})).status).toBe(404);
    const none = ready({ admin: false });
    expect((await none.call("POST", "/api/settings/connectors/openai-admin-key/test", {})).body).toEqual({ error: "no admin key" });
    expect(none.openai.requests).toHaveLength(0);
  });
});

describe("the tick's reads of OpenAI's billing", () => {
  it("reads nothing without an admin key", async () => {
    const w = ready({ admin: false });
    expect(await billingTick(w.deps)).toBe("");
    expect(w.openai.requests).toHaveLength(0);
    expect((await usagePageView(w.deps, 30)).charged?.state).toBe("none");
  });

  it("goes back 30 days the first time, paging, then the last 3 days, at most every half hour", async () => {
    const w = ready();
    charges(w);
    w.openai.state.pageBuckets = 7;
    expect(await billingTick(w.deps)).toBe("OpenAI billing: read 30 days");
    // The key was found first, then the costs and tokens from 29 days before today, page by page.
    expect(startsOf(w, "/costs")).toEqual(Array(5).fill(seconds(day(29))));
    expect(w.openai.requests.filter((one) => one.url.includes("/costs")).map((one) => new URL(one.url).searchParams.getAll("group_by"))[0]).toEqual(["api_key_id", "line_item"]);
    const usageAsked = new URL(w.openai.requests.find((one) => one.url.includes("/usage/completions"))!.url).searchParams;
    expect(usageAsked.getAll("api_key_ids")).toEqual(["key_codex"]);
    expect(usageAsked.getAll("group_by")).toEqual(["api_key_id", "model"]);
    const doc = readOpenAIBilling(w.bucket.saved.get(OPENAI_BILLING_KEY))!;
    expect(doc.days).toHaveLength(30);
    expect(doc.days.at(-1)).toMatchObject({ day: TODAY, costUsd: 1.5, othersUsd: 2 });
    expect(doc.days.at(-1)!.models).toEqual([{ model: "gpt-5.6-sol", tokens: { input: 1000, output: 300, cacheRead: 4000, cacheWrite: 0 }, requests: 3 }]);

    // Within the half hour: nothing.
    const asked = w.openai.requests.length;
    w.advance(BILLING_EVERY_MS - MINUTE);
    expect(await billingTick(w.deps)).toBe("");
    expect(w.openai.requests).toHaveLength(asked);
    // Then the last three days only.
    w.advance(MINUTE);
    expect(await billingTick(w.deps)).toBe("OpenAI billing: read the last 3 days");
    expect(startsOf(w, "/costs").at(-1)).toBe(seconds(day(2)));
    w.neverShown();
  });

  it("shows on Usage what OpenAI charged Autopilot's key, the other keys together, by day and month", async () => {
    const w = ready();
    charges(w);
    await billingTick(w.deps);
    const week = (await usagePageView(w.deps, 7)).charged!;
    expect(week.state).toBe("read");
    expect(week.total.costUsd).toBe(10.5);
    // The other keys: 2 every third day (days 0, 3, 6), and the charge of no key on day 2.
    expect(week.othersUsd).toBe(6.25);
    expect(week.byDay).toHaveLength(7);
    expect(week.byDay.at(-1)).toMatchObject({ day: TODAY, soFar: true });
    expect(week.byDay[0]!.soFar).toBe(false);
    expect(week.byModel.map((one) => [one.model, one.costUsd])).toEqual([["gpt-5.6-sol", 10.5]]);
    const month = (await usagePageView(w.deps, 30)).charged!;
    expect(month.total.costUsd).toBe(45);
    expect(month.byMonth.reduce((sum, one) => sum + one.costUsd, 0)).toBe(45);
    w.neverShown();
  });

  it("keeps what was read when a read fails, says so in one line, and never notes what OpenAI answered", async () => {
    const w = ready();
    charges(w);
    await billingTick(w.deps);
    w.openai.state.status = 500;
    w.advance(BILLING_EVERY_MS);
    expect(await billingTick(w.deps)).toBe("OpenAI billing: not read");
    const charged = (await usagePageView(w.deps, 30)).charged!;
    expect(charged.state).toBe("read");
    expect(charged.total.costUsd).toBe(45);
    expect(charged.failed).toBe("OpenAI did not answer as expected (it said 500), so what OpenAI charged could not be read.");
    expect(noted(w.deps).join("\n")).not.toContain("made-up error");
    // Refused, then down: each its own line.
    w.openai.state.status = 401;
    w.advance(BILLING_EVERY_MS);
    await billingTick(w.deps);
    expect((await usagePageView(w.deps, 30)).charged?.failed).toBe("OpenAI refused the admin key, so what OpenAI charged could not be read.");
    w.openai.state.status = null;
    w.openai.state.down = true;
    w.advance(BILLING_EVERY_MS);
    await billingTick(w.deps);
    expect((await w.config()).openai?.readFailed).toBe("OpenAI could not be reached, so what OpenAI charged could not be read.");
    // Back: the line goes.
    w.openai.state.down = false;
    w.advance(BILLING_EVERY_MS);
    await billingTick(w.deps);
    expect((await usagePageView(w.deps, 30)).charged?.failed).toBeNull();
    w.neverShown();
  });

  it("says why when the account's keys cannot be listed, and tries again with the next read", async () => {
    const w = ready();
    w.openai.state.down = true;
    expect(await billingTick(w.deps)).toBe("OpenAI billing: Autopilot's key is not known");
    expect((await usagePageView(w.deps, 30)).charged).toMatchObject({ state: "reading", failed: "OpenAI could not be reached, so the account's keys could not be read." });
    w.openai.state.down = false;
    charges(w);
    w.advance(BILLING_EVERY_MS);
    expect(await billingTick(w.deps)).toBe("OpenAI billing: read 30 days");
    expect((await usagePageView(w.deps, 30)).charged?.state).toBe("read");
  });

  it("finds the key again when the Codex key changed, and reads its billing from nothing", async () => {
    const w = ready();
    charges(w);
    await billingTick(w.deps);
    // The Codex key changed: the Settings record says when.
    w.bucket.saved.set("config/connectors.json", {
      v: 1,
      fields: { "codex-key": { set: true, last4: "abcd", shown: null, by: "octo-cat", at: new Date(NOW + DAY).toISOString(), checked: true, previous: null, proof: "unproven" } },
      webhook: null,
      versions: {},
      test: null,
      history: [],
    });
    const fresh = made.codexKey();
    w.worker.versions.push({ id: "v-2", text: JSON.stringify({ ...w.worker.value(), CODEX_API_KEY: fresh }) });
    w.openai.state.projects[0]!.keys.push({ id: "key_new", name: "codex-2", value: fresh });
    w.openai.state.costs.push({ day: TODAY, keyId: "key_new", item: "gpt-5.6-sol, input", model: "gpt-5.6-sol", usd: 0.75 });
    w.advance(BILLING_EVERY_MS);
    expect(await billingTick(w.deps)).toBe("OpenAI billing: read 30 days");
    expect(readOpenAIKeyDoc(w.bucket.saved.get(OPENAI_KEY_KEY))).toMatchObject({ keyId: "key_new", name: "codex-2" });
    const charged = (await usagePageView(w.deps, 30)).charged!;
    expect(charged.total.costUsd).toBe(0.75);
    w.neverShown();
  });

  it("is claimed by one copy at a time", async () => {
    const w = ready();
    charges(w);
    const [one, two] = await Promise.all([billingTick(w.deps), billingTick(w.deps)]);
    expect([one, two].filter((said) => said !== "")).toEqual(["OpenAI billing: read 30 days"]);
  });

  /**
   * A read held at OpenAI while the Codex key is saved again and the next tick claims, reads and
   * keeps the new key's billing: `ends` says how the held read then ends.
   */
  async function lateRead(ends: "read" | "failed") {
    const w = ready();
    charges(w);
    const answer = w.openai.fetchImpl;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const atOpenAI = new Promise<void>((resolve) => (reached = resolve));
    let first = true;
    w.deps.fetchOpenAI = async (url, init) => {
      if (first && url.includes("/costs")) {
        first = false;
        reached();
        await held;
      }
      return answer(url, init);
    };
    const late = billingTick(w.deps);
    await atOpenAI;
    // The Codex key is saved again: Autopilot's key is found again, and the next read is due at once.
    const fresh = made.codexKey();
    w.openai.state.projects[0]!.keys.push({ id: "key_new", name: "codex-2", value: fresh });
    w.openai.state.costs.push({ day: TODAY, keyId: "key_new", item: "gpt-5.6-sol, input", model: "gpt-5.6-sol", usd: 0.75 });
    expect((await matchOpenAIKey(w.deps, { codex: fresh }))?.keyId).toBe("key_new");
    w.advance(MINUTE);
    expect(await billingTick(w.deps)).toBe("OpenAI billing: read 30 days");
    const newer = structuredClone(w.bucket.saved.get(OPENAI_BILLING_KEY));
    expect(readOpenAIBilling(newer)?.keyId).toBe("key_new");
    if (ends === "failed") w.openai.state.status = 500;
    release();
    return { w, late: await late, newer };
  }

  it("lets a read that ends after another copy's newer one change nothing, and says so", async () => {
    const { w, late, newer } = await lateRead("read");
    expect(w.bucket.saved.get(OPENAI_BILLING_KEY)).toEqual(newer);
    expect(late).toBe("OpenAI billing: read, but a newer read took its place");
    const charged = (await usagePageView(w.deps, 30)).charged!;
    expect(charged).toMatchObject({ state: "read", failed: null });
    expect(charged.total.costUsd).toBe(0.75);
    expect(noted(w.deps).join("\n")).toContain("a newer read took its place: what this one read is not kept");
    w.neverShown();
  });

  it("lets a read that fails after another copy's newer one leave the newer one as it is", async () => {
    const { w, late, newer } = await lateRead("failed");
    expect(late).toBe("OpenAI billing: not read");
    expect(w.bucket.saved.get(OPENAI_BILLING_KEY)).toEqual(newer);
    expect((await usagePageView(w.deps, 30)).charged).toMatchObject({ state: "read", failed: null });
    expect(noted(w.deps).join("\n")).toContain("a newer read took its place: its failure is not kept");
  });

  it("starts no read with too little of the function's time left", async () => {
    const w = ready();
    expect(await billingTick(w.deps, { timeLeft: () => 10_000 })).toBe("");
    expect(w.openai.requests).toHaveLength(0);
  });
});

/** Not a test of Deps: the made-up world must never reach the real OpenAI. */
describe("the test world", () => {
  it("refuses any request to OpenAI a test did not make up", async () => {
    const { deps } = setup();
    await expect((deps as Deps).fetchOpenAI!("https://api.openai.com/v1/organization/costs")).rejects.toThrow(/unexpected request/);
  });
});
